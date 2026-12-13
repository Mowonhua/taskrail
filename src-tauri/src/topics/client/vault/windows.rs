use super::{unavailable, Result};
use crate::storage;
use std::{fs, io::ErrorKind, path::PathBuf, ptr, slice};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};

pub(super) struct Vault(pub(super) PathBuf);

impl Vault {
    pub(super) fn open(app: &AppHandle) -> Result<Self> {
        let root = app.path().app_local_data_dir().map_err(|_| unavailable())?;
        Ok(Self(
            root.join("credentials").join("topic-connections.dpapi"),
        ))
    }

    pub(super) fn load(&self) -> Result<Option<Vec<u8>>> {
        let bytes = storage::read_optional_bytes(&self.0).map_err(|_| unavailable())?;
        bytes.map(|data| dpapi(&data, false)).transpose()
    }

    pub(super) fn save(&self, bytes: &[u8]) -> Result<()> {
        let protected = dpapi(bytes, true)?;
        fs::create_dir_all(self.0.parent().ok_or_else(unavailable)?).map_err(|_| unavailable())?;
        storage::staged_file(&self.0, &protected)
            .map_err(|_| unavailable())?
            .persist(&self.0)
            .map_err(|_| unavailable())?;
        Ok(())
    }

    pub(super) fn clear(&self) -> Result<()> {
        match fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(unavailable()),
        }
    }
}

fn dpapi(data: &[u8], protect: bool) -> Result<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into().map_err(|_| unavailable())?,
        pbData: data.as_ptr().cast_mut(),
    };
    let purpose = b"app.taskrail.desktop/topic-connections/v1";
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: purpose.len() as u32,
        pbData: purpose.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI 只借用输入，成功时返回的缓冲区由调用方用 LocalFree 释放。
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(unavailable());
        }
        let bytes = slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(bytes)
    }
}
