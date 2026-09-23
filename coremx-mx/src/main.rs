mod authentication;
mod config;
mod connection;
mod gateway;
mod outbound;
mod routing;
mod smtp;
mod wire;
use std::{
    collections::HashMap,
    os::unix::fs::{FileTypeExt, PermissionsExt},
    sync::Arc,
};
use tokio::{
    net::{TcpListener, UnixListener, UnixStream},
    sync::Semaphore,
};
use wire::Error;

const CAPABILITIES: &str = r#"{"mxWorkerVersion":2,"unixWorkers":true,"inboundSMTP":true,"outboundRelay":true,"loopbackOnly":false,"tls":true,"directMX":true,"spf":true,"dkim":true}"#;
#[tokio::main]
async fn main() -> Result<(), Error> {
    if std::env::args().any(|a| a == "--capabilities") {
        println!("{CAPABILITIES}");
        return Ok(());
    }
    if std::env::args().len() != 1 {
        return Err("only --capabilities is supported".into());
    }
    let config = config::Config::load()?;
    let bind = config.bind;
    let path = config.worker_socket.clone();
    let gateway = gateway::Gateway::new(config)?;
    match std::fs::symlink_metadata(&path) {
        Ok(meta) => {
            if !meta.file_type().is_socket() {
                return Err("refusing to replace non-socket path".into());
            }
            match UnixStream::connect(&path).await {
                Ok(_) => return Err("worker socket already active".into()),
                Err(e)
                    if [
                        std::io::ErrorKind::ConnectionRefused,
                        std::io::ErrorKind::NotFound,
                    ]
                    .contains(&e.kind()) =>
                {
                    std::fs::remove_file(&path)?
                }
                Err(e) => return Err(e.into()),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let unix = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    let tcp = TcpListener::bind(bind).await?;
    let incoming = Arc::new(Semaphore::new(8));
    let mut peers: HashMap<std::net::IpAddr, std::sync::Weak<Semaphore>> = HashMap::new();
    let workers = Arc::new(Semaphore::new(4));
    println!(
        "{}",
        serde_json::json!({"event":"ready", "listen":tcp.local_addr()?.to_string(), "mxWorkerVersion":2})
    );
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => break,
            _ = terminate.recv() => break,
            result = unix.accept() => {
                let (socket, _) = result?;
                if let Ok(permit) = workers.clone().try_acquire_owned() {
                    let g = gateway.clone();
                    tokio::spawn(async move { let _permit = permit; if g.worker(socket).await.is_err() { eprintln!("MX worker disconnected"); } });
                }
            },
            result = tcp.accept() => {
                let (socket, address) = result?;
                peers.retain(|_, slots| slots.strong_count() > 0);
                let peer = peers.get(&address.ip()).and_then(std::sync::Weak::upgrade).unwrap_or_else(|| Arc::new(Semaphore::new(2)));
                peers.insert(address.ip(), Arc::downgrade(&peer));
                let Ok(peer_permit) = peer.try_acquire_owned() else { continue; };
                if let Ok(permit) = incoming.clone().try_acquire_owned() {
                    let g = gateway.clone();
                    tokio::spawn(async move { let _permit = permit; let _peer = peer_permit; let _ = smtp::inbound(socket, g).await; });
                }
            }
        }
    }
    // Listener ownership ends with this process; unfinished attempts remain the worker's responsibility.
    std::fs::remove_file(path)?;
    Ok(())
}
