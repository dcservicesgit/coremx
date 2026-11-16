# CoreMX release and live acceptance plan

The integration milestone is committed as `c3336ae`. It passed 121 CoreMX tests, 121 selected Central JavaScript regressions, 119 CentralFW Rust tests, the source-level webmail browser fixture and static portal generation. Those results qualify local integration, not a deployed service or Outlook interoperability.

The qualified lab follow-up is committed as `7edee7b`. Shared fixes are now committed locally in Central `9acca48b46f9031c0b8604f59b4fe91032567172` and runtime `28611dfad672d909c6ac49f64ea7eb4373603fd6`. Their source matches the isolated tested snapshots; unrelated Central/runtime work remains untouched. CoreMX alone cannot provide the new backend operation. Coordinate publication and matching release artifacts before deployment; no repository has been pushed.

## Campaign order and acceptance gates

| Stage | Work | Evidence required to pass |
| --- | --- | --- |
| 1. Freeze release inputs | Pin CoreMX, Central, shared patch, Node and native artifacts; prepare x86_64 release for Proxmox. | Manifests/checksums, clean rebuild, matching source and executable, relevant regression logs. |
| 2. Provision isolated lab | Dedicated owned VM, independent KV namespace/keys, service users, HTTPS lab CA, DNS and SMTP fixtures. | Guest identity/resources, verified image, listener/firewall audit, unchanged existing guests. |
| 3. Deployed workflows | Real HTTPS/CentralFW/guarded browser, passkey enrollment/login, domains/mailboxes/aliases/device credentials, webmail, attachments, contacts/calendar/invitations and queues. | Actual browser/API/SMTP receipts, cross-user isolation/revocation checks and traceable message IDs. |
| 4. Failure and recovery | Interrupt writes and delivery; kill workers; reboot guest; exhaust quotas; restore complete data/config/keys into a separate instance; run bounded load/soak. | Acknowledged-message reconciliation, documented ambiguous outcomes, recovered checksums/counts, duplicate handling, measured recovery and resource use. |
| 5. Client acceptance | Physical mobile clients and real Outlook versions/configurations required by the estate. Implement missing MAPI features and rerun scenarios. | Setup, mail/PIM/attachment behavior, notifications, offline edits/reconnect, policy and revocation evidence. Simulated protocol traffic cannot accept a real client. |
| 6. Migration rehearsal | Import representative source mailboxes, calendars, contacts and addresses; verify shared/delegated requirements; exercise coexistence and rollback. | Per-mailbox counts/content comparisons, permission tests, timed rehearsal and verified rollback. |
| 7. Pilot and cutover | Configure the actual public domain/TLS/DNS/signing relay, test external providers, migrate agreed pilot users and observe before wider migration. | Required gates green, operator review of concrete deployment/rollback artifacts, live provider receipts and monitoring. |

Unknown estate inputs: required desktop/mobile clients, public mail domain/hostname, Exchange topology, mailbox/storage scale, shared mailboxes/delegation, public folders and EWS dependencies. Webmail-first pilot scope is provisional until confirmed. No date or whole-Exchange parity claim is justified yet.

Production domain details are not needed for isolated simulation. The private-domain campaign below exercises real DNS records and SMTP/TLS routing using synthetic names; public provider acceptance and exact client/estate requirements remain separate gates.

## Lab ownership

The dedicated node is `root@192.168.11.101`, pinned SSH host identity, hostname `testserver`. CoreMX owns only VM **991101**, `coremx-lab-20261111`, tag `coremx-lab`, and `/root/central-lab/coremx-20261111`. Provisioning refuses an occupied VMID, validates existing ownership, checks capacity and records VM 100's configuration checksum before/after. The guest has four vCPUs, 6 GiB memory, a 40 GiB thin disk and no automatic host-boot start.

The guest blocks non-loopback SMTP egress on ports 25/465/587. Only the Proxmox host may enter guest SSH/HTTPS; use a tunnel for browser access. SMTP peers and recipient domains remain synthetic. Keys/configuration/private test credentials and raw campaign data belong in ignored `.cache/` or restricted guest state, never Git. Fault injection applies only to CoreMX-owned resources. Preserve the existing Windows guest and other Central lab controllers.

Run the pinned provisioning controller from this checkout:

```sh
python3 scripts/lab/proxmox.py inventory
python3 scripts/lab/proxmox.py create
python3 scripts/lab/proxmox.py status
# Resume only the exact disk-imported partial layout, if create stopped there:
python3 scripts/lab/proxmox.py finish
```

