# Deployment acceptance and maintenance

## Release status

This checkout is suitable for further isolated staging validation. It is not approved here for production Outlook service. The [MAPI gaps](mapi.md) are implementation blockers, and deployed mail delivery, client compatibility, restore and capacity tests still need evidence. Native protocols remain disabled by default.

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
