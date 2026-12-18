use super::{decode, execute, vault::PendingSessions, LocalStore, Remote, Rpc, RpcError};
use crate::topics::{
    accounts::{opaque::Suite, Device},
    Result, TopicError,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque_ke::{
    rand::rngs::OsRng, ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    content = "params",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Authentication {
    Login {
        name: String,
        password: String,
    },
    Register {
        name: String,
        password: String,
        invite: String,
        avatar: Option<String>,
    },
    SetLocalPassword {
        password: String,
    },
    ChangePassword {
        name: String,
        old_password: String,
        password: String,
    },
    ResetPassword {
        password: String,
    },
    RecoverPassword {
        name: String,
        recovery_code: String,
        password: String,
    },
}

fn device() -> Device {
    #[cfg(target_os = "android")]
    let name = android_system_properties::AndroidSystemProperties::new().get("ro.product.model");
    #[cfg(not(target_os = "android"))]
    let name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok();
    let platform = match std::env::consts::OS {
        "windows" => "Windows",
        "android" => "Android",
        "macos" => "macOS",
        "linux" => "Linux",
        other => other,
    };
    let name = name
        .as_deref()
        .unwrap_or(platform)
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect::<String>();
    Device {
        name: if name.is_empty() {
            platform.to_owned()
        } else {
            name
        },
        platform: platform.to_owned(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    response: String,
    credential_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Challenge {
    response: String,
    challenge_id: String,
}

fn invalid<T>(_: T) -> TopicError {
    TopicError::new("INVALID_CREDENTIALS", "姓名或凭据不正确。")
}

async fn enroll(
    state: &Result<Arc<LocalStore>>,
    endpoint: Option<&Remote>,
    password: Zeroizing<String>,
) -> std::result::Result<(String, String), RpcError> {
    if !(12..=128).contains(&password.chars().count()) {
        return Err(TopicError::invalid("密码须为 12 至 128 字符。").into());
    }
    let start =
        ClientRegistration::<Suite>::start(&mut OsRng, password.as_bytes()).map_err(invalid)?;
    let request = STANDARD.encode(start.message.serialize());
    let response: Registration =
        decode(execute(state, endpoint, Rpc::OpaqueRegistrationStart { request }).await?)?;
    let upload = tauri::async_runtime::spawn_blocking(move || {
        let message = STANDARD.decode(response.response).map_err(invalid)?;
        let result = start
            .state
            .finish(
                &mut OsRng,
                password.as_bytes(),
                RegistrationResponse::deserialize(&message).map_err(invalid)?,
                ClientRegistrationFinishParameters::default(),
            )
            .map_err(invalid)?;
        Ok::<_, TopicError>(STANDARD.encode(result.message.serialize()))
    })
    .await
    .map_err(TopicError::storage)??;
    Ok((response.credential_id, upload))
}

async fn login_proof(
    state: &Result<Arc<LocalStore>>,
    endpoint: &Remote,
    name: String,
    password: Zeroizing<String>,
) -> std::result::Result<(String, String), RpcError> {
    let start = ClientLogin::<Suite>::start(&mut OsRng, password.as_bytes()).map_err(invalid)?;
    let request = STANDARD.encode(start.message.serialize());
    let challenge: Challenge = decode(
        execute(
            state,
            Some(endpoint),
            Rpc::OpaqueLoginStart { name, request },
        )
        .await?,
    )?;
    let finalization = tauri::async_runtime::spawn_blocking(move || {
        let message = STANDARD.decode(challenge.response).map_err(invalid)?;
        let result = start
            .state
            .finish(
                &mut OsRng,
                password.as_bytes(),
                CredentialResponse::deserialize(&message).map_err(invalid)?,
                ClientLoginFinishParameters::default(),
            )
            .map_err(invalid)?;
        Ok::<_, TopicError>(STANDARD.encode(result.message.serialize()))
    })
    .await
    .map_err(TopicError::storage)??;
    Ok((challenge.challenge_id, finalization))
}

pub(super) async fn authenticate(
    state: &Result<Arc<LocalStore>>,
    pending: &PendingSessions,
    endpoint: Option<Remote>,
    auth: Authentication,
) -> std::result::Result<Value, RpcError> {
    let Some(mut remote) = endpoint else {
        let Authentication::SetLocalPassword { password } = auth else {
            return Err(TopicError::invalid("请指定登录服务。").into());
        };
        let (credential_id, upload) = enroll(state, None, Zeroizing::new(password)).await?;
        return execute(
            state,
            None,
            Rpc::OpaqueSetLocalPassword {
                credential_id,
                upload,
            },
        )
        .await;
    };
    let token = remote.token.take();
    let mut signed = match auth {
        Authentication::Login { name, password } => {
            let (challenge_id, finalization) =
                login_proof(state, &remote, name, Zeroizing::new(password)).await?;
            execute(
                state,
                Some(&remote),
                Rpc::OpaqueLoginFinish {
                    challenge_id,
                    finalization,
                    device: Some(device()),
                },
            )
            .await?
        }
        Authentication::Register {
            name,
            password,
            invite,
            avatar,
        } => {
            let (credential_id, upload) =
                enroll(state, Some(&remote), Zeroizing::new(password)).await?;
            execute(
                state,
                Some(&remote),
                Rpc::OpaqueRegister {
                    credential_id,
                    upload,
                    name,
                    invite,
                    avatar,
                    device: Some(device()),
                },
            )
            .await?
        }
        Authentication::ChangePassword {
            name,
            old_password,
            password,
        } => {
            let password = Zeroizing::new(password);
            let (challenge_id, finalization) =
                login_proof(state, &remote, name, Zeroizing::new(old_password)).await?;
            let (credential_id, upload) = enroll(state, Some(&remote), password).await?;
            remote.token = token;
            return execute(
                state,
                Some(&remote),
                Rpc::OpaqueChangePassword {
                    challenge_id,
                    finalization,
                    credential_id,
                    upload,
                },
            )
            .await;
        }
        Authentication::ResetPassword { password } => {
            let (credential_id, upload) =
                enroll(state, Some(&remote), Zeroizing::new(password)).await?;
            remote.token = token;
            return execute(
                state,
                Some(&remote),
                Rpc::OpaqueResetPassword {
                    credential_id,
                    upload,
                },
            )
            .await;
        }
        Authentication::RecoverPassword {
            name,
            recovery_code,
            password,
        } => {
            let (credential_id, upload) =
                enroll(state, Some(&remote), Zeroizing::new(password)).await?;
            return execute(
                state,
                Some(&remote),
                Rpc::OpaqueRecover {
                    name,
                    recovery_code,
                    credential_id,
                    upload,
                },
            )
            .await;
        }
        Authentication::SetLocalPassword { .. } => {
            return Err(crate::topics::accounts::forbidden().into())
        }
    };
    pending.remember(remote, &signed)?;
    if let Some(fields) = signed.as_object_mut() {
        fields.remove("serviceKey");
    }
    Ok(signed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topics::{
        backup,
        client::{dispatch, vault::EMBEDDED_URL},
    };
    use serde_json::json;
    use std::sync::Mutex;

    #[tokio::test]
    async fn local_account_authenticates_without_listener_or_owner_access() {
        let dir = tempfile::tempdir().unwrap();
        let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
        let pending = PendingSessions::default();
        let state = Ok(store.clone());
        let endpoint = json!({"url": EMBEDDED_URL});
        let register = json!({"action":"register","params":{
            "name":"member","password":"only on this device",
            "invite":store.repo.local().invite().unwrap().token
        }});
        assert!(Rpc::parse(register.clone()).is_err());
        let signed = dispatch(&state, &pending, register, Some(endpoint.clone()))
            .await
            .unwrap();
        let session = json!({"url":EMBEDDED_URL,"token":signed["session"]["token"]});
        assert_ne!(signed["profile"]["id"], "local");
        assert!(signed.get("serviceKey").is_none());
        let policy = json!({"action":"set_registration_policy","params":{"registration":"open"}});
        assert_eq!(
            dispatch(&state, &pending, policy, Some(session.clone()))
                .await
                .unwrap_err()
                .code,
            "TOPIC_FORBIDDEN"
        );
        let profile = json!({"action":"profile","params":{}});
        assert_eq!(
            dispatch(&state, &pending, profile.clone(), Some(session.clone()))
                .await
                .unwrap()["name"],
            "member"
        );
        let login = |password: &str| json!({"action":"login","params":{"name":"member","password":password}});
        assert!(dispatch(
            &state,
            &pending,
            login("wrong password"),
            Some(endpoint.clone())
        )
        .await
        .is_err());
        let again = dispatch(
            &state,
            &pending,
            login("only on this device"),
            Some(endpoint.clone()),
        )
        .await
        .unwrap();
        assert_eq!(again["profile"], signed["profile"]);
        assert_ne!(again["session"]["token"], signed["session"]["token"]);
        let other = json!({"url":EMBEDDED_URL,"token":again["session"]["token"]});
        let devices = dispatch(
            &state,
            &pending,
            json!({"action":"credentials","params":{}}),
            Some(session.clone()),
        )
        .await
        .unwrap();
        assert_eq!(devices.as_array().unwrap().len(), 2);
        assert_eq!(devices[0]["platform"], device().platform);
        assert!(devices[0]["deviceName"].is_string());
        let change = json!({"action":"change_password","params":{
            "name":"member","oldPassword":"only on this device","password":"updated by device"
        }});
        assert!(Rpc::parse(change.clone()).is_err());
        dispatch(&state, &pending, change, Some(session.clone()))
            .await
            .unwrap();
        assert_eq!(
            dispatch(&state, &pending, profile.clone(), Some(other))
                .await
                .unwrap_err()
                .code,
            "UNAUTHORIZED"
        );
        let reset = json!({"action":"reset_password","params":{"password":"trusted device reset"}});
        assert!(Rpc::parse(reset.clone()).is_err());
        dispatch(&state, &pending, reset, Some(session.clone()))
            .await
            .unwrap();
        let recover = json!({"action":"recover_password","params":{
            "name":"member","recoveryCode":signed["recoveryCode"],"password":"recovered account"
        }});
        assert!(Rpc::parse(recover.clone()).is_err());
        let rotated = dispatch(&state, &pending, recover.clone(), Some(endpoint.clone()))
            .await
            .unwrap();
        assert!(rotated["recoveryCode"].is_string());
        assert_ne!(rotated["recoveryCode"], signed["recoveryCode"]);
        assert!(dispatch(&state, &pending, recover, Some(endpoint.clone()))
            .await
            .is_err());
        assert_eq!(
            dispatch(&state, &pending, profile, Some(session))
                .await
                .unwrap_err()
                .code,
            "UNAUTHORIZED"
        );
        let restored = dispatch(&state, &pending, login("recovered account"), Some(endpoint))
            .await
            .unwrap();
        assert_eq!(restored["profile"], signed["profile"]);
    }
}
