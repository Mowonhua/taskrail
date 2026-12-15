#[cfg(not(target_os = "android"))]
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::{env, path::PathBuf};
    use taskrail_lib::topics::server::run_standalone;

    let mut db = env::var_os("TASKRAIL_DB");
    let mut bind = env::var_os("TASKRAIL_BIND").unwrap_or_else(|| "127.0.0.1:0".into());
    let mut owner = env::var_os("TASKRAIL_OWNER");
    let mut args = env::args_os().skip(1);
    while let Some(flag) = args.next() {
        match flag.to_str() {
            Some("-h" | "--help") => {
                println!("taskrail-server --db PATH [--bind IP:PORT] [--owner NAME]\ntaskrail-server --version\n首次启动需设置 TASKRAIL_OWNER_PASSWORD 和所有者姓名。\n环境变量支持 TASKRAIL_DB、TASKRAIL_BIND、TASKRAIL_OWNER。默认监听 127.0.0.1:0。");
                return Ok(());
            }
            Some("-V" | "--version") => {
                println!("taskrail-server {}", env!("TASKRAIL_BUILD"));
                return Ok(());
            }
            Some("--db") => db = Some(args.next().ok_or("缺少数据库路径")?),
            Some("--bind") => bind = args.next().ok_or("缺少监听地址")?,
            Some("--owner") => owner = Some(args.next().ok_or("缺少所有者姓名")?),
            _ => return Err("未知参数，请查看 --help".into()),
        }
    }
    let path = PathBuf::from(db.ok_or("请指定独立数据库路径 --db")?);
    let bind = bind.to_str().ok_or("监听地址无效")?.parse()?;
    let owner = owner
        .unwrap_or_default()
        .into_string()
        .map_err(|_| "姓名无效")?;
    let password = env::var("TASKRAIL_OWNER_PASSWORD").unwrap_or_default();
    run_standalone(path, bind, owner, password)
        .await
        .map_err(|error| error.message.into())
}

#[cfg(target_os = "android")]
fn main() {
    eprintln!("请在桌面端运行独立主题服务。");
}
