# Outlook completion tracker

Target: classic Outlook LTSC 2024 on the authorized Windows VM 100, connected as an Exchange account to CoreMX. The user's acceptance criterion is a fully working client, including online and cached/offline operation. A created profile or passing wire test alone never closes a real-client acceptance gate. Other Outlook versions require their own qualification.

Statuses: **open**, **in progress**, **implemented / client verification pending**, **accepted**. Newly discovered failures receive a stable ID here. Evidence contains synthetic data only; credentials and raw private mailbox payloads remain in restricted ignored campaign files.

## Active defects

| ID | Priority | Status | Defect / required outcome | Closure evidence |
| --- | --- | --- | --- | --- |
| OL-001 | P0 | in progress | Online mailbox startup fails. GetAddressTypes (`0x49`), RegisterNotification (`0x29`), SortTable (`0x13`) and required store properties are missing. | Outlook opens Inbox without an error, lists actual migrated test messages and opens them. |
| OL-002 | P0 | open | Cached mode fails at SynchronizationConfigure (`0x70`); FastTransfer/ICS and durable change tracking are missing. | Initial complete sync, incremental updates, removals/read flags, offline editing and reconnect reconcile without lost or duplicate items. |
| OL-003 | P0 | in progress | Registration, bounded committed-event delivery, table invalidation and concurrent streaming waits are implemented and wire-tested. Real client refresh, reconnection and broader event coverage remain unaccepted. | A second client changes mail/folders; open Outlook updates promptly, including after idle/reconnect and server restart. |
| OL-004 | P0 | in progress | Stable entry IDs, replica conversions and common multivalue properties are implemented. Broader property coverage, MIME importance mapping and recipient rows remain incomplete. | Required properties decode correctly; stable identities and complete recipients survive restart and actual Outlook read/reply/forward. |
| OL-005 | P0 | open | Real Outlook send/receive and attachment workflows are unaccepted. | Compose, reply, reply-all, forward, draft reopen, send, receive, inline images and multiple/binary attachments match the independent SMTP peer and webmail; no duplicate delivery on retries. |
| OL-006 | P0 | in progress | Creation, custom-folder name/comment/class/hidden fields and empty-folder soft/hard deletion are implemented. Recursive/nonempty deletion, move/copy/restore and message flags/categories still need completion. | Real Outlook actions persist and agree with a second client before/after restart and cached reconnect. |
| OL-007 | P0 | in progress | Common scalar sorting, bounded Boolean/content/property/bitmask restrictions and FindRow are implemented. Custom bookmarks, categorized/multivalue sorts, subobject/count restrictions, search folders and conversation view remain incomplete. | Paging and common views/search return the correct real items, preserve stable traversal and handle empty/large results. |
| OL-008 | P0 | open | Directory browsing/name resolution and offline address book are incomplete. | Real Outlook resolves internal/SMTP recipients, browses the GAL and can use expected cached address-book functionality offline. |
| OL-009 | P0 | open | Contacts, calendar, recurring events, tasks, meeting invitations/responses and reminders lack full MAPI mapping. | Real Outlook and a second client agree on create/edit/delete, recurrence/timezones and meeting workflows across restart/offline reconnect. |
| OL-010 | P0 | open | Shared mailboxes, permissions and delegation workflows are incomplete. | Authorized shared/delegate access and sending work; unauthorized cross-mailbox access fails; changes and revocation take effect in open clients. |
| OL-011 | P0 | open | Recovery/retry, quotas and offline replica reconciliation need real-client acceptance. | Network outage, process restart, revoked credentials, uncertain durable acknowledgements, quota rejection and restore reconciliation preserve acknowledged data without duplicate writes or reused IDs. |
| OL-012 | P1 | open | Negotiated codepages, compression/chaining and larger staged uploads need target-client coverage. | Actual client workloads at supported size/policy limits succeed; unsupported inputs fail explicitly without mutation or excessive memory. |
| OL-013 | P0 | open | Final end-to-end acceptance and regression campaign. | All required rows above accepted, full regressions pass, actual Windows results recorded with source/deployed hashes and retained data verified. |
| OL-014 | P0 | in progress | Actual Outlook accepts CreateFolder (`0x1c`), then encounters a property problem setting container class (`0x3613`) and an unsupported cleanup DeleteFolder (`0x1d`). | Outlook accepts creation and subsequent initialization; class/name/comment/delete semantics persist and agree with other clients. |
| OL-015 | P0 | implemented / client verification pending | After the class fix, actual startup fails storing Journal (`0x36d2`) and extended special-folder (`0x36d9`) references, setting hidden (`0x10f4`), and FindRow (`0x4f`) after a folder-name collision. | Outlook retains valid special-folder references and finds/reuses existing folders without startup errors; foreign links are rejected and hidden configuration folders stay out of normal webmail navigation. |

