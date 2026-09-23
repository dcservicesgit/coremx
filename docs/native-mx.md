# Native SMTP transport

`coremx-mx` is CoreMX's Rust SMTP executable, following CentralFW's executable/Node-worker boundary. The native path supports public SMTP with STARTTLS, SPF/DKIM verification, direct DNS/MX delivery and an authenticated upstream SMTP relay. Postfix is optional. Enable `coremx.experimentalNativeMX: true` to select the native worker and outbox transport; it remains disabled by default pending deployment acceptance.

## Ownership and acceptance

- Rust owns SMTP/TLS connections, DNS routing, authentication checks and the private Unix worker listener. Node owns sender rules, encrypted mailbox storage, Mail review and the durable outbox.
- Public inbound SMTP accepts only configured local mailboxes/aliases. It does not provide SMTP AUTH or general relay access. Users submit through the authenticated CoreMX application.
- Unknown senders are held for approval. An allow rule also requires a matching SPF or DKIM result on the native path; see [inbound review](inbound-review.md).
- Up to 100 recipients are committed atomically to their inbox/review destinations before the final SMTP `250`. Aliases to the same mailbox receive one copy. Quota, address and policy changes are rechecked at commit. A failure commits no recipient.
- SMTP envelope and DKIM/SPF results are stored as trusted metadata. Original MIME is verified before CoreMX prepends its own Received trace. Untrusted Authentication-Results headers never control policy.

## Configuration

Copy either [direct delivery](../deploy/mx.direct.example.json) or [upstream relay](../deploy/mx.relay.example.json) to `/etc/coremx/mx.json`, replacing example addresses and paths. Set `COREMX_MX_CONFIG=/etc/coremx/mx.json`. JSON uses camelCase and rejects unknown fields. The JSON file takes precedence over legacy environment variables.

A non-loopback bind requires a readable PEM certificate chain and matching private key. Provision certificates separately and restart the executable after renewal; issuance and live reload are not implemented. TLS 1.2/1.3 is supported. `tls.requireTls: false` permits ordinary SMTP before STARTTLS, as commonly needed for public MX interoperability; set it to `true` to require encryption before accepting MAIL FROM. STARTTLS discards pre-TLS session/envelope state and requires a new greeting.

Use `0.0.0.0:25` for IPv4 or `[::]:25` for an IPv6 listener (IPv4 dual-stack behavior depends on the host). The supplied [systemd unit](../deploy/coremx-mx.service) grants only `CAP_NET_BIND_SERVICE` so the service identity can bind port 25. CoreMX creates the private runtime directory; the worker socket is mode `0600`. The executable and Node service must share the service identity and worker socket path. Native mode disables the legacy LMTP and Postfix lookup listeners, keeping inbound authentication on the native path. No service is installed or started by these scripts.

### Direct delivery

`delivery.mode: "direct"` resolves each recipient domain's MX records, honors preference ordering, randomizes ties and tries alternative hosts/addresses for temporary failures. Missing MX falls back to A/AAAA; a null MX is rejected, as is a nonexistent domain. Connections use resolved addresses directly to avoid a second DNS resolution between filtering and connecting.

The default outbound port is 25. Direct targets in private, loopback, link-local and reserved ranges are blocked; `delivery.allowPrivateNetworks: true` is an explicit lab/private-mail-system override. This does not apply to an explicitly configured relay. Avoid configuring your own inbound listener as an upstream relay.

Direct delivery uses opportunistic STARTTLS: an MX without STARTTLS may receive plaintext unless `delivery.requireTls: true`. If STARTTLS is advertised, certificate/hostname validation must succeed; a failed handshake never falls back to plaintext on that connection. A destination with a self-signed certificate can therefore remain deferred. Trust uses bundled WebPKI roots, optionally supplemented by `caFile` containing PEM CA certificates. There is no insecure certificate override. DNS uses the system resolver, or the optional `dnsServer` literal IP:port for a trusted resolver.

