# Experimental MAPI/HTTP

`coremx.experimentalMAPI` defaults to `false`. This implements a bounded subset of MAPI/HTTP over the existing CentralFW ingress. It is **not yet an Outlook-compatible Exchange replacement**. Classic Outlook LTSC 2024 now exercises an isolated Windows profile against the deployed lab, including authentication, discovery, address-book binding and mailbox Execute requests. Full mailbox opening, synchronization and daily client workflows remain acceptance gates; the protocol gaps below are release blockers.

## Implemented

| Area | Behavior |
| --- | --- |
| Discovery | Authenticated Outlook Autodiscover with `X-MapiHttpCapability: 1`; private mailbox and address-book URLs under `/mapi/emsmdb/` and `/mapi/nspi/`. |
| Authentication | Separately issued MAPI device passwords, Basic authentication through the configured HTTPS ingress, mailbox ownership and revocation checks. ActiveSync passwords cannot access MAPI. |
| Sessions | Connect/Disconnect, Bind/Unbind, PING, endpoint-scoped secure session/sequence cookies, exact request replay, endpoint/device/mailbox binding, authenticated reconnect replacement, serialized execution and idle expiry. Required server-application header syntax and HTTP-date response metadata are provided. |
| Mailbox access | Private-store Logon, Release, OpenFolder, durable nested CreateFolder with existing-sibling reopen, empty-folder soft/hard deletion, OpenMessage, GetReceiveFolder, GetAddressTypes and GetStoreState. Stable store/folder/message entry IDs, compact/long-term ID conversion and owner/directory identities are scoped to the mailbox. |
| Tables and properties | Hierarchy/contents tables, SetColumns, common scalar SortTable, Restrict, FindRow, QueryRows, QueryPosition, SeekRow, GetStatus, Abort, common message/folder properties, body/HTML streams and read flags. Bounded Boolean, content, property, existence, comparison, size and bitmask restrictions are supported. Custom bookmarks, categorized/multivalue sorts and subobject/count restrictions remain incomplete. |
| Basic composition | CreateMessage in Drafts; subject, plain body, HTML and importance properties; SMTP/internal directory recipients; SaveChangesMessage; SubmitMessage through the durable outbox. Existing MIME attachments are preserved when editing a draft. |
| Attachments | Attachment tables, open/create/delete, common metadata, binary properties and streams, attachment save followed by message save, stable IDs across MAPI deletion/reopen, and MIME inline-image metadata. Draft writes only; embedded message objects remain unsupported. |
| Streams | Read, write, signed seek, resize with zero filling, commit and size queries for draft text/HTML and attachment bytes. Writes become visible on the same object immediately; persistence requires the owning attachment/message saves. Read-only access and aggregate session memory limits are enforced. |
| Directory | NSPI Bind, DNToMId, common GetProps and paged QueryRows for enabled visible mailboxes. Ordered duplicate/unknown DN handling, typed missing-property errors, Unicode/Windows-1252 strings and permanent/ephemeral entry IDs. Address-book binary sizes use the required 32-bit counts. |
| Named properties | GetPropertyIdsFromNames/GetNamesFromPropertyIds, mailbox-scoped durable mapping, native PS_MAPI IDs, case normalization for internet-header names, reverse lookup and enumeration. This registers names; full named-property value semantics remain incomplete. |
| Client metadata | Typed folder/logon storage for supported client metadata, special-folder references and registered named-property IDs, including common multivalue encodings. Custom-folder name/comment/class/hidden fields commit through their actual folder records. Other server-owned fields return per-property errors. Accepted values commit immediately through the durable journal and retain exact types across restart. |
| Local replica IDs | GetLocalReplicaIds reserves non-overlapping ranges durably under a separate mailbox-local replica GUID, with six-byte big-endian counters. Exact request replay does not consume another range. |
| Notifications | Scoped RegisterNotification, committed mail/folder events, basic table invalidation, bounded queues, replay-safe draining and concurrent streaming NotificationWait with keepalives. Cancellation, revocation and overflow force safe cleanup/refresh. Full real-client refresh acceptance remains open. |
| Search folders | CreateFolder with search-folder type, durable SetSearchCriteria/GetSearchCriteria, actual dynamic matching, recursive/shallow same-mailbox scopes, live table invalidation, counts and search/store state. Static/indexed searches and unsupported restriction forms return explicit errors. |
| Wire encoding | Little-endian ROP buffers, uncompressed/XOR extended buffers, UTF-16 properties and Windows-1252 strings. Unsupported codepages and compression are rejected. |

The implementation permits 32 sessions globally, four per device, 15 minutes idle time, 256 handles/operations per ROP request, 100 rows/recipients per page/message, 256 property tags, 100 attachments when authoring a message, and a 2 MiB aggregate session-state budget. Metadata and staged attachment/body bytes share that budget, so available write capacity is slightly below 2 MiB. Existing larger MIME attachments can be read in chunks without retaining their full contents in session state. HTTP request bodies are bounded to 256 KiB and one uncompressed extended ROP buffer to 65,535 bytes. Output capacity is checked before durable mutations using a conservative bound; some large combined ROP requests must be split.

Named-property requests contain at most 256 names/IDs, with at most 4,096 registered mappings per mailbox. Registry creation commits through the existing encrypted durable journal, rechecks credential revocation and reserves output capacity before creating records. Concurrent and repeated registration retain the same IDs. The `mapiNamedProperties` mailbox records survive restart and normal retention. Registry names are metadata, and do not themselves make an associated calendar/contact property readable or writable.

