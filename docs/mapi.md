# Experimental MAPI/HTTP

`coremx.experimentalMAPI` defaults to `false`. This implements a bounded subset of MAPI/HTTP over the existing CentralFW ingress. It is **not yet an Outlook-compatible Exchange replacement**. No real Outlook profile has been used for acceptance, and protocol gaps below are release blockers for that use case.

## Implemented

| Area | Behavior |
| --- | --- |
| Discovery | Authenticated Outlook Autodiscover with `X-MapiHttpCapability: 1`; private mailbox and address-book URLs under `/mapi/emsmdb/` and `/mapi/nspi/`. |
| Authentication | Separately issued MAPI device passwords, Basic authentication through the configured HTTPS ingress, mailbox ownership and revocation checks. ActiveSync passwords cannot access MAPI. |
| Sessions | Connect/Disconnect, Bind/Unbind, PING, secure session/sequence cookies, exact request replay, endpoint/device/mailbox binding, serialized execution and idle expiry. |
| Mailbox access | Private-store Logon, Release, OpenFolder, OpenMessage, GetReceiveFolder and GetStoreState. IDs are scoped to the mailbox. |
| Tables and properties | Hierarchy/contents tables, SetColumns, QueryRows, QueryPosition, SeekRow, GetStatus, Abort, selected common message/folder properties, body/HTML streams and read flags. |
| Basic composition | CreateMessage in Drafts; subject, plain body, HTML and importance properties; SMTP/internal directory recipients; SaveChangesMessage; SubmitMessage through the durable outbox. Existing MIME attachments are preserved when editing a draft. |
| Attachments | Attachment tables, open/create/delete, common metadata, binary properties and streams, attachment save followed by message save, stable IDs across MAPI deletion/reopen, and MIME inline-image metadata. Draft writes only; embedded message objects remain unsupported. |
| Streams | Read, write, signed seek, resize with zero filling, commit and size queries for draft text/HTML and attachment bytes. Writes become visible on the same object immediately; persistence requires the owning attachment/message saves. Read-only access and aggregate session memory limits are enforced. |
| Directory | Basic NSPI Bind and paged QueryRows for enabled visible mailboxes. |
| Wire encoding | Little-endian ROP buffers, uncompressed/XOR extended buffers, UTF-16 properties and Windows-1252 strings. Unsupported codepages and compression are rejected. |

The implementation permits 32 sessions globally, four per device, 15 minutes idle time, 256 handles/operations per ROP request, 100 rows/recipients per page/message, 256 property tags, 100 attachments when authoring a message, and a 2 MiB aggregate session-state budget. Metadata and staged attachment/body bytes share that budget, so available write capacity is slightly below 2 MiB. Existing larger MIME attachments can be read in chunks without retaining their full contents in session state. HTTP request bodies are bounded to 256 KiB and one uncompressed extended ROP buffer to 65,535 bytes. Output capacity is checked before durable mutations using a conservative bound; some large combined ROP requests must be split.

## Remaining implementation and acceptance

- Embedded message objects, attachment methods other than by-value, stream copy/clone/locking, and larger staged uploads backed by encrypted storage.
- Cached-mode synchronization: FastTransfer and incremental change synchronization, associated contents and change tracking.
- Notifications and asynchronous notification waits.
- Full property semantics, named properties, restrictions, sorting, bookmarks, recipient enumeration and broader folder/message operations. OpenMessage currently returns no recipient rows.
- Broader NSPI operations used for address-book browsing and name resolution; offline address book support.
- Compressed/chained extended buffers, additional codepages and authentication schemes required by target client policy.
- Calendar/contact/task MAPI mapping, meeting workflows, delegation and public folders.
- Captured real-client setup, browsing, send/receive, attachment, retry and offline/reconnect scenarios. Local wire tests do not establish interoperability.

## Verification of attachments and streams

Binary protocol tests cover upload/download, the two save boundaries, submission into Sent, recovery after restart, MIME part regrouping, attachment numbering after deletion, read-only access, stale-parent/released-handle rejection, conflicting edits, Unicode split between write chunks, invalid Unicode on save, signed seeks, zero-filled extensions, oversized requests, session memory limits, and exact response replay. Rejected output buffers leave staged data unchanged. Changes on one message handle remain isolated until its message save.

The attachment methods follow Microsoft's [attachment/message save sequencing and stream visibility rules](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcprpt/0e978ece-3d3c-41f3-a30d-6564162cce04) and [OpenStream modes](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcprpt/fdb687f9-f447-4fd5-904c-9a30b79a9617). Wire tests still do not establish real-client compatibility.

Unknown ROPs reject the batch before execution; unsupported implemented-operation options return errors. Do not enable this endpoint for users expecting a working Outlook Exchange profile yet.

## Test endpoint setup

On an isolated test deployment, enable `experimentalMAPI`, issue a MAPI device password in `/coremx`, and use the mailbox address with that password. The upstream must preserve Authorization, binary bodies, repeated Set-Cookie headers, and the `X-*` MAPI headers. ActiveSync remains independently configured. The web portal keeps using Central passkeys.

Protocol references: Microsoft [MS-OXCROPS](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcrops/13af6911-27e5-4aa0-bb75-637b02d4f2ef), [MAPI/HTTP request types](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmapihttp/cb1f2c87-eb69-418f-9e59-c30c179615a0), [session sequencing](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmapihttp/fe6dc462-4efe-48bd-933b-67b9afc525a1), and the [Exchange MAPI interoperability suite](https://github.com/OfficeDev/Interop-TestSuites/blob/master/ExchangeMAPI/Docs/ExchangeMAPITestSuiteSpecification.md).
