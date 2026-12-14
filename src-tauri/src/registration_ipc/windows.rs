use std::ffi::{CStr, CString};
use std::io;
use std::mem::{size_of, MaybeUninit};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::time::Duration;

use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use tokio::time::sleep;
use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED,
    ERROR_SUCCESS, HLOCAL,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidA, ConvertStringSecurityDescriptorToSecurityDescriptorA, GetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenUser, OWNER_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES,
    SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::System::IO::CancelIoEx;

const PIPE_PREFIX: &str = r"\\.\pipe\";

pub(super) fn default_path() -> io::Result<PathBuf> {
    let user = current_user_sid()?;
    Ok(PathBuf::from(format!(
        "{PIPE_PREFIX}taskrail-registration-{user}"
    )))
}

pub(super) struct Listener {
    path: PathBuf,
    sddl: CString,
    next: NamedPipeServer,
}

pub(super) struct ServerStream {
    pub(super) io: NamedPipeServer,
}

impl Drop for ServerStream {
    fn drop(&mut self) {
        let _ = self.io.disconnect();
    }
}

pub(super) struct ClientStream {
    pub(super) io: NamedPipeClient,
}

impl Drop for ClientStream {
    fn drop(&mut self) {
        // Tokio 的管道析构保留未完成的写入，超时或取消时需显式停止它们。
        unsafe { CancelIoEx(self.io.as_raw_handle(), std::ptr::null()) };
    }
}

impl Listener {
    pub(super) fn bind(path: &Path) -> io::Result<Self> {
        validate_path(path)?;
        let user = current_user_sid()?;
        let sddl = CString::new(format!("O:{user}D:P(A;;GA;;;{user})"))
            .expect("a string SID contains no NUL bytes");
        let next = create_pipe(path, &sddl, true)?;
        Ok(Self {
            path: path.to_owned(),
            sddl,
            next,
        })
    }

    pub(super) async fn accept(&mut self) -> io::Result<ServerStream> {
        loop {
            let connected = match self.next.connect().await {
                Ok(()) => true,
                Err(error) => match error.raw_os_error().map(|code| code as u32) {
                    Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED) => false,
                    _ => return Err(error),
                },
            };

            // 旧实例关闭前先创建下一实例，确保监听期间管道名称始终被占用。
            let next = create_pipe(&self.path, &self.sddl, false)?;
            let stream = std::mem::replace(&mut self.next, next);
            if connected {
                return Ok(ServerStream { io: stream });
            }
        }
    }
}

pub(super) async fn connect(path: &Path) -> io::Result<ClientStream> {
    validate_path(path)?;
    let user = current_user_sid()?;
    let mut options = ClientOptions::new();
    options.security_qos_flags(SECURITY_IDENTIFICATION);
    loop {
        match options.open(path) {
            Ok(stream) => {
                if pipe_owner(&stream)? != user {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                return Ok(ClientStream { io: stream });
            }
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                sleep(Duration::from_millis(25)).await;
            }
            Err(error) => return Err(error),
        }
    }
}

fn validate_path(path: &Path) -> io::Result<()> {
    let name = path
        .to_str()
        .and_then(|path| path.strip_prefix(PIPE_PREFIX));
    if name.is_some_and(|name| !name.is_empty() && !name.contains(['\\', '/', '\0'])) {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "registration IPC requires a local named pipe path",
    ))
}

fn create_pipe(path: &Path, sddl: &CStr, first: bool) -> io::Result<NamedPipeServer> {
    let mut descriptor = LocalAllocation(null_mut());
    let result = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorA(
            sddl.as_ptr().cast(),
            SDDL_REVISION_1,
            &mut descriptor.0,
            null_mut(),
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }

    let mut security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    };
    unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                path,
                (&mut security as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }
}

fn current_user_sid() -> io::Result<String> {
    #[repr(C)]
    struct TokenUserBuffer {
        user: TOKEN_USER,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }

    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut buffer = MaybeUninit::<TokenUserBuffer>::uninit();
    let mut length = 0;
    let result = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buffer.as_mut_ptr().cast(),
            size_of::<TokenUserBuffer>() as u32,
            &mut length,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe { sid_string((*buffer.as_ptr()).user.User.Sid) }
}

fn pipe_owner(pipe: &NamedPipeClient) -> io::Result<String> {
    let mut owner = null_mut();
    let mut descriptor = LocalAllocation(null_mut());
    let result = unsafe {
        GetSecurityInfo(
            pipe.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor.0,
        )
    };
    if result != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(result as i32));
    }
    unsafe { sid_string(owner) }
}

unsafe fn sid_string(sid: PSID) -> io::Result<String> {
    if sid.is_null() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut string = null_mut();
    if unsafe { ConvertSidToStringSidA(sid, &mut string) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let string = LocalAllocation(string.cast());
    let value = unsafe { CStr::from_ptr(string.0.cast()) };
    value
        .to_str()
        .map(str::to_owned)
        .map_err(|_| io::ErrorKind::InvalidData.into())
}

struct LocalAllocation(HLOCAL);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_local_named_pipe_paths() {
        assert!(validate_path(&default_path().unwrap()).is_ok());
        assert!(validate_path(Path::new(r"\\.\pipe\taskrail-registration-isolated")).is_ok());
        for path in [
            r"\\server\pipe\taskrail-registration-isolated",
            r"\\.\pipe\nested\taskrail-registration-isolated",
            r"\\.\pipe\",
            "taskrail-registration-isolated",
            "\\\\.\\pipe\\test\0another",
        ] {
            assert_eq!(
                validate_path(Path::new(path)).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
    }
}