### Upstream relay, including AWS SES

`delivery.mode: "relay"` sends **all outgoing recipients through the configured relay**, including recipients in different domains. It performs no recipient MX lookup and never falls back to direct delivery. Configure:

| Field under `delivery.relay` | Meaning |
| --- | --- |
| `host`, `port` | Provider SMTP hostname and port |
| `tls: "starttls"` | Mandatory STARTTLS, commonly port 587 |
| `tls: "implicit"` | TLS from connection establishment, commonly port 465 |
| `username`, `passwordFile` | Optional SMTP credentials; both required together |

AUTH PLAIN and LOGIN run only after validated TLS. The password is read at startup from a separate file; keep it mode `0600`, readable by the service identity, outside the repository. Trailing line endings are stripped. A plaintext relay (`tls: "none"`) is allowed only at a literal loopback address, without credentials, for a local MTA. Restart after credential changes.

The relay example uses the AWS SES London endpoint. Substitute the endpoint and **regional SES SMTP credentials** from your account; ordinary AWS access keys are not SMTP credentials. Configure verified sender identities and the account's sending permissions/production access. SES supports STARTTLS and TLS Wrapper connections; see [AWS SMTP connections](https://docs.aws.amazon.com/ses/latest/dg/smtp-connect.html) and [sending through SES SMTP](https://docs.aws.amazon.com/ses/latest/dg/send-email-smtp.html). Generic providers use the same fields.

This is an **outbound SMTP relay** option. An inbound gateway can forward SMTP to CoreMX, but SPF then evaluates that gateway's connection IP. CoreMX does not trust forwarded client-IP headers, PROXY protocol or third-party Authentication-Results. DKIM remains verifiable if the gateway preserves signed content. AWS SES inbound receipt-rule/API ingestion is not implemented.

### Local compatibility

Without a JSON config, the listener defaults to `127.0.0.1:2525` and outbound delivery defaults to direct MX. Legacy `COREMX_MX_BIND`, `COREMX_MX_HOSTNAME` and `COREMX_MX_WORKER_SOCKET` remain supported. Setting `COREMX_MX_RELAY=127.0.0.1:10025` selects a plaintext local relay. Public listeners require the JSON TLS configuration.

## Inbound authentication

