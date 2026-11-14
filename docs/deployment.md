# Deployment acceptance and maintenance

## Release status

This checkout is qualified for the documented synthetic staging scenarios. It is not approved here for production Outlook service. The [MAPI gaps](mapi.md) are implementation blockers; physical clients, migration, internet delivery and production capacity remain open. Native protocols remain disabled by default.

## Backup and inbound availability

Preserve the complete KV data directory, including binlogs, binary payload files and snapshots, with application/identity state, configuration and all retained encryption keys. With S3 enabled, include every referenced object/version in the same recoverable state set. Retaining binlogs alone is insufficient. Stop all writers for a cold backup, or use a datastore-supported consistent snapshot procedure; copying changing files independently is not the tested procedure.

The owned lab's `whole-service-checkpoint.sh` cold archive covers `/var/lib/coremxkv`, `/var/lib/coremx` and `/etc/coremx-lab`, including the KV binlogs and payloads. Same-guest restore has passed. Scheduled off-host backups, retention, a separate-host restore and coordinated S3 restore still need deployment acceptance.

An inbound relay/catcher must persist the full envelope and message before replying SMTP 250, queue through a CoreMX outage, and retry temporary failures. CoreMX's native listener returns a temporary failure when the application worker is unavailable; the configured outbound relay is a separate function. Before relying on this design, test an outage with multiple messages and attachments, restart the catcher while mail remains queued, recover CoreMX, and reconcile content and receipts for loss or duplicates. This relay outage/restart campaign has not yet passed.

## Optional local S3 blob storage

The default remains KV blob storage. Merge [the optional S3 overlay](../deploy/s3.example.json) into the existing configuration to select S3 for **new** MIME/attachment/upload blobs. Existing version-1 KV blobs remain readable. Mailbox records, outbox state, sync data, integrity manifests and recovery journals remain in durable encrypted KV. There is no automatic bulk migration and no silent write/read fallback when S3 fails.

The supplied systemd service reads startup JSON from `/etc/coremx/config.json` into `main.js fullruntime`. Add `blobStorage` inside its existing `coremx` object; retain the rest of that configuration. For an HTTP service on the same host/container, use [the loopback example](../deploy/s3.loopback.example.json): set `endpoint` to the actual `http://localhost:PORT` URL, add `allowHttpLoopback: true`, and omit `caFile`. Explicit IPv4 loopback addresses and `[::1]` are also supported. This configuration requires the shared Central transport extension `debe47ce`. The shared transport checks localhost DNS answers and rejects any non-loopback address; HTTP to a LAN/public hostname or IP remains rejected. `localhost` refers to CoreMX's own network namespace, so a service on another VM/container needs a reachable HTTPS endpoint or a local forwarding/proxy arrangement. Changing an endpoint after S3 data is written changes the bound storage identity and requires coordinated migration/configuration handling.

Create a dedicated bucket/prefix in the intended S3 service and grant GetObject, PutObject and DeleteObject only for that prefix (including `blobs/` and `health/`). Normal runtime operations do not list buckets, create buckets, change bucket policy or enumerate unrelated objects. The service must support path-style SigV4 requests and [conditional PUT](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) (`If-None-Match: *`). Remote endpoints require an HTTPS origin; provide `caFile` for a private CA. Certificate verification cannot be disabled. Endpoint/prefix/region and protected file paths are explicit; credentials are never stored in mailbox records. Use the matching Central transport revision recorded in the acceptance ledger, including the loopback HTTP extension when needed.

`credentialsFile` is a JSON object with `accessKeyId`, `secretAccessKey` and an optional `sessionToken`. `encryptionKeyFile` contains a Central AES-256-GCM key object (`key`: canonical padded base64 of 32 random bytes, `method`: `aes-256-gcm`), or an array of these with the active key first. Use a dedicated blob-encryption key. Keep credential/key files outside the repository and composition, readable only by the service identity/group. Do not overwrite an existing encryption key when preparing deployment. Retain old keys until no retained object/catalog entry needs them; startup rejects missing retained key IDs and mismatched storage locations.