`create` downloads official Debian cloud media over HTTPS and checks its SHA-512 against Debian's published checksum file before import. It records exact media provenance; a checksum is not a claim of independent signature verification. It retains a partially provisioned owned VM for diagnosis rather than deleting resources automatically. No teardown or rollback of foreign guests is supported.

## Evidence ledger

| Gate | State | Evidence / next step |
| --- | --- | --- |
| Local Central integration | Passed | `c3336ae`; detailed counts and limitations in deployment.md. |
| Shared fix release provenance | Committed locally / pinned lab artifacts | Central `9acca48b`, runtime `28611dfa`; selected patches, source hashes, equivalent integration revisions and x86_64 binary hashes in the campaign manifest. Publication/release packaging remains open. |
| Proxmox provisioning | Passed | VM 991101 booted; cloud-init reports no errors; SSH identity pinned through the guest agent; firewall verified; Windows VM configuration unchanged. |
| Deployed browser/mail | Partial, core synthetic path passed | HTTPS, emulated passkey, SMTP receipts, PIM, EAS policy/fetch/revocation and MAPI session/property checks pass. Private DNS/MX/SRV, direct STARTTLS/fallback, SPF/DKIM and tamper checks also pass. Cross-user/invitation and broader client scenarios remain open. |
| Failure/restore/load | Partial, cold restore/reboot and smoke load passed | Real datastore crash/I/O-error rejection; full identity/configuration/key/mail cold restore on the same guest; reboot/login/data readback; 40-message bounded load with reconciliation. Separate-host restore, delivery interruption, disk exhaustion, representative capacity and sustained soak remain open. |
| Outlook/mobile | Blocked by implementation and acceptance gaps | See mapi.md/conformance.md; physical mobile devices require operator participation. |
| Migration/public pilot | Awaiting estate inputs and prior gates | No production DNS/service change performed. |
| Optional S3 blobs | Isolated implementation qualification passed | 133 CoreMX tests; 10 real RustFS/Proxmox checks; 7 shared S3/envelope regressions. Existing local S3 endpoint/bucket/credential-file details are still needed before testing that service. |

Record failures as failures, retain their original logs, and attach later successful reruns separately. Each passed row needs exact source/binary provenance and the relevant cleanup/retained-state audit.

## Proxmox campaign findings — 11 November 2026

The test VM uses DHCP address `192.168.11.198` (reconfirm through the guest agent after address changes). SSH is forwarded through the pinned Proxmox node; its public key was obtained through that node's trusted guest-agent channel. Debian cloud-init completed without errors. Node `v24.22.1` was downloaded from the official distribution endpoint and checksum-verified. Separate `coremx` and `coremxkv` service identities are prepared. Public SMTP egress remains blocked and no public DNS or production service was changed.

The original `c3336ae` source passed all 121 integration tests on x86_64 inside the VM. However, the actual datastore campaign then demonstrated that ordinary encrypted `set()` is memory-only: 100 acknowledged synthetic records were absent after a datastore SIGKILL. The original failure and inspection logs are retained in ignored `.cache/live-acceptance/`; this disproves any inference of real-datastore durability from the earlier mocked-backend tests.

The follow-up adds explicit encrypted `setDurable` through Central's direct/native/cluster clients and a matching checked backend operation. CoreMX's journals, heads, projections, blob/catalog records, checkpoints and readiness probes use that operation. The new path checks file writes and syncs before acknowledgement and stops its writer on an uncertain disk error. Existing cache `set()` semantics are preserved. The CoreMX change requires matching Central, CentralFW **and** datastore changes; it cannot ship as an overlay-only update.

Current follow-up checks pass: 124 CoreMX tests locally and on Proxmox, 122 selected Central regressions on Proxmox, 121 x86_64 CentralFW Rust tests, two focused datastore durability tests, the real datastore crash/restore/I/O-error campaign, source-level webmail browser acceptance and static portal generation. Deployed passkey mail authorization now passes with an authenticator emulator; physical-client acceptance and public delivery remain open.

`release/central-integration.patch`, `release/runtime-durable.patch`, `release/inputs.json` and component logs under the ignored campaign directory pin the selected source inputs without incorporating unrelated in-progress changes from adjacent repositories. Runtime snapshots are based on committed `34f867df68f09adcd28590074366b344c7566d7a` plus the explicit durable-operation patch. Original provisioning failures (ISO storage path, then boot order) were repaired only on the owned guest; their evidence is retained separately.

