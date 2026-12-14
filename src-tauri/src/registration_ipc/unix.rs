use std::fs::{self, DirBuilder, File, OpenOptions, Permissions};
use std::io;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use tokio::net::{UnixListener, UnixStream};

pub(super) fn default_path() -> io::Result<PathBuf> {
    Ok(PathBuf::from(format!(
        "/tmp/taskrail-registration-{}/agent.sock",
        user_id()
    )))
}

pub(super) struct Listener {
    socket: UnixListener,
    path: PathBuf,
    _lock: File,
    user: libc::uid_t,
}

pub(super) struct Stream {
    pub(super) io: UnixStream,
}

impl Listener {
    pub(super) fn bind(path: &Path) -> io::Result<Self> {
        let user = user_id();
        let parent = parent_directory(path)?;
        match DirBuilder::new().mode(0o700).create(parent) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        check_directory(parent, user)?;

        // 进程异常退出后 socket 可能残留。持有锁期间才能回收，锁文件本身保留。
        let mut lock_path = path.as_os_str().to_os_string();
        lock_path.push(".lock");
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(lock_path)?;
        if !lock.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        lock.try_lock()?;

        match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.file_type().is_socket() && metadata.uid() == user => {
                fs::remove_file(path)?;
            }
            Ok(_) => return Err(io::ErrorKind::AddrInUse.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }

        let listener = Self {
            socket: UnixListener::bind(path)?,
            path: path.to_owned(),
            _lock: lock,
            user,
        };
        fs::set_permissions(path, Permissions::from_mode(0o600))?;
        Ok(listener)
    }

    pub(super) async fn accept(&mut self) -> io::Result<Stream> {
        loop {
            match self.socket.accept().await {
                Ok((stream, _)) => {
                    if check_peer(&stream, self.user).is_ok() {
                        return Ok(Stream { io: stream });
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::ConnectionAborted => {}
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) async fn connect(path: &Path) -> io::Result<Stream> {
    let user = user_id();
    check_directory(parent_directory(path)?, user)?;
    let stream = UnixStream::connect(path).await?;
    check_peer(&stream, user)?;
    Ok(Stream { io: stream })
}

fn user_id() -> libc::uid_t {
    unsafe { libc::geteuid() }
}

fn parent_directory(path: &Path) -> io::Result<&Path> {
    match path.parent() {
        Some(parent) if path.is_absolute() && path.file_name().is_some() => Ok(parent),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "registration IPC requires an absolute socket path",
        )),
    }
}

fn check_directory(path: &Path, user: libc::uid_t) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.uid() != user || metadata.mode() & 0o777 != 0o700 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "registration IPC requires a private directory owned by the current user",
        ));
    }
    Ok(())
}

fn check_peer(stream: &UnixStream, user: libc::uid_t) -> io::Result<()> {
    if stream.peer_cred()?.uid() != user {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn rejects_shared_and_symlinked_socket_directories() {
        let temp = tempfile::tempdir().unwrap();
        let private = temp.path().join("private");
        let shared = temp.path().join("shared");
        let linked = temp.path().join("linked");
        fs::create_dir(&private).unwrap();
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&private, Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&shared, Permissions::from_mode(0o755)).unwrap();
        symlink(&private, &linked).unwrap();

        assert!(check_directory(&private, user_id()).is_ok());
        for path in [shared, linked] {
            assert_eq!(
                check_directory(&path, user_id()).unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
        }
    }
}