The S3 body is compressed when beneficial and encrypted before upload. A new object is registered in the durable orphan catalog, uploaded, read back/decrypted/hashed and then referenced by an encrypted manifest. Mail is committed/acknowledged afterward. Offline maintenance deletes unreferenced catalogued S3 objects and retries failed deletes without forgetting their references. In a versioned bucket, DeleteObject normally creates a delete marker; reclaiming historical bytes requires retention/lifecycle handling for those versions. The live fixture qualifies an unversioned bucket. Readiness includes S3 PUT/read/decrypt/delete. The bounded health key is overwritten/deleted regularly: configure appropriate non-current-version/delete-marker retention for the **health prefix** if bucket versioning is enabled. Do not apply destructive expiry to live message objects.

Backups must preserve KV, all referenced S3 objects/versions, configuration and both KV/blob encryption keys together. S3 alone does not constitute a coordinated backup. A rollback must keep the S3 backend/keys available for existing S3 manifests, or restore a complete pre-S3 state set; disabling the option alone is rejected once S3 catalog entries exist. Full-message buffers, metadata RAM, mailbox scans, the 32 MiB MIME limit and the single-writer requirement remain.

Qualification uses a disposable pinned RustFS backend (`rustfs/rustfs@sha256:8cc9801755448b71a786705ce76692c77e14936cccd87cf2fc31842e58f4d1ff`) behind trusted loopback TLS, with fresh random credentials. Tests cover mixed KV/S3 reads, message/attachment send/read, compression, corruption/object substitution, uncertain uploads and manifest acknowledgement, outage/deadline/CA failures, key rotation, garbage collection and actual S3-process restart. The opt-in Proxmox campaign also exercises 100 durable records and a 700000-byte S3 blob through the real datastore/connector, SIGKILL, cold-copy restore and checked binlog I/O rejection. All fixtures use separate namespaces and leave the existing lab mail service/configuration unchanged.

```sh
node --test test/s3-storage.test.js
RUN_COREMX_S3_LIVE=1 node --test test/s3-storage.test.js
# Requires the owned Proxmox guest and pinned SSH configuration:
RUN_COREMX_S3_LIVE=1 RUN_COREMX_S3_PROXMOX=1 node --test test/s3-storage.test.js
# Repeat the real-backend campaign over explicit loopback HTTP:
COREMX_S3_TEST_HTTP=1 RUN_COREMX_S3_LIVE=1 RUN_COREMX_S3_PROXMOX=1 node --test test/s3-storage.test.js
```

The live fixture removes only its owned container, local temporary credentials and copied guest S3 credentials; private KV crash evidence is retained. It never connects to production storage. Qualification against the user's existing local S3 server still requires its HTTPS endpoint, allowed test bucket/prefix and credential-file location. No existing mailbox data has been migrated and no production storage configuration has changed. Performance/capacity and complete cross-backend operational restore remain separate acceptance gates.

## Proxmox acceptance campaign — 11 November 2026

The initial CoreMX integration was committed as `c3336ae`. Subsequent isolated Proxmox testing found and fixed a real persistence mismatch: ordinary encrypted `set` is ephemeral, so mail data now requires the explicit checked `setDurable` API in matching Central/CentralFW/datastore builds. See [the acceptance plan and evidence ledger](live-acceptance.md) for the selected upstream patches, exact limits and remaining release gates.

The campaign passes 124 CoreMX tests locally/on Proxmox, 122 selected Central JavaScript regressions on Proxmox, 121 CentralFW Rust tests, two focused datastore durability tests and 29 Secrets UI-method regressions. Real datastore crash recovery, checkpoint/cold-copy restore and I/O-error rejection pass with synthetic records/blobs. Verified HTTPS readiness and actual guarded-browser password/PIN/MFA plus passkey enrollment/recovery acknowledgement/PRF unlock/logout/passkey-only mail authorization pass with an emulated authenticator. Startup module packaging, static asset concurrency and controller-casing integration defects were corrected.

Actual deployed send/retry and inbound review/approval now pass, including SMTP capture receipts, body/attachment comparison and contacts/calendar readback. Cold backup/restore covers identity, keys/configuration and mail state on the same owned VM; passkey login and existing data readback pass after restore and reboot. A bounded two-session smoke load accepted/reconciled 40 messages with 20 successful strict-TLS health checks. These results do not establish separate-host disaster recovery, production capacity, soak duration or physical-client interoperability.