The owned application, datastore, SMTP interface and nginx services are installed and running. TLS verification against the lab CA and `/healthz` report readiness through the actual gateway; application/datastore processes run as their separate unprivileged identities. The actual guarded browser now loads without failed assets and completes password login, PIN setup, authenticator enrollment/MFA and entry to `/mail`. The subsequent actual passkey run also passes with an emulated authenticator; physical device/browser acceptance is still required.

Deployment exposed additional integration failures beyond the original local tests: required `darksys`/`executer` modules were excluded from composition; parallel portal assets were incorrectly limited by the four-operation mail budget; profile controller matching rejected the shared portal's `Auth` casing; and authenticator setup called an example business controller. Permanent source fixes and targeted regressions are included. The CoreMX security page now mounts the shared passkey manager, and the shared logout page revokes its API session/reset Pinia. The deployed passkey/logout run now passes with an emulated CTAP2 authenticator. The test confirms that password/MFA sessions cannot access CoreMX while passkey sessions can.

The real datastore campaign acknowledges 100 synthetic records plus a 700000-byte blob, kills the datastore process, verifies exact recovered records/blob and retry deduplication, checkpoints and restores a cold copy, and verifies that a deliberately blocked binlog directory rejects a commit and subsequent writes. It retains private fixture keys/data and a provenance report in the guest; no fixture processes remain. This does not prove a full service restore, power-loss behavior on physical storage, disk-full handling, capacity or client interoperability.

### Passkey/recovery qualification checkpoint

The shared manager initially hid the recovery key as soon as the saved keychain appeared on the server, before acknowledgement. Its state now preserves the recovery screen until the user acknowledges saving the key. Twenty-nine focused Secrets tests pass, including a regression exercising the actual manager method. A fresh synthetic service bootstrap then passes registration, recovery acknowledgement, PRF-backed unlock, logout and passkey sign-in through the real TLS/gateway/browser path. The final mail API rejects the password/MFA session (403) and accepts the WebAuthn session (100).

The earlier synthetic service is preserved at `/var/lib/coremx-lab-checkpoints/20261111T223550` in the guest, including its original datastore, application state and restricted configuration. Browser credential material is retained separately in restricted ignored campaign state. Current configuration/keys were preserved for the fresh bootstrap. No production namespace or foreign guest was reset. The guarded `archive-service-fixture.sh` is a lab-only checkpoint operation, not a production migration tool.

At that checkpoint, the results qualified the synthetic path with an emulated authenticator. The later transport/restore campaign below extends that evidence; physical passkey-device compatibility, internet delivery, mailbox migration, production capacity and Outlook interoperability remain unqualified.

### Deployed transport, PIM and recovery checkpoint

The subsequent guarded-browser campaign creates a synthetic domain/mailbox, uploads an attachment and submits the same message ID twice. The native MX worker relays only to the owned loopback SMTP capture peer. Exactly one captured MIME message matches the envelope, subject, body and attachment; Sent readback and attachment download match. A separate MIME message enters the native inbound SMTP listener, appears in Mail review, is approved through the authenticated API, and appears once in Inbox with matching body/attachment. Contacts and a calendar event are saved and read back through HTTPS. This extends the earlier UI/fixture evidence; no internet delivery is involved.

`scripts/lab/smtp-capture.py` binds only loopback port 2526, fsyncs synthetic message/receipt files and their directory, and runs under its own bounded service. `install-capture.sh` validates ownership and redirects only this guest's native outbound relay. Public SMTP egress remains blocked. The deployed harness is invoked with:

```sh
node scripts/lab/browser-deployed.cjs --login --passkey --mailflow
node scripts/lab/browser-deployed.cjs --login --passkey --verify-mailflow --load
node scripts/lab/browser-deployed.cjs --login --passkey --verify-mailflow --protocol
```

These commands require the owned guest, pinned SSH/SOCKS connection, trusted leaf SPKI and private synthetic browser credential files prepared by the campaign. They are not general production scripts. Device credentials used by the protocol runner travel only through authenticated SSH stdin and are revoked in cleanup; they are never written to the public reports.

Two complete cold backup/restore cycles preserve `/etc/coremx-lab`, `/var/lib/coremxkv` and `/var/lib/coremx`, including the encryption keys and identity state. Services are stopped before archiving; archive and executable checksums are checked before restore. Restores use fresh original paths and retain replaced directories, with root-only backups at `/var/lib/coremx-lab-checkpoints/whole-service` and `/var/lib/coremx-lab-checkpoints/whole-service-strict`. The second includes the corrected strict-TLS CA and accepted load state. The pinned executable/source inputs remain separate from private state. This is same-guest cold restore, not separate-host disaster recovery.

