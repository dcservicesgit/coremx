# CoreMX release and live acceptance plan

The integration milestone is committed as `c3336ae`. It passed 121 CoreMX tests, 121 selected Central JavaScript regressions, 119 CentralFW Rust tests, the source-level webmail browser fixture and static portal generation. Those results qualify local integration, not a deployed service or Outlook interoperability.

The next release includes the shared Central native-KV JSON-order fix. Pin its patch and source/binary hashes until it is committed in Central; CoreMX's commit alone does not contain that upstream fix. Preserve unrelated Central/runtime work.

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
| Shared fix release provenance | Pinned lab build | Selected Central/runtime patches and x86_64 binary hashes are recorded in the private campaign manifest; upstream fixes still require their own repository commits before release. |
| Proxmox provisioning | Passed | VM 991101 booted; cloud-init reports no errors; SSH identity pinned through the guest agent; firewall verified; Windows VM configuration unchanged. |
| Deployed browser/mail | Partial | Verified HTTPS, password/PIN/MFA and guarded browser startup pass. Passkey enrollment/recovery acknowledgement/PRF unlock/logout and passkey-only authorization pass with a browser authenticator emulator; mail transport receipts/PIM workflows remain open. |
| Failure/restore/load | Partial | Real datastore SIGKILL, checkpoint/cold restore and checked I/O-error rejection pass for synthetic MailStore records/blobs. Full deployed identity/mail restore, VM reboot and sustained load remain open. |
| Outlook/mobile | Blocked by implementation and acceptance gaps | See mapi.md/conformance.md; physical mobile devices require operator participation. |
| Migration/public pilot | Awaiting estate inputs and prior gates | No production DNS/service change performed. |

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

These results qualify the tested synthetic path with an emulated authenticator. They do not establish physical passkey-device compatibility, internet delivery, mailbox migration, whole-service restore, production capacity or Outlook interoperability.
