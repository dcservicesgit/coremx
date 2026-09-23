use crate::gateway::Gateway;
use mail_auth::hickory_resolver::proto::rr::RData;
use rand::seq::SliceRandom;
use std::net::{IpAddr, SocketAddr};

#[derive(Clone)]
pub struct Target {
    pub host: String,
    pub address: SocketAddr,
}
pub fn public_ip(ip: IpAddr) -> bool {
    let ip = match ip {
        IpAddr::V6(ip) if ip.to_ipv4_mapped().is_some() => IpAddr::V4(ip.to_ipv4_mapped().unwrap()),
        other => other,
    };
    let blocked = [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "::/96",
        "::ffff:0:0/96",
        "64:ff9b::/96",
        "64:ff9b:1::/48",
        "100::/64",
        "2001::/23",
        "2001:db8::/32",
        "2002::/16",
        "fc00::/7",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
    ];
    !blocked
        .iter()
        .any(|cidr| cidr.parse::<ipnet::IpNet>().unwrap().contains(&ip))
}
async fn addresses(g: &Gateway, host: &str, port: u16, direct: bool) -> Result<Vec<Target>, u16> {
    let ips: Vec<IpAddr> = if let Ok(ip) = host.parse() {
        vec![ip]
    } else {
        match g
            .auth
            .resolver()
            .lookup_ip(format!("{}.", host.trim_end_matches('.')))
            .await
        {
            Ok(lookup) => lookup.iter().take(16).collect(),
            Err(e) => {
                return Err(if e.is_nx_domain() || e.is_no_records_found() {
                    550
                } else {
                    451
                })
            }
        }
    };
    let result: Vec<_> = ips
        .into_iter()
        .filter(|ip| !direct || g.config.delivery.allow_private_networks || public_ip(*ip))
        .map(|ip| Target {
            host: host.trim_end_matches('.').to_owned(),
            address: SocketAddr::new(ip, port),
        })
        .collect();
    if result.is_empty() {
        Err(451)
    } else {
        Ok(result)
    }
}
pub async fn targets(g: &Gateway, domain: &str) -> Result<Vec<Target>, u16> {
    if g.config.delivery.mode == "relay" {
        let relay = g.config.delivery.relay.as_ref().unwrap();
        return addresses(g, &relay.host, relay.port, false).await;
    }
    let mut hosts = match g.auth.resolver().mx_lookup(format!("{domain}.")).await {
        Ok(lookup) => lookup
            .answers()
            .iter()
            .filter_map(|record| match &record.data {
                RData::MX(mx) => Some((mx.preference, mx.exchange.to_utf8())),
                _ => None,
            })
            .collect::<Vec<_>>(),
        Err(e) if e.is_nx_domain() => return Err(550),
        Err(e) if e.is_no_records_found() => Vec::new(),
        Err(_) => return Err(451),
    };
    if hosts.iter().any(|(_, host)| host == ".") {
        return Err(556);
    }
    if hosts.is_empty() {
        hosts.push((0, domain.to_owned()));
    }
    hosts.shuffle(&mut rand::thread_rng());
    hosts.sort_by_key(|(priority, _)| *priority);
    let mut result = Vec::new();
    let mut temporary = false;
    for (_, host) in hosts.into_iter().take(16) {
        match addresses(g, &host, g.config.delivery.port, true).await {
            Ok(mut targets) => result.append(&mut targets),
            Err(code) => temporary |= code == 451,
        }
    }
    if result.is_empty() {
        Err(if temporary { 451 } else { 550 })
    } else {
        result.truncate(32);
        Ok(result)
    }
}
