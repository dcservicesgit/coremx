use crate::{config::Config, wire::Error};
use mail_auth::{
    spf::verify::SpfParameters, AuthenticatedMessage, DkimResult, MessageAuthenticator,
};
use serde_json::{json, Value};
use std::{net::IpAddr, time::Duration};

pub fn resolver(config: &Config) -> Result<MessageAuthenticator, Error> {
    use mail_auth::hickory_resolver::config::{NameServerConfig, ResolverConfig, ResolverOpts};
    if let Some(server) = config.dns_server {
        let mut ns = NameServerConfig::udp_and_tcp(server.ip());
        for connection in &mut ns.connections {
            connection.port = server.port();
        }
        let mut options = ResolverOpts::default();
        options.timeout = Duration::from_secs(3);
        options.attempts = 2;
        Ok(MessageAuthenticator::new(
            ResolverConfig::from_name_servers(vec![ns]),
            options,
        )?)
    } else {
        Ok(MessageAuthenticator::new_system_conf()?)
    }
}
// mail-auth 0.13 selects the first parsable TXT record. RFC 7208 section 4.5
// requires exactly one SPF record, including each include/redirect lookup.
// Track parsed SPF records through its cache hook and validate their complete
// DNS RRsets before exposing the result. All work shares the 15-second budget.
#[derive(Default)]
struct SpfCache(std::sync::Mutex<std::collections::HashMap<Box<str>, mail_auth::Txt>>);
impl mail_auth::ResolverCache<Box<str>, mail_auth::Txt> for SpfCache {
    fn get<Q>(&self, key: &Q) -> Option<mail_auth::Txt>
    where
        Box<str>: std::borrow::Borrow<Q>,
        Q: std::hash::Hash + Eq + ?Sized,
    {
        self.0.lock().unwrap().get(key).cloned()
    }
    fn remove<Q>(&self, key: &Q) -> Option<mail_auth::Txt>
    where
        Box<str>: std::borrow::Borrow<Q>,
        Q: std::hash::Hash + Eq + ?Sized,
    {
        self.0.lock().unwrap().remove(key)
    }
    fn insert(&self, key: Box<str>, value: mail_auth::Txt, _: std::time::Instant) {
        self.0.lock().unwrap().insert(key, value);
    }
}
async fn spf(auth: &MessageAuthenticator, params: SpfParameters<'_>) -> Value {
    use mail_auth::hickory_resolver::proto::rr::RData;
    let cache = SpfCache::default();
    let output = auth
        .verify_spf(mail_auth::Parameters::new(params).with_txt_cache(&cache))
        .await;
    let names: Vec<_> = cache
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, value)| matches!(value, mail_auth::Txt::Spf(_)))
        .map(|(key, _)| key.clone())
        .collect();
    let mut result = format!("{:?}", output.result()).to_lowercase();
    for name in names {
        match auth.resolver().txt_lookup(name.as_ref()).await {
            Ok(records) => {
                let count = records
                    .answers()
                    .iter()
                    .filter(|record| {
                        let RData::TXT(txt) = &record.data else {
                            return false;
                        };
                        let bytes: Vec<u8> = txt
                            .txt_data
                            .iter()
                            .flat_map(|s| s.iter().copied())
                            .collect();
                        bytes.len() >= 6
                            && bytes[..6].eq_ignore_ascii_case(b"v=spf1")
                            && (bytes.len() == 6 || bytes[6] == b' ')
                    })
                    .count();
                if count != 1 {
                    result = "permerror".into();
                    break;
                }
            }
            Err(_) => {
                result = "temperror".into();
                break;
            }
        }
    }
    json!({"result":result,"domain":output.domain()})
}
pub async fn verify(
    auth: &MessageAuthenticator,
    bytes: &[u8],
    ip: IpAddr,
    helo: &str,
    sender: &str,
    host: &str,
    tls: bool,
) -> Value {
    let sender_domain = sender
        .rsplit_once('@')
        .map_or(helo, |(_, d)| d)
        .to_lowercase();
    let envelope = async {
        let params = if sender.is_empty() {
            SpfParameters::verify_ehlo(ip, helo, host)
        } else {
            SpfParameters::verify_mail_from(ip, helo, host, sender)
        };
        match tokio::time::timeout(Duration::from_secs(15), spf(auth, params)).await {
            Ok(output) => output,
            Err(_) => json!({"result":"temperror", "domain":sender_domain}),
        }
    };
    let ehlo = async {
        match tokio::time::timeout(
            Duration::from_secs(15),
            spf(auth, SpfParameters::verify_ehlo(ip, helo, host)),
        )
        .await
        {
            Ok(output) => output,
            Err(_) => json!({"result":"temperror", "domain":helo}),
        }
    };
    let dkim = async {
        let Some(message) = AuthenticatedMessage::parse(bytes) else {
            return vec![json!({"result":"permerror"})];
        };
        match tokio::time::timeout(Duration::from_secs(15), auth.verify_dkim(&message)).await {
            Ok(results) => results.iter().map(|output| {
                let result = match output.result() { DkimResult::Pass => "pass", DkimResult::Neutral(mail_auth::Error::Dkim(mail_auth::dkim::DkimError::FailedBodyHashMatch | mail_auth::dkim::DkimError::SignatureExpired)) => "fail", DkimResult::Neutral(_) => "permerror", DkimResult::Fail(_) => "fail", DkimResult::PermError(_) => "permerror", DkimResult::TempError(_) => "temperror", DkimResult::None => "none", };
                let weak = output.signature().is_some_and(|s| matches!(s.a, mail_auth::common::crypto::Algorithm::RsaSha1));
                json!({"result":if weak {"permerror"} else {result}, "domain":output.signature().map(|s| &s.d), "selector":output.signature().map(|s| &s.s), "bodyLengthLimited":output.signature().is_some_and(|s| s.l > 0)})
            }).collect(),
            Err(_) => vec![json!({"result":"temperror"})],
        }
    };
    let (spf, helo_spf, dkim) = tokio::join!(envelope, ehlo, dkim);
    json!({"source":"coremx-mx", "peer":ip.to_string(), "helo":helo, "tls":tls, "spf":spf, "heloSpf":helo_spf, "dkim":dkim})
}