Strict-TLS protocol simulators also pass EAS discovery/policy acknowledgement/FolderSync/message fetch/revocation and MAPI Connect/Logon/Inbox property read/Disconnect/revocation through the deployed proxy/gateway. These are bounded protocol checks, not real-client acceptance.

The 12 November private-domain campaign adds actual DNS MX/SRV/A/PTR/TXT, direct STARTTLS delivery/fallback, negative MX/certificate routes, SPF/DKIM verification, tamper rejection and DNS-hostname Autodiscover. It needs no production domain; see [the lab setup and limits](live-acceptance.md#private-domain-simulation--12-november-2026). All endpoints remain confined to the owned VM.

Shared integration fixes are committed locally in Central `9acca48b46f9031c0b8604f59b4fe91032567172` and runtime `28611dfad672d909c6ac49f64ea7eb4373603fd6`; unrelated repository changes were preserved. The tested runtime executable was built from the isolated committed-base snapshot plus this exact source patch, rather than the adjacent dirty runtime release tree. Upstream publication/release packaging remains to be coordinated. Nothing has been pushed or publicly deployed.

## Initial integration record — 11 November 2026 (superseded by campaign above)

At this earlier checkpoint, CoreMX `81b56f1` plus then-uncommitted changes was composed against GitHub-verified Central main `c464ee6c5b5e5c92419140e244958fc7de531771` plus the codec fix. It was subsequently committed as `c3336ae`; the later durable-write and deployed findings above supersede its acceptance limits. The generated `composite_server/composition.json` records build-time dirty flags and executable checksum.

- **121 CoreMX tests passed**, with no skips, against the composed ARM64 CentralFW executable. This includes a new real native-KV connector test for encrypted journal recovery, binary blobs, deduplication and checkpoint recovery.
- **121 selected Central JavaScript regressions passed**, with no skips: encryption envelopes, keychain recovery, atomic operations, native connector, buffering, retry queues and node readiness.
- **119 CentralFW Rust tests passed** (23 library and 96 binary tests), including a regression for encrypted JSON field order. The ARM64 Linux musl release was rebuilt and its checksum manifest updated. Other Central platform binaries were not rebuilt.
- The locked CoreMX native SMTP worker builds successfully. Webmail browser acceptance and production static portal generation pass. Inherited large client chunks remain a build warning.
- CoreMX now owns and locks its MIME/calendar/XML/sanitization dependencies instead of relying on undeclared packages in Central. The current guarded browser client is inherited, with an explicit `COREMX_WEBSOCKET_ENDPOINT` provisioned into its defaults. Generated guard assets from the Central checkout are excluded and regenerated for CoreMX.

The real connector test exposed a restart failure: native JSON serialization sorted object fields while the application hashes the original serialized journal/checkpoint/catalog records. CentralFW now enables `serde_json` field-order preservation, keeping the existing CoreMX storage format and integrity checks intact. Deploy the fixed source and matching binary together; the previous binary must not be reused for this integration.

Verification used `wss://mail.example.test/ws` as a build-only test hostname. Recompose with the intended public hostname before deployment. Browser acceptance exercises the real Vue page and encrypted MailStore APIs; it does not validate the complete deployed guarded login/worker/proxy path. No production service was started and no internet mail was sent.

### Path to replacing an Exchange server

The implemented webmail, encrypted mail storage, SMTP transports, contacts/calendar, administration and experimental ActiveSync provide a staging foundation. A whole-server replacement still has these release gates:

| Gate | Remaining work / evidence |
| --- | --- |
| Outlook desktop | MAPI FastTransfer/incremental sync, notifications, richer property/folder/directory operations, calendar/contact/task mappings and real Outlook profile/offline/reconnect acceptance. See [MAPI](mapi.md). |
| Mobile clients | Physical-device acceptance for the intended Apple, Android and Outlook clients: setup, policy, push, invitations, attachments, offline edits and account wipe. ActiveSync remains disabled by default. |
| Required Exchange features | Define the estate's requirements for shared/delegated mailboxes, public folders, EWS integrations, out-of-office and compliance/retention. These are not currently implemented equivalents. |
| Public mail delivery | Live inbound/outbound/provider acceptance; outbound DKIM signing via a relay or implementation; DMARC policy and automatic DSN/bounce handling; operational spam/malware controls. |
| Migration and cutover | Build and rehearse import of the actual mailboxes, calendars, contacts, addresses and permissions; compare counts/content; plan coexistence, DNS changes and rollback. No Exchange migration acceptance is claimed. |
| Production operation | Extend the verified lab HTTPS/passkey path and same-guest restore to separate-host disaster recovery, disk exhaustion and delivery interruption; measure representative capacity/soak and establish monitoring/availability. CoreMX still supports only one application writer per namespace. |

An isolated pilot using webmail and controlled mail flow is the next practical milestone. Seamless Outlook desktop service and a complete Exchange cutover require substantial further implementation and acceptance; the local test counts do not establish either.

## Local verification — 18 September 2026

- CoreMX: 87 automated tests passed, including CentralFW/LMTP integration, transaction failure recovery, quota/address races, device revocation, outbox recovery and MAPI wire tests.
- Central underlay: 95 selected encryption, quorum, buffering, retry, readiness and keychain tests passed.
- Browser: actual webmail Vue page with encrypted MailStore APIs passed the reading, compose/send, queue cancellation/draft restoration, contacts, calendar, responsive layout and appearance checks.
- Composition and `nuxt generate` passed. The build reports large client chunks inherited from the portal; this remains a performance consideration.
- `npm audit --omit=dev` reported zero known vulnerabilities for both composed dependency trees. This is an advisory lookup, not a security certification.

These checks used the local Central checkout and synthetic mail. They did not exercise real Outlook, production credentials, internet delivery, a restored deployment or production load. Source changes are uncommitted; composition provenance records dirty checkouts.

## MAPI follow-up — 19 September 2026

The CoreMX suite now contains 94 passing tests, including 16 MAPI tests. Added attachment tables, creation/deletion, metadata, binary upload/download, writable body/attachment streams, save sequencing, memory bounds and draft conflict handling. A stale MAPI handle can no longer recreate a draft deleted through another client. The complete CoreMX suite and JavaScript syntax checks pass. This follow-up changes server protocol code; the earlier portal and underlay results above were not rerun for these changes.

The MAPI endpoint remains experimental and disabled by default. Its [capability matrix](mapi.md) records the 2 MiB aggregate session-state limit and remaining client-compatibility work.

### Native MX and inbound review follow-up — 19 September 2026

- CoreMX now passes **106 automated tests**, including native SMTP/Unix-worker integration, approval and sender-rule behaviour, quota/restart/isolation checks, failed storage acknowledgement, malformed input, uncertain outbound delivery and artifact provenance.
- Browser verification passed the new Mail review preview/approval and sender-rule controls alongside the existing webmail/calendar/contact checks. Unknown inbound senders are now held by default on both LMTP and the native adapter; see [inbound review](inbound-review.md).
- The local ARM64 Linux musl `coremx-mx` release built successfully, with a verified capability/checksum manifest. Rust formatting and Clippy passed without warnings. Composition and static portal generation passed.
- `remote-build.sh` is prepared for Central's configured builder in a dedicated directory. Its real SSH execution was blocked by automatic approval review pending explicit authorization to upload the Rust source/build inputs to `dcdev@192.168.48.2`. No remote build result is claimed.
- At that milestone native MX was loopback-only. The 21 September follow-up below supersedes those transport limits.

## Public SMTP follow-up — 21 September 2026

- **119 automated tests passed.** Public/native transport fixtures cover STARTTLS state reset, trusted/untrusted/wrong-host certificates, AUTH PLAIN/LOGIN, implicit TLS, direct MX preference/fallback, null MX/NXDOMAIN, private-address blocking, SPF mechanisms/errors and RSA/Ed25519 DKIM verification. Invalid, expired, missing-key and partially signed mail cannot bypass review.
- Multi-recipient intake commits atomically, deduplicates aliases/retries and rolls back every mailbox on quota failure. Mixed accepted/rejected/deferred outbound results persist across restart and temporary recipients continue retrying independently.
- Native mode disables legacy LMTP/address lookup listeners. Mail review remains the default, with stored authentication results displayed before approval and retained afterward. Browser verification passed against the real Vue page and encrypted MailStore APIs.
- Rust formatting and Clippy passed with warnings denied. The ARM64 Linux musl executable and capability/checksum manifest built successfully. Composition and production portal generation passed; inherited large-chunk warnings remain.
- [Direct MX](../deploy/mx.direct.example.json), [AWS SES/generic relay](../deploy/mx.relay.example.json) and public-port systemd examples are provided. Configuration, certificates and SMTP credentials remain deployment inputs.
- These are local controlled fixtures, not real internet mail, live AWS SES or load/restore acceptance. Native outbound DKIM signing, DMARC enforcement, automatic DSNs/bounces and the existing Outlook/MAPI acceptance gaps remain. See [native transport](native-mx.md) for exact limits.

## Before enabling users

### Deployment checks

1. Compose from the intended Central revision; record the generated provenance and CentralFW checksum. Use Node 24, install locked dependencies and generate the static portal as described in the README. Keep configuration and keys outside generated directories.
2. Run `npm test`, `npm run test:browser`, and Central's encryption/keychain/storage regressions. The browser fixture uses real CoreMX APIs but does not test deployed passkeys or an internet SMTP service.
3. Provision one CoreMX application writer. Never point application instances on different hosts/runtime directories at the same KV namespace. The local process lock provides no distributed fencing.
4. Verify passkey enrollment/login/recovery, mailbox assignment, owner transfer, credential revocation, HTML rendering and downloads through the real HTTPS/CentralFW path.
5. Choose native direct/relay mode and configure its TLS/service/credentials, or use the optional Postfix/Rspamd path with protected sockets and encrypted spool storage. Provision domain DNS and certificates. Check inbound mail, outbound mail, unknown-recipient rejection, relay rejection, Bcc privacy, DKIM results and a deliberate temporary/permanent delivery failure using controlled test accounts.
6. Verify `/healthz` changes to 503 when KV or local SMTP is unavailable and recovers after dependencies return. In direct mode the probe checks the local worker/configuration, not an external destination. Monitor queue age, failed submissions, optional Postfix queues, KV latency/capacity, resident memory and restart duration.
7. Stop the writer and take a consistent encrypted KV/configuration/key backup. Restore it into an isolated namespace and verify message bodies, attachments, quota totals, pending submissions and login. Record recovery time and the backup age.
8. Exercise restart during inbound delivery, submission and storage failure. SMTP acceptance can precede the durable Sent commit; a crash in that interval can cause duplicate submission. Confirm that operational handling accepts this limitation.
9. Load-test the intended mailbox/message count and concurrent users. Metadata remains in memory, searches scan a mailbox, and MIME operations buffer full messages. Passing small fixtures supplies no capacity estimate.
10. Complete the exact client/OS/build acceptance matrix before enabling a native protocol. For Outlook/MAPI, first implement the missing capabilities in `mapi.md` and run Microsoft's interoperability tests plus real Outlook scenarios.

## Optional offline maintenance

`coremx.maintenanceOnStartup: true` runs maintenance before exposing request handlers. It defaults to `false`. Start with a verified backup and a staging restore:

- Expired upload references are removed. Sync, hierarchy, cached responses, search snapshots and PIM retry records older than 30 days are removed. Completed/cancelled outbox metadata older than 30 days is removed. Failed submissions remain available for intervention.
- Blobs created by this version are catalogued before chunk writes. Unreferenced catalogued blobs older than one day are deleted, including incomplete uploads. Nested references such as attachment upload chunks are preserved.
- Current records, their original revisions, recent operation deduplication and the blob catalog are written into hashed encrypted checkpoint pages. A checkpoint pointer is published before covered journals/catalog entries are deleted. Interrupted page creation and obsolete checkpoint pages are cleaned up on recovery.
- Retry IDs older than 30 days are dropped at checkpoint. A native client returning with expired sync state must resynchronize. Very old submission retries are outside the deduplication retention window.

Maintenance intentionally runs offline: online collection could race a message between blob creation and its reference commit. Maintenance increases startup time. Messages, calendar history and audit records are not automatically deleted.

Blobs abandoned **before** the catalog was introduced cannot be enumerated through the HMAC-keyed KV interface and are not reclaimed. Maintenance does not make total storage or memory use bounded independently of retained messages/history.

Once journal history has been pruned, an older build that cannot load checkpoints cannot open this namespace. Rollback requires a compatible build or restoration of the complete pre-maintenance backup; restoring one checkpoint/journal key is insufficient.