Folder/logon client property bags are limited to 256 values / 128 KiB per object and 512 objects / 1 MiB per mailbox. Supported client metadata `0x7c04`, special-folder references and registered named-property IDs are writable through this path. Direct folder references must identify an existing folder in the same mailbox; the known indexes of the additional-folder array receive the same validation. Custom-folder names/comments/classes/hidden flags update the actual folder in the same transaction. Unsupported/server-owned fields return property problems. Deleted-folder state is excluded from reads and collected during subsequent changing property writes. This does not implement general named-property/PIM interpretation or folder-property streams. Common multivalue properties have at most 256 elements and obey the same byte limits.

Local replica requests reserve 1–65,536 IDs before acknowledging them. Concurrent requests, restart and an uncertain durable acknowledgement cannot reuse an allocated range. Counters fail before wrapping. This allocation primitive does not implement offline imports or synchronization; importing IDs after restoring an older backup still requires replica-epoch reconciliation before those workflows can be supported.

The current folder-creation limit is 512 total virtual/physical folders per mailbox. Notification queues hold at most 256 events per session; overflow invalidates the context so the client refreshes instead of silently missing changes. NotificationWait can remain outstanding alongside Execute, streams keepalives every 15 seconds and completes after an event or five minutes. Authenticated waits release heavy HTTP-operation slots while retaining bounded response slots.

Empty-folder soft deletion retains a `mapiDeletedFolders` record, limited to 512 retained folders; hard deletion removes the active folder and its client metadata. Recovery/opening of those retained folders and recursive content deletion remain unimplemented. Nonempty requests either report partial completion according to their flags or return an explicit unsupported result; they do not discard content.

Search criteria contain at most 32 KiB of restrictions and 256 scope folders. Restriction trees contain at most 256 nodes and 16 nesting levels. Definitions commit with the folder; dynamic results are evaluated against current authoritative messages, with links retaining their original message identities. Deleting a search folder never deletes the linked messages. There is no content index or static-result snapshot implementation yet.

## Remaining implementation and acceptance

- Embedded message objects, attachment methods other than by-value, stream copy/clone/locking, and larger staged uploads backed by encrypted storage.
- Cached-mode synchronization: FastTransfer and incremental change synchronization, associated contents and change tracking.
- Full real-client notification refresh/reconnect and broader notification workflows.
- Full property semantics and named-property values, restrictions, sorting, bookmarks, recipient enumeration and broader folder/message operations. OpenMessage currently returns no recipient rows.
- Broader NSPI operations used for address-book browsing and name resolution; offline address book support.
- Compressed/chained extended buffers, additional codepages and authentication schemes required by target client policy.
- Calendar/contact/task MAPI mapping, meeting workflows, delegation and public folders.
- Complete real-client mailbox opening, browsing, send/receive, attachment, retry and offline/reconnect acceptance. Initial profile/discovery evidence does not establish these workflows.

## Verification of attachments and streams

Binary protocol tests cover upload/download, the two save boundaries, submission into Sent, recovery after restart, MIME part regrouping, attachment numbering after deletion, read-only access, stale-parent/released-handle rejection, conflicting edits, Unicode split between write chunks, invalid Unicode on save, signed seeks, zero-filled extensions, oversized requests, session memory limits, and exact response replay. Rejected output buffers leave staged data unchanged. Changes on one message handle remain isolated until its message save.

The attachment methods follow Microsoft's [attachment/message save sequencing and stream visibility rules](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcprpt/0e978ece-3d3c-41f3-a30d-6564162cce04) and [OpenStream modes](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcprpt/fdb687f9-f447-4fd5-904c-9a30b79a9617). Wire tests still do not establish real-client compatibility.

Unknown ROPs reject the batch before execution; unsupported implemented-operation options return errors. Do not enable this endpoint for users expecting a working Outlook Exchange profile yet.

## Test endpoint setup

On an isolated test deployment, enable `experimentalMAPI`, issue a MAPI device password in `/coremx`, and use the mailbox address with that password. The upstream must preserve Authorization, binary bodies, repeated Set-Cookie headers, and the `X-*` MAPI headers. ActiveSync remains independently configured. The web portal keeps using Central passkeys.

The [classic Outlook lab](outlook-lab.md) records the authorized Windows VM, Office installer/grace evidence, isolated desktop and private-domain setup. Explicit `coremx.mapiDiagnostics: true` logs bounded operation/status, numeric flags, property tags and counts for diagnosis, without bodies, credentials, cookies or name strings. Leave it unset/false for normal operation. The required `Exchange/15.xx.xxxx.xxx` header is a protocol compatibility identifier; it does not certify the implementation as Exchange.

The [Outlook completion tracker](outlook-bugs.md) defines the full-client acceptance gates and current real-client failures. It remains authoritative when a wire primitive has passed tests but its Outlook workflow is not yet accepted.

Protocol references: Microsoft [MS-OXCROPS](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcrops/13af6911-27e5-4aa0-bb75-637b02d4f2ef), [MAPI/HTTP request types](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmapihttp/cb1f2c87-eb69-418f-9e59-c30c179615a0), [session sequencing](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmapihttp/fe6dc462-4efe-48bd-933b-67b9afc525a1), and the [Exchange MAPI interoperability suite](https://github.com/OfficeDev/Interop-TestSuites/blob/master/ExchangeMAPI/Docs/ExchangeMAPITestSuiteSpecification.md).