Guest boot services are enabled while Proxmox VM host-start remains disabled. Reboot testing exposed cloud-init regenerating `/etc/hosts`: the original seed's `manage_etc_hosts: true` overrides a later cloud.cfg.d setting. The permanent fixture correction updates `/etc/cloud/templates/hosts.debian.tmpl`; the final reboot verifies the hostname resolves without a repair command. Strict Python TLS validation also exposed the generated CA's missing signing key-usage extension. The CA was reissued with the same private key and explicit CA/signing extensions; the leaf certificate was preserved and strict verification passes. Initial failures remain in the ignored campaign logs alongside successful reruns.

The final recovery readback verifies passkey login, the original Inbox/Sent messages, both attachments, contact, calendar event and all 40 acknowledged smoke-load messages after cold restore and reboot. The load uses at most two SMTP sessions from the same peer and concurrent strict-TLS readiness checks: 40 accepted/reconciled messages, 20 successful health checks, zero errors, 4.184 seconds total, SMTP p95 0.242 seconds and health p95 0.006 seconds on this fixture. A prior four-session attempt exceeded the worker's two-session per-peer limit and was refused; a later attempt exposed the CA issue. These results establish a bounded smoke test, not capacity, sustained soak or arbitrary overload handling.

The deployed EAS simulator additionally verifies authenticated Autodiscover, temporary/final policy acknowledgement, FolderSync, ItemOperations fetching the existing message body and actual HTTP 401 after credential revocation, through strict certificate-verified nginx/CentralFW/native handlers. Physical device policy enforcement, push, offline/reconnect and wipe remain separate acceptance gates.

The same strict-TLS runner exercises the existing bounded MAPI implementation through actual HTTPS: Connect returns the expected mailbox identity, Logon succeeds, opening Inbox and reading its display-name property returns `Inbox`, Disconnect succeeds, and revoking the independently issued MAPI credential causes HTTP 401. Cookies and request sequencing cross the real proxy/gateway path. This proves only these implemented wire operations; it does not close the cached synchronization, notifications, property/directory/PIM gaps in [mapi.md](mapi.md), or establish Outlook account compatibility.

The lab and restricted evidence are intentionally retained. Existing Windows VM 100's configuration checksum remains `33001d956dc29106883a3097aa4dc21eebc3b633f4ad3e572a352ac810c5cff5`. No production mail namespace, public DNS, external SMTP destination or foreign VM was modified.

### Private-domain simulation — 12 November 2026

The owned VM now runs private DNS and independent SMTP endpoints. These are real DNS/SMTP/TLS services confined to loopback, not hosts-file substitutions or mocked mail results. They simulate mail-domain deployment without registering a public domain or changing the surrounding network's DNS.

| Name / role | Private records and endpoint |
| --- | --- |
| `alpha.coremx.test` / CoreMX mailbox domain | MX → `mx.alpha.coremx.test`, A → `127.0.0.1`; port 25 forwards to the existing native listener on 2525. A real `admin@alpha.coremx.test` mailbox belongs to the synthetic passkey user. |
| `beta.coremx.test` / independent SMTP peer | MX priority 10 → `offline.beta.coremx.test` (`127.0.0.4`, logs an attempt and returns 421); priority 20 → `mx.beta.coremx.test` (`127.0.0.3`, port 25, certificate-verified STARTTLS and durable receipts). |
| Discovery | `_autodiscover._tcp.alpha.coremx.test` SRV → `mail.coremx.test:443`; `autodiscover.alpha.coremx.test` has its own DNS address and is included in the lab web certificate. Authenticated HTTPS discovery returns EAS or mailbox-specific MAPI endpoints using separate protocol credentials. |
| Authentication records | SPF, a private synthetic DKIM selector/key and DMARC TXT records. DMARC publication/lookup is checked; DMARC policy enforcement/reporting is not implemented. |
| Negative fixtures | Null MX, NXDOMAIN, implicit MX and an MX whose hostname does not match the peer certificate. |

`dnsmasq-base` provides the DNS executable without installing its distribution service. The owned `coremx-lab-dns` unit listens on `127.0.0.2:53`, accepts UDP/TCP, has no upstream DNS and serves only locally known records. A readable systemd-resolved drop-in routes `coremx.test`/loopback reverse lookups there; other system DNS routing is preserved. Native MX uses this resolver explicitly. Public SMTP egress restrictions remain in place and no DNS/SMTP lab listener is exposed to the LAN.

`install-domain-lab.sh` validates guest ownership, preserves the earlier MX configuration/web certificate, creates private TLS certificates and switches only this guest to direct MX delivery with TLS required. The web key/SPKI is preserved. Beta's signing private key stays in restricted ignored workstation state; only its public DNS record is uploaded. Prepare and run the fixture using the existing pinned SSH configuration:

```sh
node scripts/lab/prepare-domain-keys.cjs
ssh -F .cache/live-acceptance/ssh_config coremx-lab 'sudo -n apt-get install -y --no-install-recommends dnsmasq-base && mkdir -p incoming/domain-lab'
scp -F .cache/live-acceptance/ssh_config scripts/lab/install-domain-lab.sh scripts/lab/smtp-capture.py coremx-lab:incoming/
scp -F .cache/live-acceptance/ssh_config .cache/live-acceptance/domain-lab/dkim-public.txt coremx-lab:incoming/domain-lab/
ssh -F .cache/live-acceptance/ssh_config coremx-lab 'sudo -n bash /home/coremxlab/incoming/install-domain-lab.sh'
# With the private browser SOCKS tunnel active:
node scripts/lab/browser-deployed.cjs --login --passkey --domains
```

The deployed domain campaign passes actual DNS MX/A/PTR/TXT/SRV lookups, direct and implicit-MX delivery, first-priority 421/fallback, exactly one receipt for a repeated submission ID, null-MX 556, NXDOMAIN 550, certificate-mismatch deferral and no DATA received for the failed routes. Incoming mail requires STARTTLS (plaintext MAIL returns 530), passes SPF and DKIM, is reviewed and approved into Inbox. After saving that sender rule, a body-tampered signature with a forged `Authentication-Results: ... pass` header and failing SPF remains held and absent from Inbox. EAS and MAPI HTTPS Autodiscover through the new DNS hostname and its matching certificate succeed; both temporary device credentials are revoked afterward. Failed/deferred synthetic outbox entries are cancelled after their observed results, rather than left retrying.

The earlier attachment/contact/calendar and 40-message smoke-load campaigns also pass in this DNS/STARTTLS configuration. Switching back with the guarded `disable-domain-lab.sh`, verifying the earlier relay service, and re-enabling domain simulation has been exercised; stored mail and identity are retained. The initial private-resolver installation failure was an unreadable drop-in caused by restrictive file creation permissions; the permanent installer sets that public DNS configuration to mode 0644, and its successful rerun is retained separately.

The first reboot after rollback exposed another fixture error: Python's backup copy preserved mode but not group ownership, and restoring it made the live MX configuration root-only. The corrected installer and rollback explicitly assign `root:coremx`/0640, verify readability as the service user and wait for an active native service plus HTTPS readiness. The original failed boot is retained as evidence; a subsequent successful rollback/re-enable cycle precedes the final reboot rerun.

Domain configuration remains on the guest; the source commit and report hashes are recorded in the ignored campaign manifest. `verify-domain-boot.py` checks a changed boot ID, system resolution of the beta MX, active DNS/SMTP services and verified HTTPS readiness without repairing anything, before mail/protocol acceptance is rerun. The services represent independent endpoints on one VM; this does not establish separate-host availability, internet reputation/delivery or real Outlook/mobile interoperability. DNS setup cannot supply the missing MAPI, delegation, migration or other Exchange features.

The corrected reboot passes with 90.26 seconds of readiness observation. The post-boot guarded browser then verifies the existing messages/attachments/contact/event and all 40 acknowledged load records, reruns the EAS/MAPI protocol subsets, and passes the complete domain/DNS/TLS/signature campaign including both discovery schemas. Public report files are `deployed-domains.json`, `domain-dns-reboot.json` and `deployed-recovery-readback.json` under ignored `.cache/live-acceptance/`; private credentials and keys are separate and never included in those reports.

### Optional encrypted S3 blobs — 14 November 2026

