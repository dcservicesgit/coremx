# CoreMX

A Central-based mail application with CentralFW as its only web ingress. This repository contains a sparse portal/server overlay and its composition script. Shared encryption, runtime and gateway improvements live in the adjacent Central repository.

**Status:** Central-based encrypted mail storage, a webmail portal and an experimental ActiveSync 14.1/16.0/16.1 implementation. There is also an experimental MAPI/HTTP implementation with mailbox reads and basic draft submission. Both native protocols remain disabled by default pending client acceptance; see the [implementation and compatibility matrix](docs/conformance.md).

By default all mail data is stored in Central’s `encryptedkv` using explicit durable writes (ordinary encrypted `set()` is cache storage). Optional [local S3 blob storage](docs/deployment.md#optional-local-s3-blob-storage) stores new MIME messages/attachments/uploads as encrypted objects while preserving KV metadata/journals and reads of existing KV blobs. The ActiveSync service includes smart replies/forwards, invitation workflows, recurrence and timezone validation, mailbox/GAL search, recipient resolution, provisioning enforcement, account-only wipe, draft attachments and additional Sync variants.

Open `/mail` for the responsive webmail, calendar and contacts workspace; `/coremx` manages domains, mailbox assignments, aliases, device passwords and policies. See [the portal guide](docs/webmail.md).

The opt-in [Flutter mobile app](mobile/README.md) reuses the web portal and adds native push notifications. Shared mobile contracts live in `nativemobile/` in the adjacent Central checkout. Device qualification and push and signing configuration are still required.

Inbound mail from unknown senders now enters **Mail review** by default. Mailbox owners explicitly approve messages or manage sender allow/block rules; see [inbound approval](docs/inbound-review.md).

The optional Rust [native MX interface](docs/native-mx.md) follows CentralFW's worker pattern, with its own `build.sh` and `remote-build.sh`. It supports public SMTP with STARTTLS, inbound SPF/DKIM verification, direct DNS/MX delivery and authenticated upstream SMTP relays such as AWS SES. The native path does not require Postfix. It remains opt-in pending deployed interoperability and load acceptance.

## Build

Use Node.js 24 and the updated Central checkout, including `applicationProfile`, HTTP worker support, the explicit encrypted `setDurable` API, byte encryption helpers, and the corresponding CentralFW binary. Central's `build.sh` accepts `CENTRAL_BUILD_TARGETS` and emits a capability manifest with the binary checksum. Rebuild the required target before composing. The default binary is Linux musl for the build host; set `CENTRALFW_BINARY` to select another packaged target.

The qualified lab uses shared source fixes committed as Central `9acca48b` and datastore runtime `28611dfa`. Both are required for checked mail durability; see the [acceptance plan and evidence](docs/live-acceptance.md) before choosing release artifacts.

```sh
export COREMX_WEBSOCKET_ENDPOINT=wss://mail.yourdomain.com/ws
./build_compositeserver.sh --no-install
npm ci --prefix composite_server
npm ci --prefix composite_portal
npm run generate --prefix composite_portal
```

Without `--no-install`, the composer also installs portal dependencies. `CENTRAL_DIR` defaults to `../central`. `COREMX_WEBSOCKET_ENDPOINT` is required with current Central: set it to your public mail hostname and `/ws`. The composer provisions the same endpoint into Central’s guarded browser client and build defaults. Older Central checkouts retain the same-origin `/ws` fallback. Generated directories are disposable and excluded from Git. The build records source revisions, dirty flags and the CentralFW binary checksum in `composite_server/composition.json`.

## Configure

Merge [deploy/coremx.example.json](deploy/coremx.example.json) into a **separately provisioned Central installation configuration**, including its own encryption keys, KV endpoints and identity bootstrap settings. The example is an overlay, not a complete Central configuration. Keep real configuration outside build outputs.

Use [deploy/coremx.service](deploy/coremx.service) as the service template. Provision `/etc/coremx/config.json` readable only by the service identity. For the optional Postfix path, keep Postfix/Rspamd spools on encrypted storage. CoreMX mail persistence uses the configured `encryptedkv` service. Add the Postfix service user to the `coremx` group for LMTP and address lookup sockets. Do not expose those sockets or the CentralFW worker interfaces externally.

Choose the [native MX configuration](docs/native-mx.md), or merge the supplied Postfix main/master fragments for the legacy path. Configure Rspamd, domain DKIM keys, SMTP hostname certificates, MX/A/AAAA/PTR and SPF/DKIM/DMARC DNS records. The existing upstream gateway terminates web TLS and forwards all web traffic to CentralFW. Certificate sync/issuance is not implemented here.

CoreMX declares its own MIME, calendar, HTML sanitization and XML dependencies. Composition merges these into Central’s server manifest and resolves the composed lockfile. CoreMX imports Central's encryption helpers directly.

Bootstrap users and passkeys using Central's existing workflow. Sign in with a passkey, open `/coremx`, add mail domains and mailboxes, and issue separately revocable device passwords. No production services are installed or started by the composition script.

## Test

```sh
npm ci
npm test
```

First build the native MX test executable with `CARGO_TARGET_DIR=.cache/cargo-mx cargo build --locked --manifest-path coremx-mx/Cargo.toml`, or run the focused `npm run test:mx` suite. Building requires Rust and cached/downloadable locked dependencies.

Gateway integration tests require local TCP/Unix sockets and a freshly built CentralFW executable. Set `CENTRALFW_TEST_BINARY` if it is not at `.cache/cargo/debug/centralfw`. Source tests load shared modules from `CENTRAL_DIR` or `../central`. Tests use local temporary fixtures and do not send internet mail. Run Central's own encryption, keychain, worker and supervisor regressions alongside CoreMX tests.

See the [MAPI capability matrix](docs/mapi.md) and [deployment acceptance checklist](docs/deployment.md).

See [architecture and recovery](docs/architecture.md) for trust boundaries, encryption, journal recovery and current operational limits.
