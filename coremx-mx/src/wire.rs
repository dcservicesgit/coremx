use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::{io, time::Duration};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub const CHUNK: usize = 32768;
pub const FRAME: usize = 65536;
pub const MESSAGE: usize = 32 * 1024 * 1024;
pub const WAIT: Duration = Duration::from_secs(30);

// Read incrementally: read_line/read_until alone can allocate without a bound.
pub async fn line<R: AsyncBufRead + Unpin>(reader: &mut R, max: usize) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        let n = available
            .iter()
            .position(|b| *b == b'\n')
            .map_or(available.len(), |n| n + 1);
        if bytes.len() + n > max {
            return Err("line limit".into());
        }
        bytes.extend_from_slice(&available[..n]);
        reader.consume(n);
        if bytes.last() == Some(&b'\n') {
            return Ok(bytes);
        }
    }
}
pub async fn frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Value, Error> {
    Ok(serde_json::from_slice(
        &tokio::time::timeout(Duration::from_secs(60), line(reader, FRAME)).await??,
    )?)
}
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<(), Error> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    if bytes.len() > FRAME {
        return Err("frame limit".into());
    }
    tokio::time::timeout(WAIT, writer.write_all(&bytes)).await??;
    Ok(())
}
pub fn text<'a>(v: &'a Value, key: &str, max: usize) -> Result<&'a str, Error> {
    let s = v[key].as_str().ok_or("missing string")?;
    if s.len() > max || s.bytes().any(|b| b < 32 || b == 127) {
        return Err("invalid string".into());
    }
    Ok(s)
}
pub fn decode(v: &Value) -> Result<Vec<u8>, Error> {
    let s = text(v, "data", CHUNK.div_ceil(3) * 4)?;
    let b = STANDARD.decode(s)?;
    if b.is_empty() || b.len() > CHUNK || STANDARD.encode(&b) != s {
        return Err("invalid chunk".into());
    }
    Ok(b)
}
pub fn mailbox(s: &str, allow_empty: bool) -> bool {
    (allow_empty && s.is_empty())
        || (s.len() <= 254
            && s.is_ascii()
            && s.rsplit_once('@').is_some_and(|(local, domain)| {
                !local.is_empty()
                    && local.len() <= 64
                    && !local.contains('@')
                    && crate::config::hostname(domain)
            })
            && !s
                .bytes()
                .any(|b| b <= 32 || b >= 127 || b"<>\\\"".contains(&b)))
}