The optional S3 backend now stores new compressed/encrypted MIME and upload objects, while mailbox state, manifests and journals remain in durable KV. Existing KV blobs remain readable. There is no automatic migration, no plaintext storage and no failure fallback to KV. See [deployment configuration and backup requirements](deployment.md#optional-local-s3-blob-storage).

Current qualification: **133 CoreMX tests pass with no skips**, **10 real S3/Proxmox tests pass with no skips**, and **7 focused shared S3/envelope tests pass**. The real backend is the digest-pinned disposable RustFS image already used by Central tests, behind trusted loopback TLS and fresh random credentials. Tests verify conditional create, compression, arbitrary binary integrity, object substitution/tamper/length rejection, mixed storage across checkpoint/reopen, uncertain PUT and KV-manifest acknowledgements without mailbox publication, readiness outage/recovery, deadlines, CA validation, key rotation, message send/retry/attachment readback, offline collection and actual S3-process restart. Versioned bucket byte reclamation and deployment performance are not qualified by this unversioned fixture.

The native Proxmox campaign uses a separate fresh datastore/key set plus a private reverse-forwarded S3 endpoint. It acknowledges 100 records and a 700000-byte encrypted S3 blob, SIGKILLs the owned fixture datastore, reopens/verifies exact content/deduplication, checkpoints/cold-copies KV and verifies again with the retained S3 objects, then forces checked binlog I/O rejection. The source/binary hashes and cleanup result are in `s3-real-kv-smoke.log`; the regular lab application and its configuration are unchanged. This is KV cold restore with retained S3 objects, not complete cross-backend disaster recovery.

Shared S3 agent/binary-response support is committed in Central `8cfbdb59c0fe822c37cc9c30c0083a21f8a60afa`. The final composed server matches the tested CoreMX/shared module bytes and loads its locked dependencies with KV still the default. Raw evidence lives under ignored `.cache/live-acceptance/s3-*.log`; generated fixture credentials and the owned S3 container are removed, while private KV fault/recovery evidence is retained on the guest. Early fixture failures (changed Docker ephemeral port after restart and a missing guest harness directory) are preserved with separate successful reruns. A sandboxed composition DNS failure was resolved by repeating the build with registry access; no source workaround was needed.

The user's existing local S3 service has not been contacted or reconfigured: its HTTPS endpoint, allowed test bucket/prefix and credential-file location were not present in the available configuration. An asynchronous request for those details remains pending. Existing mail has not been moved. Connecting that service, benchmarking it and qualifying a coordinated KV/S3/key restore remain required before enabling it for production data.

Startup-configuration follow-up: `coremx.blobStorage` now accepts explicitly enabled HTTP on localhost/loopback (`allowHttpLoopback: true`), with a matching HTTP agent and guarded DNS resolution. The complete real RustFS/Proxmox campaign also passes over loopback HTTP (10 checks), alongside 133 CoreMX regressions and 8 shared S3/envelope tests. Remote HTTP, non-loopback localhost answers and implicit HTTP remain rejected. The composed server inherits the tested transport and configuration. The new shared revision is Central `debe47ce80e168dd0652b9bd0ef11781ec26d966`; [the loopback example](../deploy/s3.loopback.example.json) shows the startup fields. Credentials, test bucket/prefix and the actual S3 port remain deployment inputs; the existing lab service configuration was not changed.

### Minimal webmail interface and backup inventory — 14 November 2026

The owned VM now serves the unbranded OWA-style portal: compact application rail, folders, message list and reading pane; **New mail**; white/grey and charcoal themes with blue actions; plain sign-in, administration and security pages. Shared authentication logic remains in Central. Central `332ec995255194f7d19064f61476fdc9957383ab` adds optional sign-in heading/subtitle props with existing defaults preserved; CoreMX owns the shell and theme tokens.

The final source browser campaign passes reading/reply/send, draft/queue handling, inbound review, contacts/calendar, mobile drawer, light/dark/system appearance and reload checks. All **133 CoreMX regressions** and **15 shared authentication/secrets tests** pass. Composition and static generation pass. The actual deployed HTTPS browser campaign passes light/dark sign-in palette checks, password/PIN/MFA flow, logout/passkey mail access, desktop message content, mobile overflow, administration and security views, with no browser errors or failed requests. The passkey authenticator remains emulated. Only static portal files were deployed; the previous UI is retained at `/var/lib/coremx-lab-checkpoints/ui-before-minimal`.

An archive inventory confirms that the retained `whole-service-strict/state.tar.gz` contains KV binlog-related files and binary payload files, configuration and application state. This extends the earlier cold-restore evidence; it does not establish scheduled off-host backup or a coordinated S3 restore. See [backup and inbound availability](deployment.md#backup-and-inbound-availability). An upstream catcher must durably queue before SMTP 250 and retry through outages; native CoreMX has no independent inbound spool and temporarily rejects mail when its worker is unavailable. Relay outage/restart/replay acceptance remains open.

Evidence remains in ignored `.cache/live-acceptance/minimal-*.log`, `minimal-backup-inventory.json` and screenshots. The archive inventory lists counts only, without message or key contents. Early theme checks exposed Central's house-theme override; the final product tokens fix it. Failed attribute-removal attempts and an incorrect CA-path readiness command are retained separately from successful reruns. Production mail/DNS and other guests were not changed.

### Real classic Outlook fixture — 15 November 2026

The user explicitly expanded the lab scope to Windows VM **100** on the local Proxmox node. A new `coremx-before-office-20261115` disk snapshot preserves its pre-install state alongside the existing clean snapshot. Official Microsoft-signed Office LTSC Professional Plus 2024 x64 was installed successfully without activation or a reboot. Installed classic Outlook is **16.0.17932.21140**; its Microsoft signature and executable hash were verified. After first launch the vendor report showed **OOB_GRACE, 29 days / 43,197 minutes remaining**. No activation, KMS override, purchased key, rearm or clock change was performed. This is temporary lab qualification, not a permanent Office licence.

The separate non-administrator `coremx-outlook` account uses a private synthetic mailbox credential. Its private-domain hosts entries and current-user CA trust reach only the existing owned CoreMX guest over verified HTTPS. RDP requires NLA, a pinned certificate and a firewall rule limited to the Proxmox node. Existing Windows profiles and workloads are retained. [Outlook lab operations](outlook-lab.md) records guards, backups, scripts and evidence locations. No production namespace, public DNS or internet mail destination was changed.

Real Outlook creates an Exchange profile and progresses through authenticated XML Autodiscover, NSPI Bind/DNToMId/GetProps, mailbox Connect/Logon and Execute. Its actual requests exposed and now exercise corrected server-header/date syntax, endpoint-scoped cookies, reconnect handling, directory wire encoding and named-property registration. It also accepts durable folder client metadata (`0x7c04`, zero property problems) and a **65,536-ID local replica allocation**, then requests additional directory/store properties. These are observations of the real client, rather than simulator-only assertions.

The next observed failure is **RopSynchronizationConfigure (`0x70`)**. Outlook still reports that its set of folders cannot be opened. Cached synchronization/FastTransfer, notifications and complete property/PIM semantics remain release blockers. Profile creation and successful individual operations do not establish mailbox opening, send/receive or offline compatibility.

Disabling Cached Exchange Mode through the synthetic account's normal settings UI confirms a separate online-mode path. That path reaches more store/folder reads but encounters unsupported GetAddressTypes (`0x49`), RegisterNotification (`0x29`) and SortTable (`0x13`). It still cannot open its default folders. The fixture profile currently retains this online-mode setting to investigate those requests independently of cached synchronization.

All **149 CoreMX tests pass with no skips**, including **32 MAPI tests**. Added cases verify exact binary directory encodings, ordered visibility, durable named-property mappings, concurrent creation, quotas, credential revocation, bounded client property storage, restart/checkpoint, reply-space rejection, exact replay and replica range allocation after an uncertain durable acknowledgement. The updated product modules were deployed to the owned mail guest, with the initial module/configuration backup retained and strict-TLS readiness verified. Shared Central and the deployed minimal portal were not changed by this campaign.

Restricted ignored evidence is under `.cache/live-acceptance/windows/`: `verified-install.json`, `coremx-outlook-regressions.log`, `mapi-replica-tests.log`, `mapi-replica-deploy.log`, `replica-client-diagnostics.log` and desktop screenshots/reports. Credentials, tokens and message bodies are excluded from public evidence. Initial installation/desktop/protocol failures are retained separately from successful reruns. The Windows installation and owned fixture remain available for the next interoperability stage.

Post-deployment browser readback also passes password/PIN/MFA, logout/passkey-only access, and preservation of existing mail, attachments, contacts and calendar, with no browser errors or failed requests (`post-outlook-webmail.log`). The temporary Outlook MAPI credential was explicitly revoked through the authenticated administration API after testing (`revoke-outlook-device.log`). Task-owned local RDP/X display processes and the RDP SSH tunnel were stopped; Office, snapshots and the isolated test profile remain installed. A later campaign must issue a new device password before connecting this profile.

## Outlook continuation — 15 November 2026, online message reads

The continuation uses a newly issued private MAPI credential and the same owned Windows fixture. It preserves the original profile and adds `CoreMX-Online-20261115`; online mode is selected through Outlook’s account settings. Committed stages `a94a398` (62 modules) and `d1d2ed1` (63 modules) each match every frozen/deployed module hash and pass strict-CA readiness. Their immutable private proofs are under `windows/stage-manifests/`. Concurrent mobile changes remain excluded from deployment.

Both retained incoming plain-text messages open and render in normal Outlook after accepting its actual 355-property item read. The recipient stage additionally shows the actual To address. Reply construction has the correct destination and quote, but save fails on recipient decoding and missing FastTransfer upload; sending is not accepted. Earlier native crashes remain under investigation. The latest sensitivity/diagnostic source stage passes 99 MAPI tests and 222 full workspace tests. Consult the current tracker for per-workflow acceptance; this continuation does not establish cached/offline, PIM, delegation or full Exchange replacement.

## Outlook continuation — 15 November 2026, native online mail and binary attachments

The campaign now demonstrates actual classic Outlook plain/HTML compose, draft save/reopen, submission, Sent readback, policy-approved self-delivery and native message rendering. A Unicode-named 65,536-byte binary attachment saves/reopens, traverses native SMTP and downloads through Outlook's native Save As into a previously empty owned Windows directory. Independent Windows and API hashes match the original SHA-256 `7daca2095d0438260fa849183dfc67faa459fdf4936e1bc91eec6b281b27e4c2`.

Native SMTP stage `44cc55a` fixes TLS write buffering at command/reply boundaries; the exact deployed x86_64 artifact passes all 24 native SMTP integration tests. Message stages `eb5ae82` and `14aabf8` initialize the unsaved default class and preserve SearchKeys from creation through copies. On verified stage `14aabf8`, a fresh Outlook process sends a newly attached message directly without first saving, previewing or downloading it. The queue empties, one Sent copy exists and exactly one inbound copy is approved; Outlook displays the received copy correctly. All 69 deployed module hashes match the committed stage. The workspace passes **262 tests**, including **130 MAPI tests**. Concurrent UI/mobile/cache changes remain excluded from this Outlook deployment.

The current [completion tracker](outlook-bugs.md) remains authoritative. Cached/offline synchronization, broader live refresh/recovery, multiple/inline/embedded attachment cases, recipient/reply-all/forward workflows, calendar/contacts/meetings/tasks, shared mailboxes/delegation, search/address-book coverage and final migration/cutover remain unaccepted. These online successes do not qualify a full Exchange replacement.


Native Outlook online acceptance now includes normal Delete/restore with exact message identity/MIME and correct settled folder counts, plus Copy Item of a received 64 KiB binary message into an Outlook-created child folder. The received copy retains its exact raw MIME, original date/read state, Unicode body/filename and attachment hash while owning a new message identity; the failed earlier draft remains separately preserved. Outlook opens the successful copy normally, saves its attachment with independent Windows hash verification, and reopens it after a clean client restart. Stage `955df41` has all 71 deployed module hashes and strict readiness verified; evidence is indexed in OL-057–060 in `docs/outlook-bugs.md`. This does not qualify cached/offline, full PIM, delegation, large uploads or final Exchange replacement.

On verified stage `0cee489`, the still-open native Outlook client recovers from a controlled application restart and creates/saves/sends a new message containing two distinct ordinary files plus a native inserted inline PNG. Draft reopen and received rendering both show the image and ordinary file cards; one Sent/one scoped approved Inbox copy retain all three hashes and exact MIME CID linkage. Native Save All downloads the two ordinary attachments with independent Windows filename/length/hash checks. This is narrow online recovery and multiple/inline-file acceptance, with larger upload, cached/PIM/delegation and final recovery gates still open. Evidence is indexed in OL-005 and the acceptance log.


Native classic Outlook now passes a retained 3 MiB binary draft’s save, normal close/reopen, Send, actual SMTP self-delivery, native received rendering and native Save As. One Sent/one scoped approved Inbox copy and the Windows-downloaded file all have the original 3,145,728-byte SHA-256 and filename, with Unicode body and an empty queue. Required fixes stage stream data and complete FastTransfer source/destination binary payloads in encrypted chunks and keep editable handles current across their own read-state updates without hiding concurrent content edits. Stage `7da0c71` has all 72 deployed modules and strict readiness verified; 285 full tests pass. The source’s acknowledged draft survives the failed Send attempt and controlled restart before successful submission. OL-061/062/063 are accepted; full size/policy, cached/offline, PIM/delegation and final acceptance gates remain open.

Native GAL browsing, All Columns exact/prefix/missing searches, read-only recipient Properties, Name Only seeking and the To picker now pass. On verified stage `e760105` (76 modules, strict readiness, 300 full tests), the GAL-selected recipient's acknowledged draft survives clean client/application restart, reopens and sends once to the intended owned mailbox. Independent readback verifies one Sent/one approved recipient Inbox copy, exact Unicode body/headers and empty queues. Fresh native Name Only and To picker each show the four real entries once. OL-064–071 are accepted for these online cases; typed internal-name Check Names (OL-072), offline OAB, cached synchronization, PIM/delegation and final Exchange replacement remain unaccepted. Evidence: `outlook-native-directory-search-proof.json`, `outlook-native-directory-properties-proof.json`, `outlook-native-directory-send-proof.json` and the completion tracker.