The locked `mail-auth` library performs SPF mechanisms/macros and DKIM canonicalization/signature verification; CoreMX supplies the actual TCP peer IP, HELO, envelope sender and original message bytes. A null envelope sender uses HELO for SPF. SPF lookup limits and independent verification deadlines bound DNS work. CoreMX additionally checks SPF TXT record uniqueness at each parsed include/redirect step, enforcing [RFC 7208 section 4.5](https://www.rfc-editor.org/rfc/rfc7208.html#section-4.5).

DKIM supports RSA-SHA256 and Ed25519-SHA256 through the library; legacy RSA-SHA1 is not accepted as a pass. Body changes, missing/revoked keys, malformed or expired signatures and DNS failures cannot grant an allow-rule bypass. Signatures that limit body coverage do not grant automatic delivery. Multiple signatures are checked; an aligned valid complete-body signature can authenticate forwarded mail even when SPF fails. Results include `pass`, `fail`, `none`, `neutral`, `softfail`, `temperror` and `permerror` as applicable. Timeouts become `temperror` and leave unauthenticated mail held.

These checks authenticate domains, not a person's identity, and are not malware/spam scanning or DMARC enforcement. Native mail is held by default rather than automatically rejecting every SPF failure, preserving the user's approval workflow and legitimate forwarding.

## Outbox and limits

Results distinguish `accepted`, `deferred`, `rejected` and `uncertain` per recipient. Accepted recipients are removed from subsequent attempts. Permanently rejected recipients remain visible but do not prevent temporary failures from retrying, including after restart. A manual retry explicitly retries outstanding rejected recipients. A lost final response is uncertain; a crash after remote acceptance can cause duplicate delivery. Remote acceptance is not proof of final inbox placement.

The Node outbox retries with bounded scheduling, up to 20 attempts/five days. Exhausted/rejected submissions remain in the owner's outbox for intervention; automatic DSN/bounce generation is not implemented. In direct mode readiness checks local configuration/worker availability; relay mode additionally probes the upstream TLS/AUTH connection. Direct readiness does not prove DNS, port 25 reachability or internet deliverability.

Limits: eight inbound connections globally, two per source IP, 100 recipients/transaction, 32 MiB/message including the added Received trace, 128 KiB headers, 20 DKIM signatures, 1,000 commands/session, strict CRLF and SMTP line lengths. Oversized input closes the connection. TLS/idle I/O timeouts, 15-second authentication deadlines and bounded outbound attempts prevent indefinite work. These are basic resource controls, not volumetric denial-of-service protection. Messages are buffered within these concurrency limits.

## Build and protocol

```sh
./build.sh
./releases/coremx-mx-aarch64-unknown-linux-musl --capabilities
npm run test:mx
```

The default target is the host Linux musl architecture. Override `COREMX_BUILD_TARGETS`; install targets/linkers separately. `COREMX_CARGO_OFFLINE=1` uses cached locked dependencies. Ignored `releases/` artifacts have capability/target/SHA-256 manifests. Composition verifies and packages the selected host release; override `COREMX_MX_BINARY` if needed. Manifests detect mismatched artifacts; they are not digital signatures.

`remote-build.sh --dry-run` shows the Central-style remote build plan. Actual execution uploads only Rust sources/manifests and `build.sh` to the configured builder and retrieves verified artifacts. Defaults are `dcdev@192.168.48.2`, `/home/dcdev/remote-build/coremx-mx`, x86_64 Linux musl; override `COREMX_BUILD_USER`, `COREMX_BUILD_HOST`, `COREMX_BUILD_REMOTE_DIR` and `COREMX_BUILD_TARGETS`. SSH host-key checks stay enabled. No remote build result is claimed by the current local verification.

Worker **protocol v2** is newline-delimited JSON over a private Unix stream. Node sends `workerHello` with `mxVersion: 2`, then receives `workerReady`. Rebuild/redeploy executable and application together; v1 is rejected. Inbound `checkRecipient`, `messageStart` (including trusted authentication metadata), `messageChunk` and `messageEnd` use request/reply acknowledgements. `messageCancel` discards staging. Outbound `sendStart`, `sendChunk`, `sendEnd` return acknowledgements and a per-recipient `sendResult`; `verify`/`ping` return status. Canonical base64 chunks are at most 32 KiB; frames at most 64 KiB. There is one registered Node worker, four staged inbound messages and two outbound attempts. Storage remains in encrypted KV, with no Rust disk spool.

## Verification and remaining deployment work

Local tests use real executable/worker connections, a controlled DNS server, independently signed DKIM mail, a private test CA and TLS relay fixtures. They exercise TLS state reset, certificate failures, authentication, routing, SPF DNS outcomes, tampering, durable multi-recipient acceptance and restart-safe retries. `npm test` needs the debug binary built first; `npm run test:browser` exercises Mail review and authentication-result display.

Before public deployment, provision MX/A/AAAA/PTR, a stable SMTP hostname and certificates, firewall ingress/egress, SPF records and a deliverable sending identity. Native outbound DKIM signing is not yet implemented; an upstream signing relay such as SES can provide it. DMARC enforcement, ARC, MTA-STS/DANE, SMTPUTF8, public authenticated submission and automatic bounce/DSN generation remain outside this implementation. Run controlled external inbound/outbound and provider acceptance tests, restore tests and load tests. The feature is implemented and locally tested; production deliverability and Outlook compatibility are not certified by these fixtures.