## Completed bootstrap fixes

| ID | Status | Fix | Evidence |
| --- | --- | --- | --- |
| OL-B01 | accepted | Official signed Office installation and isolated desktop/network fixture. | `verified-install.json`; normal OOB_GRACE observed; pre-install snapshot retained. |
| OL-B02 | accepted | Autodiscover/authentication, endpoint cookie paths, response header/date syntax and reconnect handling. | Real Outlook creates its Exchange profile, binds directory and executes mailbox ROPs; binary replay/binding tests. |
| OL-B03 | accepted | NSPI DNToMId and typed GetProps, including correct binary lengths. | Actual client requests succeed; ordered/duplicate/visibility/Unicode and wire tests. |
| OL-B04 | accepted | Durable mailbox-scoped named-property registry. | Actual Outlook registration succeeds; restart/checkpoint/concurrency/quota/revocation tests. |
| OL-B05 | accepted | Bounded durable folder client metadata. | Actual `0x7c04` write returns zero property problems; exact readback and protected-property tests. |
| OL-B06 | accepted | Durable local replica ID range allocation. | Actual Outlook accepts 65,536 IDs; restart/replay/concurrency/uncertain-acknowledgement tests. Offline import after old-backup restore remains OL-011. |

## Working sequence

1. Open the real mailbox in online mode and fix observed table/property/transport failures.
2. Complete daily mail/folder/attachment/search and live notification workflows.
3. Implement durable ICS/FastTransfer and prove cached/offline synchronization.
4. Complete directory/PIM/meeting/shared-mailbox workflows and fault recovery.
5. Run the complete real-client matrix and regressions, record reproducible evidence and commit the accepted result.

The fixture and evidence procedure is in [outlook-lab.md](outlook-lab.md); implemented limits are in [mapi.md](mapi.md). Initial baseline: 149 CoreMX tests / 32 MAPI tests passed, but mailbox startup remains unaccepted. Unrelated mobile work present in the shared workspace is excluded from Outlook-only deployment stages.

## Continuing campaign

The first continuation deploys GetAddressTypes, common scalar table sorting, stable mailbox/folder/message entry IDs and mailbox-owner identities. Real Outlook progresses to broader folder metadata and CreateFolder (`0x1c`), exposing the next concrete startup defect. The following deployment adds durable creation and actual notification delivery. The source additionally fixes long notification waits consuming heavy HTTP-operation slots and clears wait resources on cancellation/revocation; these changes are queued for the next deployment.

Current checks: **44 MAPI tests pass**; **166 full workspace tests pass**, including concurrent mobile tests from unrelated work. The Outlook-only staging helper freezes the accepted baseline plus only MAPI/store/HTTP overrides. It does not deploy those unrelated mobile changes. Restricted evidence: `online-bootstrap-retry-diagnostics.log`, `online-folder-tests.log`, `continue-coremx-regressions.log` and `online-notifications-folder-deploy.log` under `.cache/live-acceptance/windows/`.

The real-client retry accepts both `0x29` notification subscriptions and `0x1c` folder creation. The next exact failure is recorded as OL-014; `notify-client-diagnostics.log` contains the numeric operation/property statuses. This advances the tracker without accepting mailbox opening or the final notification workflow.

The next retry accepts container-class writes with zero property problems and cleanup deletion. It reveals OL-015. The following source stage implements validated special-folder pointers, exact multivalue encoding/storage, hidden-folder navigation and restrictions/FindRow. **53 MAPI tests and 175 full workspace tests pass**, with the same four concurrent mobile tests included in the latter. The native lab deploy is `online-special-folder-findrow-deploy.log`; actual preceding failures are in `folder-semantics-client-diagnostics.log`. Source regression files preserve earlier failures and successful reruns separately where available.
