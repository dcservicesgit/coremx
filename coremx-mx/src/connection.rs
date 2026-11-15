use crate::wire::{self, Error};
use std::sync::Arc;
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
};
use tokio_rustls::{rustls, TlsAcceptor, TlsConnector};
pub trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}
pub struct Connection {
    pub io: BufReader<Box<dyn Io>>,
    pub encrypted: bool,
}
impl Connection {
    pub fn new(socket: TcpStream) -> Self {
        Self {
            io: BufReader::new(Box::new(socket)),
            encrypted: false,
        }
    }
    pub async fn put(&mut self, bytes: &[u8]) -> Result<(), Error> {
        tokio::time::timeout(wire::WAIT, self.io.get_mut().write_all(bytes)).await??;
        Ok(())
    }
    pub async fn say(&mut self, text: &str) -> Result<(), Error> {
        self.put(text.as_bytes()).await?;
        // TLS may accept plaintext while encrypted records remain buffered.
        // Drain command/reply boundaries before waiting for the peer to read.
        tokio::time::timeout(wire::WAIT, self.io.get_mut().flush()).await??;
        Ok(())
    }
    pub async fn read(&mut self, max: usize) -> Result<Vec<u8>, Error> {
        let mut bytes = tokio::time::timeout(wire::WAIT, wire::line(&mut self.io, max)).await??;
        if !bytes.ends_with(b"\r\n") || bytes[..bytes.len() - 2].contains(&b'\r') {
            return Err("strict SMTP CRLF required".into());
        }
        bytes.truncate(bytes.len() - 2);
        Ok(bytes)
    }
    pub async fn server_tls(self, config: Arc<rustls::ServerConfig>) -> Result<Self, Error> {
        if !self.io.buffer().is_empty() {
            return Err("plaintext pipelining across STARTTLS".into());
        }
        let stream = tokio::time::timeout(
            wire::WAIT,
            TlsAcceptor::from(config).accept(self.io.into_inner()),
        )
        .await??;
        Ok(Self {
            io: BufReader::new(Box::new(stream)),
            encrypted: true,
        })
    }
    pub async fn client_tls(
        self,
        host: &str,
        config: Arc<rustls::ClientConfig>,
    ) -> Result<Self, Error> {
        if !self.io.buffer().is_empty() {
            return Err("plaintext data across STARTTLS".into());
        }
        let name = rustls::pki_types::ServerName::try_from(host.trim_end_matches('.').to_owned())?;
        let stream = tokio::time::timeout(
            wire::WAIT,
            TlsConnector::from(config).connect(name, self.io.into_inner()),
        )
        .await??;
        Ok(Self {
            io: BufReader::new(Box::new(stream)),
            encrypted: true,
        })
    }
}
