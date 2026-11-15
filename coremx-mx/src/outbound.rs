use crate::{
    connection::Connection,
    gateway::Gateway,
    routing::{self, Target},
    wire::{self, Error},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use tokio::net::TcpStream;

async fn response(stream: &mut Connection) -> Result<(u16, Vec<String>), Error> {
    let mut expected = None;
    let mut lines = Vec::new();
    for _ in 0..100 {
        let bytes = stream.read(512).await?;
        if bytes.len() < 4
            || !bytes[..3].iter().all(u8::is_ascii_digit)
            || ![b' ', b'-'].contains(&bytes[3])
        {
            return Err("invalid SMTP response".into());
        }
        let code: u16 = std::str::from_utf8(&bytes[..3])?.parse()?;
        if !(200..600).contains(&code) || expected.is_some_and(|c| c != code) {
            return Err("inconsistent SMTP response".into());
        }
        expected = Some(code);
        lines.push(String::from_utf8_lossy(&bytes[4..]).to_ascii_uppercase());
        if bytes[3] == b' ' {
            return Ok((code, lines));
        }
    }
    Err("SMTP response limit".into())
}
async fn ehlo(stream: &mut Connection, host: &str) -> Result<Vec<String>, Error> {
    stream.say(&format!("EHLO {host}\r\n")).await?;
    let (code, lines) = response(stream).await?;
    if code != 250 {
        return Err("destination EHLO rejected".into());
    }
    Ok(lines)
}
async fn connect(g: &Gateway, target: &Target) -> Result<(Connection, Vec<String>), Error> {
    let socket = tokio::time::timeout(wire::WAIT, TcpStream::connect(target.address)).await??;
    let mut stream = Connection::new(socket);
    let relay = if g.config.delivery.mode == "relay" {
        g.config.delivery.relay.as_ref()
    } else {
        None
    };
    if relay.is_some_and(|r| r.tls == "implicit") {
        stream = stream
            .client_tls(&target.host, g.client_tls.clone())
            .await?;
    }
    if response(&mut stream).await?.0 != 220 {
        return Err("destination greeting rejected".into());
    }
    let mut caps = ehlo(&mut stream, &g.hostname).await?;
    let require_tls = relay.is_some_and(|r| r.tls != "none") || g.config.delivery.require_tls;
    if !stream.encrypted && relay.is_none_or(|r| r.tls != "none") {
        if caps.iter().any(|c| c == "STARTTLS") {
            stream.say("STARTTLS\r\n").await?;
            if response(&mut stream).await?.0 != 220 {
                return Err("STARTTLS rejected".into());
            }
            stream = stream
                .client_tls(&target.host, g.client_tls.clone())
                .await?;
            caps = ehlo(&mut stream, &g.hostname).await?;
        } else if require_tls {
            return Err("destination does not offer required TLS".into());
        }
    }
    if let Some((username, password)) = &g.credentials {
        if !stream.encrypted {
            return Err("refusing plaintext credentials".into());
        }
        let mechanisms: Vec<_> = caps
            .iter()
            .filter_map(|c| c.strip_prefix("AUTH "))
            .flat_map(str::split_whitespace)
            .collect();
        if mechanisms.contains(&"PLAIN") {
            stream
                .say(&format!(
                    "AUTH PLAIN {}\r\n",
                    STANDARD.encode(format!("\0{username}\0{password}"))
                ))
                .await?;
            if response(&mut stream).await?.0 != 235 {
                return Err("relay authentication rejected".into());
            }
        } else if mechanisms.contains(&"LOGIN") {
            stream.say("AUTH LOGIN\r\n").await?;
            if response(&mut stream).await?.0 != 334 {
                return Err("relay authentication rejected".into());
            }
            stream
                .say(&format!("{}\r\n", STANDARD.encode(username)))
                .await?;
            if response(&mut stream).await?.0 != 334 {
                return Err("relay authentication rejected".into());
            }
            stream
                .say(&format!("{}\r\n", STANDARD.encode(password)))
                .await?;
            if response(&mut stream).await?.0 != 235 {
                return Err("relay authentication rejected".into());
            }
        } else {
            return Err("relay supports neither AUTH PLAIN nor LOGIN".into());
        }
    }
    Ok((stream, caps))
}
pub async fn verify(g: &Gateway) -> Result<(), Error> {
    // Direct mode has no single destination to probe. Readiness is local configuration/worker readiness.
    if g.config.delivery.mode == "direct" {
        return Ok(());
    }
    let check = async {
        for target in routing::targets(g, "")
            .await
            .map_err(|_| "relay DNS unavailable")?
        {
            if let Ok((mut stream, _)) = connect(g, &target).await {
                let _ = stream.say("QUIT\r\n").await;
                let _ = response(&mut stream).await;
                return Ok::<(), Error>(());
            }
        }
        Err("relay unavailable".into())
    };
    tokio::time::timeout(Duration::from_secs(20), check).await?
}
fn state(code: u16) -> &'static str {
    if code >= 500 {
        "rejected"
    } else {
        "deferred"
    }
}
fn result(recipient: &str, code: u16, value: &str) -> Value {
    json!({"recipient":recipient,"state":value,"code":code})
}
async fn attempt(
    g: &Gateway,
    target: &Target,
    sender: &str,
    recipients: &[String],
    bytes: &[u8],
) -> Vec<Value> {
    let mut results: Vec<_> = recipients
        .iter()
        .map(|r| result(r, 451, "deferred"))
        .collect();
    let mut accepted = Vec::new();
    let mut final_sent = false;
    let work = async {
        let (mut stream, caps) = connect(g, target).await?;
        let eight_bit = bytes.iter().any(|b| *b > 127);
        if eight_bit && !caps.iter().any(|c| c == "8BITMIME") {
            for r in &mut results {
                r["state"] = json!("rejected");
                r["code"] = json!(554);
            }
            return Ok::<(), Error>(());
        }
        let options = if eight_bit { " BODY=8BITMIME" } else { "" };
        stream
            .say(&format!("MAIL FROM:<{sender}>{options}\r\n"))
            .await?;
        let code = response(&mut stream).await?.0;
        if code != 250 {
            for r in &mut results {
                r["state"] = json!(state(code));
                r["code"] = json!(code);
            }
            return Ok(());
        }
        for (i, r) in results.iter_mut().enumerate() {
            stream
                .say(&format!("RCPT TO:<{}>\r\n", recipients[i]))
                .await?;
            let code = response(&mut stream).await?.0;
            if [250, 251, 252].contains(&code) {
                accepted.push(i);
            } else {
                r["state"] = json!(state(code));
                r["code"] = json!(code);
            }
        }
        if accepted.is_empty() {
            return Ok(());
        }
        stream.say("DATA\r\n").await?;
        let code = response(&mut stream).await?.0;
        if code != 354 {
            for &i in &accepted {
                results[i]["state"] = json!(state(code));
                results[i]["code"] = json!(code);
            }
            return Ok(());
        }
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            if line.first() == Some(&b'.') {
                stream.put(b".").await?;
            }
            stream.put(line).await?;
        }
        final_sent = true;
        stream.say(".\r\n").await?;
        let code = response(&mut stream).await?.0;
        for &i in &accepted {
            results[i]["state"] = json!(if code == 250 { "accepted" } else { state(code) });
            results[i]["code"] = json!(code);
        }
        Ok(())
    };
    if !matches!(
        tokio::time::timeout(Duration::from_secs(60), work).await,
        Ok(Ok(()))
    ) {
        for i in accepted {
            results[i]["state"] = json!(if final_sent { "uncertain" } else { "deferred" });
            results[i]["code"] = json!(451);
        }
    }
    results
}
pub async fn deliver(g: &Gateway, envelope: &Value, bytes: &[u8]) -> Vec<Value> {
    let recipients: Vec<String> = envelope["recipients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let mut results: Vec<_> = recipients
        .iter()
        .map(|r| result(r, 451, "deferred"))
        .collect();
    if bytes.split_inclusive(|b| *b == b'\n').any(|b| {
        !b.ends_with(b"\r\n")
            || b.len() > 1000
            || b[..b.len() - 2].contains(&b'\r')
            || b.contains(&0)
    }) {
        return recipients
            .iter()
            .map(|r| result(r, 554, "rejected"))
            .collect();
    }
    let mut groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, recipient) in recipients.iter().enumerate() {
        groups
            .entry(if g.config.delivery.mode == "relay" {
                String::new()
            } else {
                recipient.rsplit_once('@').unwrap().1.to_lowercase()
            })
            .or_default()
            .push(i);
    }
    let started = Instant::now();
    for (domain, indices) in groups {
        if started.elapsed() > Duration::from_secs(300) {
            break;
        }
        let targets =
            match tokio::time::timeout(Duration::from_secs(20), routing::targets(g, &domain)).await
            {
                Ok(Ok(targets)) => targets,
                code => {
                    let code = match code {
                        Ok(Err(code)) => code,
                        _ => 451,
                    };
                    for &i in &indices {
                        results[i] = result(&recipients[i], code, state(code));
                    }
                    continue;
                }
            };
        for target in targets {
            if started.elapsed() > Duration::from_secs(300) {
                break;
            }
            let remaining: Vec<_> = indices
                .iter()
                .copied()
                .filter(|i| results[*i]["state"] == "deferred")
                .collect();
            if remaining.is_empty() {
                break;
            }
            let subset: Vec<_> = remaining.iter().map(|i| recipients[*i].clone()).collect();
            let outcomes = attempt(
                g,
                &target,
                envelope["sender"].as_str().unwrap(),
                &subset,
                bytes,
            )
            .await;
            for (index, outcome) in remaining.into_iter().zip(outcomes) {
                results[index] = outcome;
            }
        }
    }
    results
}
