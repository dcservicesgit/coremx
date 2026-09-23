use crate::wire::{self, Error};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tokio::{
    io::BufReader,
    net::UnixStream,
    sync::{mpsc, oneshot, Mutex, Semaphore},
};

#[derive(Clone)]
pub struct Gateway {
    worker: Arc<Mutex<Option<mpsc::Sender<Value>>>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    serial: Arc<AtomicU64>,
    nonce: u64,
    pub outgoing: Arc<Semaphore>,
    pub config: Arc<crate::config::Config>,
    pub auth: mail_auth::MessageAuthenticator,
    pub server_tls: Option<Arc<tokio_rustls::rustls::ServerConfig>>,
    pub client_tls: Arc<tokio_rustls::rustls::ClientConfig>,
    pub credentials: Option<(String, String)>,
    pub hostname: String,
}
impl Gateway {
    pub fn new(config: crate::config::Config) -> Result<Self, Error> {
        let credentials = config
            .delivery
            .relay
            .as_ref()
            .and_then(|r| {
                r.username
                    .as_ref()
                    .map(|u| (u, r.password_file.as_ref().unwrap()))
            })
            .map(|(user, path)| {
                let password = std::fs::read_to_string(path)?
                    .trim_end_matches(['\r', '\n'])
                    .to_owned();
                if user.len() > 256
                    || password.len() > 512
                    || user.is_empty()
                    || password.is_empty()
                    || user.chars().chain(password.chars()).any(char::is_control)
                {
                    return Err("invalid relay credentials".into());
                }
                Ok::<_, Error>((user.clone(), password))
            })
            .transpose()?;
        Ok(Self {
            worker: Default::default(),
            pending: Default::default(),
            serial: Arc::new(AtomicU64::new(1)),
            nonce: rand::random(),
            outgoing: Arc::new(Semaphore::new(2)),
            hostname: config.hostname.clone(),
            auth: crate::authentication::resolver(&config)?,
            server_tls: config.server_tls()?,
            client_tls: config.client_tls()?,
            credentials,
            config: Arc::new(config),
        })
    }
    pub fn id(&self) -> String {
        format!(
            "i-{:x}-{}",
            self.nonce,
            self.serial.fetch_add(1, Ordering::Relaxed)
        )
    }
    pub async fn ready(&self) -> bool {
        self.worker.lock().await.is_some()
    }
    pub async fn ask(&self, mut value: Value) -> Result<Value, Error> {
        let id = self.id();
        value["requestId"] = json!(id);
        let (tx, rx) = oneshot::channel();
        // Registration and disconnect cleanup use this same lock order.
        let worker = self.worker.lock().await;
        let sender = worker.as_ref().ok_or("worker unavailable")?.clone();
        self.pending.lock().await.insert(id.clone(), tx);
        drop(worker);
        let result = async {
            tokio::time::timeout(wire::WAIT, sender.send(value)).await??;
            Ok(tokio::time::timeout(wire::WAIT, rx).await??)
        }
        .await;
        self.pending.lock().await.remove(&id);
        result
    }
    pub async fn cancel(&self, message_id: &str) {
        if let Some(worker) = self.worker.lock().await.as_ref() {
            let _ = worker.try_send(json!({"type":"messageCancel", "messageId":message_id}));
        }
    }
    pub async fn worker(&self, stream: UnixStream) -> Result<(), Error> {
        let (read, mut write) = stream.into_split();
        let mut reader = BufReader::new(read);
        let hello = tokio::time::timeout(wire::WAIT, wire::frame(&mut reader)).await??;
        if hello["type"] != "workerHello" || hello["mxVersion"] != 2 {
            return Err("worker version mismatch".into());
        }
        let (tx, mut rx) = mpsc::channel::<Value>(32);
        {
            let mut worker = self.worker.lock().await;
            if worker.is_some() {
                return Err("one worker only".into());
            }
            *worker = Some(tx.clone());
        }
        let writer = tokio::spawn(async move {
            while let Some(value) = rx.recv().await {
                wire::write_frame(&mut write, &value).await?;
            }
            Ok::<(), Error>(())
        });
        let mut jobs = tokio::task::JoinSet::new();
        let mut uploads: HashMap<String, (Value, Vec<u8>, tokio::sync::OwnedSemaphorePermit)> =
            HashMap::new();
        let result: Result<(), Error> = async {
            tx.send(json!({"type":"workerReady", "mxVersion":2})).await?;
            loop {
                let v = wire::frame(&mut reader).await?;
                let id = wire::text(&v, "requestId", 100)?.to_owned();
                if id.is_empty() { return Err("empty identifier".into()); }
                match v["type"].as_str() {
                    Some("reply") => {
                        if let Some(pending) = self.pending.lock().await.remove(&id) { let _ = pending.send(v); }
                    },
                    Some("ping") => { tx.send(json!({"type":"pong", "requestId":id})).await?; },
                    Some("sendStart") => {
                        if !id.starts_with("o-") || uploads.contains_key(&id) { return Err("invalid upload identifier".into()); }
                        crate::smtp::validate_envelope(&v)?;
                        match self.outgoing.clone().try_acquire_owned() {
                            Ok(permit) => {
                                uploads.insert(id.clone(), (v, Vec::new(), permit));
                                tx.send(json!({"type":"sendAck", "requestId":id})).await?;
                            },
                            Err(_) => { tx.send(json!({"type":"sendError", "requestId":id, "code":451, "message":"Outbound capacity"})).await?; }
                        }
                    },
                    Some("sendChunk") => {
                        let (_, bytes, _) = uploads.get_mut(&id).ok_or("upload not started")?;
                        let chunk = wire::decode(&v)?;
                        if bytes.len() + chunk.len() > wire::MESSAGE { return Err("message limit".into()); }
                        bytes.extend_from_slice(&chunk);
                        tx.send(json!({"type":"sendAck", "requestId":id})).await?;
                    },
                    Some("sendEnd") => {
                        let (envelope, bytes, permit) = uploads.remove(&id).ok_or("upload not started")?;
                        let tx = tx.clone(); let gateway = self.clone();
                        jobs.spawn(async move {
                            let _permit = permit;
                            let results = crate::outbound::deliver(&gateway, &envelope, &bytes).await;
                            let _ = tx.send(json!({"type":"sendResult", "requestId":id, "recipients":results})).await;
                        });
                    },
                    Some("verify") => {
                        let tx = tx.clone(); let gateway = self.clone();
                        let Ok(permit) = self.outgoing.clone().try_acquire_owned() else {
                            tx.send(json!({"type":"verifyResult", "requestId":id, "ok":false})).await?;
                            continue;
                        };
                        jobs.spawn(async move {
                            let _permit = permit;
                            let ok = crate::outbound::verify(&gateway).await.is_ok();
                            let _ = tx.send(json!({"type":"verifyResult", "requestId":id, "ok":ok})).await;
                        });
                    },
                    _ => return Err("unknown worker frame".into()),
                }
                while jobs.try_join_next().is_some() {}
            }
        }.await;
        {
            let mut worker = self.worker.lock().await;
            *worker = None;
            self.pending.lock().await.clear();
        }
        jobs.abort_all();
        writer.abort();
        result
    }
}
