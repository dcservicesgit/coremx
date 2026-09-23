use crate::wire::Error;
use serde::Deserialize;
use std::{net::SocketAddr, sync::Arc};
use tokio_rustls::rustls;

#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub bind: SocketAddr,
    pub hostname: String,
    pub worker_socket: String,
    pub tls: Option<InboundTls>,
    pub delivery: Delivery,
    pub dns_server: Option<SocketAddr>,
    pub ca_file: Option<String>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InboundTls {
    pub certificate: String,
    pub private_key: String,
    #[serde(default)]
    pub require_tls: bool,
}
#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Delivery {
    pub mode: String,
    pub relay: Option<Relay>,
    pub require_tls: bool,
    pub allow_private_networks: bool,
    pub port: u16,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Relay {
    pub host: String,
    pub port: u16,
    pub tls: String,
    pub username: Option<String>,
    pub password_file: Option<String>,
}
impl Default for Delivery {
    fn default() -> Self {
        Self {
            mode: "direct".into(),
            relay: None,
            require_tls: false,
            allow_private_networks: false,
            port: 25,
        }
    }
}
impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:2525".parse().unwrap(),
            hostname: "mail.localhost".into(),
            worker_socket: "/run/coremx/mx.sock".into(),
            tls: None,
            delivery: Delivery::default(),
            dns_server: None,
            ca_file: None,
        }
    }
}
pub fn hostname(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}
impl Config {
    pub fn load() -> Result<Self, Error> {
        let config: Self = if let Ok(path) = std::env::var("COREMX_MX_CONFIG") {
            serde_json::from_slice(&std::fs::read(path)?)?
        } else {
            let mut c = Self::default();
            if let Ok(v) = std::env::var("COREMX_MX_BIND") {
                c.bind = v.parse()?;
            }
            if let Ok(v) = std::env::var("COREMX_MX_HOSTNAME") {
                c.hostname = v;
            }
            if let Ok(v) = std::env::var("COREMX_MX_WORKER_SOCKET") {
                c.worker_socket = v;
            }
            if let Ok(v) = std::env::var("COREMX_MX_RELAY") {
                let addr: SocketAddr = v.parse()?;
                c.delivery.mode = "relay".into();
                c.delivery.relay = Some(Relay {
                    host: addr.ip().to_string(),
                    port: addr.port(),
                    tls: "none".into(),
                    username: None,
                    password_file: None,
                });
            }
            c
        };
        if !hostname(&config.hostname) || !std::path::Path::new(&config.worker_socket).is_absolute()
        {
            return Err("valid hostname and absolute workerSocket required".into());
        }
        if !config.bind.ip().is_loopback() && config.tls.is_none() {
            return Err(
                "public SMTP requires a TLS certificate; plaintext-only is limited to loopback"
                    .into(),
            );
        }
        if !["direct", "relay"].contains(&config.delivery.mode.as_str())
            || config.delivery.port == 0
        {
            return Err("invalid delivery mode/port".into());
        }
        if config.delivery.mode == "direct" && config.delivery.relay.is_some() {
            return Err("direct mode cannot configure a relay".into());
        }
        if config.delivery.mode == "relay" {
            let r = config
                .delivery
                .relay
                .as_ref()
                .ok_or("relay configuration required")?;
            if (!hostname(&r.host) && r.host.parse::<std::net::IpAddr>().is_err())
                || r.port == 0
                || !["starttls", "implicit", "none"].contains(&r.tls.as_str())
            {
                return Err("invalid relay".into());
            }
            if r.tls == "none"
                && !r
                    .host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
            {
                return Err("external relay requires TLS".into());
            }
            if r.username.is_some() != r.password_file.is_some()
                || (r.username.is_some() && r.tls == "none")
            {
                return Err("relay authentication requires TLS, username and passwordFile".into());
            }
            if r.port == config.bind.port()
                && r.host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip == config.bind.ip())
            {
                return Err("relay cannot be the inbound listener".into());
            }
        }
        Ok(config)
    }
    pub fn server_tls(&self) -> Result<Option<Arc<rustls::ServerConfig>>, Error> {
        let Some(tls) = &self.tls else {
            return Ok(None);
        };
        let certs = rustls_pemfile::certs(&mut std::io::BufReader::new(std::fs::File::open(
            &tls.certificate,
        )?))
        .collect::<Result<Vec<_>, _>>()?;
        let key = rustls_pemfile::private_key(&mut std::io::BufReader::new(std::fs::File::open(
            &tls.private_key,
        )?))?
        .ok_or("TLS private key missing")?;
        Ok(Some(Arc::new(
            rustls::ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(certs, key)?,
        )))
    }
    pub fn client_tls(&self) -> Result<Arc<rustls::ClientConfig>, Error> {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        if let Some(file) = &self.ca_file {
            for cert in
                rustls_pemfile::certs(&mut std::io::BufReader::new(std::fs::File::open(file)?))
            {
                roots.add(cert?)?;
            }
        }
        Ok(Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        ))
    }
}
