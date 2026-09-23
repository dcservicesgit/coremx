use crate::{
    connection::Connection,
    gateway::Gateway,
    wire::{self, Error},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tokio::net::TcpStream;

fn path(command: &str, prefix: &str, empty: bool) -> Option<(String, Vec<String>)> {
    if !command.to_ascii_uppercase().starts_with(prefix) {
        return None;
    }
    let rest = command.get(prefix.len()..)?;
    let (mailbox, options) = rest.split_once('>')?;
    if !wire::mailbox(mailbox, empty) || (!options.is_empty() && !options.starts_with(' ')) {
        return None;
    }
    Some((
        mailbox.to_owned(),
        options
            .split_whitespace()
            .map(str::to_ascii_uppercase)
            .collect(),
    ))
}
async fn reply(stream: &mut Connection, response: &Value) -> Result<u16, Error> {
    let code = u16::try_from(response["code"].as_u64().ok_or("missing reply code")?)?;
    if ![250, 451, 452, 550, 552, 554].contains(&code) {
        return Err("invalid worker SMTP code".into());
    }
    stream
        .say(&format!(
            "{code} {}\r\n",
            wire::text(response, "message", 300)?
        ))
        .await?;
    Ok(code)
}
pub async fn inbound(socket: TcpStream, gateway: Gateway) -> Result<(), Error> {
    let peer = socket.peer_addr()?.ip();
    let mut stream = Connection::new(socket);
    if !gateway.ready().await {
        return stream.say("421 4.3.0 Mail worker unavailable\r\n").await;
    }
    stream
        .say(&format!("220 {} ESMTP CoreMX\r\n", gateway.hostname))
        .await?;
    let mut helo = String::new();
    let mut sender: Option<String> = None;
    let mut recipients: Vec<String> = Vec::new();
    let mut commands = 0;
    loop {
        commands += 1;
        if commands > 1000 {
            return stream.say("421 4.5.3 Session command limit\r\n").await;
        }
        let bytes = stream.read(512).await?;
        if !bytes.is_ascii() || bytes.iter().any(|b| *b < 32 || *b == 127) {
            stream.say("500 5.5.2 ASCII command required\r\n").await?;
            continue;
        }
        let command = String::from_utf8(bytes)?;
        let upper = command.to_ascii_uppercase();
        if upper.starts_with("EHLO ") || upper.starts_with("HELO ") {
            let name = &command[5..];
            if !crate::config::hostname(name)
                && !name
                    .strip_prefix('[')
                    .and_then(|s| s.strip_suffix(']'))
                    .is_some_and(|s| {
                        s.strip_prefix("IPv6:")
                            .unwrap_or(s)
                            .parse::<std::net::IpAddr>()
                            .is_ok()
                    })
            {
                stream.say("501 5.5.2 Invalid greeting\r\n").await?;
                continue;
            }
            helo = name.to_owned();
            sender = None;
            recipients.clear();
            if upper.starts_with("EHLO ") {
                stream
                    .say(&format!(
                        "250-{}\r\n250-SIZE {}\r\n250-8BITMIME\r\n{}250 ENHANCEDSTATUSCODES\r\n",
                        gateway.hostname,
                        wire::MESSAGE,
                        if gateway.server_tls.is_some() && !stream.encrypted {
                            "250-STARTTLS\r\n"
                        } else {
                            ""
                        }
                    ))
                    .await?;
            } else {
                stream.say(&format!("250 {}\r\n", gateway.hostname)).await?;
            }
        } else if upper == "STARTTLS" {
            if helo.is_empty() || stream.encrypted || gateway.server_tls.is_none() {
                stream.say("503 5.5.1 STARTTLS unavailable\r\n").await?;
                continue;
            }
            if !stream.io.buffer().is_empty() {
                return stream.say("554 5.5.0 Do not pipeline STARTTLS\r\n").await;
            }
            stream.say("220 2.0.0 Ready for TLS\r\n").await?;
            stream = stream
                .server_tls(gateway.server_tls.clone().unwrap())
                .await?;
            helo.clear();
            sender = None;
            recipients.clear();
        } else if upper == "QUIT" {
            return stream.say("221 2.0.0 Bye\r\n").await;
        } else if upper == "NOOP" {
            stream.say("250 2.0.0 OK\r\n").await?;
        } else if upper == "RSET" {
            sender = None;
            recipients.clear();
            stream.say("250 2.0.0 Reset\r\n").await?;
        } else if upper.starts_with("MAIL ") {
            sender = None;
            recipients.clear();
            if helo.is_empty() {
                stream.say("503 5.5.1 EHLO required\r\n").await?;
                continue;
            }
            if !stream.encrypted
                && gateway
                    .config
                    .tls
                    .as_ref()
                    .is_some_and(|tls| tls.require_tls)
            {
                stream.say("530 5.7.0 STARTTLS required\r\n").await?;
                continue;
            }
            let Some((address, options)) = path(&command, "MAIL FROM:<", true) else {
                stream.say("501 5.5.2 Invalid sender\r\n").await?;
                continue;
            };
            if options.iter().any(|s| {
                s != "BODY=8BITMIME"
                    && s != "BODY=7BIT"
                    && s.strip_prefix("SIZE=")
                        .is_none_or(|n| n.parse::<usize>().is_err())
            }) {
                stream.say("555 5.5.4 Unsupported MAIL option\r\n").await?;
                continue;
            }
            if options.iter().any(|s| {
                s.strip_prefix("SIZE=")
                    .is_some_and(|n| n.parse::<usize>().unwrap() > wire::MESSAGE)
            }) {
                stream.say("552 5.3.4 Message too large\r\n").await?;
                continue;
            }
            sender = Some(address);
            stream.say("250 2.1.0 Sender accepted\r\n").await?;
        } else if upper.starts_with("RCPT ") {
            if sender.is_none() {
                stream.say("503 5.5.1 MAIL required\r\n").await?;
                continue;
            }
            let Some((recipient, options)) = path(&command, "RCPT TO:<", false) else {
                stream.say("501 5.5.2 Invalid recipient\r\n").await?;
                continue;
            };
            if !options.is_empty() {
                stream.say("555 5.5.4 Unsupported RCPT option\r\n").await?;
                continue;
            }
            if recipients.len() >= 100 {
                stream.say("452 4.5.3 Recipient limit\r\n").await?;
                continue;
            }
            match gateway.ask(json!({"type":"checkRecipient", "sender":sender, "recipient":recipient, "recipients":recipients, "peer":peer.to_string()})).await {
                Ok(v) => { if reply(&mut stream, &v).await? == 250 && !recipients.contains(&recipient) { recipients.push(recipient); } },
                Err(_) => stream.say("451 4.3.0 Mail worker unavailable\r\n").await?,
            }
        } else if upper == "DATA" {
            if recipients.is_empty() {
                stream.say("503 5.5.1 RCPT required\r\n").await?;
                continue;
            }
            stream.say("354 End with <CRLF>.<CRLF>\r\n").await?;
            let mut raw = Vec::new();
            let mut header_end = None;
            let mut signatures = 0;
            loop {
                let mut line = stream.read(1001).await?;
                if line == b"." {
                    break;
                }
                if line.starts_with(b".") {
                    line.remove(0);
                }
                if line.len() > 998 {
                    return stream.say("552 5.3.4 SMTP line too long\r\n").await;
                }
                if header_end.is_none() {
                    if line.is_empty() {
                        header_end = Some(raw.len());
                    }
                    if line.len() >= 15 && line[..15].eq_ignore_ascii_case(b"dkim-signature:") {
                        signatures += 1;
                    }
                    if raw.len() > 128 * 1024 || signatures > 20 {
                        return stream.say("552 5.3.4 Header verification limit\r\n").await;
                    }
                }
                if raw.len() + line.len() + 2 > wire::MESSAGE {
                    return stream.say("552 5.3.4 Message too large\r\n").await;
                }
                raw.extend_from_slice(&line);
                raw.extend_from_slice(b"\r\n");
            }
            let authentication = crate::authentication::verify(
                &gateway.auth,
                &raw,
                peer,
                &helo,
                sender.as_ref().unwrap(),
                &gateway.hostname,
                stream.encrypted,
            )
            .await;
            let id = gateway.id();
            let date = time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc2822)?;
            let trace = format!(
                "Received: from {helo} ([{peer}])\r\n\tby {} with {} id {id};\r\n\t{date}\r\n",
                gateway.hostname,
                if stream.encrypted { "ESMTPS" } else { "ESMTP" }
            );
            if raw.len() + trace.len() > wire::MESSAGE {
                stream.say("552 5.3.4 Message too large\r\n").await?;
                sender = None;
                recipients.clear();
                continue;
            }
            // Verify original bytes first. Only our own transport trace is added afterward.
            let raw = [trace.as_bytes(), &raw].concat();
            let outcome: Result<Value, Error> = async {
                let start = gateway.ask(json!({"type":"messageStart", "messageId":id, "sender":sender, "recipients":recipients, "peer":peer.to_string(), "authentication":authentication})).await?;
                if start["code"] != 250 { return Ok(start); }
                for chunk in raw.chunks(wire::CHUNK) {
                    let result = gateway.ask(json!({"type":"messageChunk", "messageId":id, "data":STANDARD.encode(chunk)})).await?;
                    if result["code"] != 250 { return Ok(result); }
                }
                gateway.ask(json!({"type":"messageEnd", "messageId":id})).await
            }.await;
            gateway.cancel(&id).await;
            sender = None;
            recipients.clear();
            match outcome {
                Ok(v) => {
                    reply(&mut stream, &v).await?;
                }
                Err(_) => stream.say("451 4.3.0 Message not acknowledged\r\n").await?,
            }
        } else {
            stream.say("502 5.5.1 Unsupported command\r\n").await?;
        }
    }
}
pub fn validate_envelope(v: &Value) -> Result<(), Error> {
    if !wire::mailbox(wire::text(v, "sender", 254)?, true) {
        return Err("invalid sender".into());
    }
    let recipients = v["recipients"].as_array().ok_or("missing recipients")?;
    if recipients.is_empty()
        || recipients.len() > 100
        || recipients
            .iter()
            .any(|s| !s.as_str().is_some_and(|s| wire::mailbox(s, false)))
    {
        return Err("invalid recipients".into());
    }
    Ok(())
}
