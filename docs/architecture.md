# CoreMX composition and trust boundaries

CoreMX is a sparse overlay over a Central checkout. `composite_server` and `composite_portal` are disposable build outputs. Shared fixes live in Central; never patch a composed copy as the source of truth.

```
HTTPS/WSS clients → existing TLS gateway → CentralFW HTTP/WebSocket listener
                                           ↓ Unix worker sockets
                                      Central + CoreMX Node worker
                                           ↓ encryptedkv (all mail data)
Internet SMTP/TLS → coremx-mx → private Unix worker ┘
CoreMX outbox → coremx-mx → direct DNS/MX or authenticated SMTP relay
Optional legacy path: Postfix → LMTP Unix socket / loopback submission
```

Node has no TCP listeners. Its HTTP and WebSocket connections are outbound to CentralFW. LMTP and Postfix address lookups use local Unix sockets. Only configured upstream IPs and HTTP Host values reach the HTTP gateway. Configure the upstream to preserve Authorization and binary bodies, strip caller-supplied forwarding headers, and permit ActiveSync requests for at least 1,800 seconds. Web TLS stays upstream. SMTP certificates are supplied separately; certificate synchronisation is deferred.

The optional [native MX interface](native-mx.md) follows the same executable/worker pattern for public SMTP/TLS. It has its own Rust source, local/remote build scripts and capability manifest. With `experimentalNativeMX` enabled, Node connects to its Unix socket and uses it for SPF/DKIM-verified inbound delivery and direct MX or upstream relay attempts. Native mode disables the legacy LMTP/address-lookup listeners. Unknown mail is held for owner approval, and multiple recipients commit atomically.

Both inbound transports apply the [mail approval policy](inbound-review.md): unknown senders are held in encrypted, mailbox-scoped quarantine by default. Owners review and explicitly release messages or create sender rules. Approval, quota conversion and optional sender allowance commit together. Held messages are not exposed through normal mailbox synchronization.

CentralFW's HTTP transport version 1 uses newline-delimited JSON on a dedicated Unix socket. The worker announces `workerHello/httpVersion:1`. Request/response start, chunk, end, acknowledgement and cancellation messages carry gateway-generated request IDs. Body chunks are at most 32 KiB, frames at most 96 KiB; each direction waits for credit. Headers use pairs so repeated response headers survive. Unavailable workers produce 503; worker/protocol failures produce 502 before headers or terminate an in-progress response. The gateway does not replay mutations. Existing WebSocket worker framing is preserved.

Central's default supervisor profile remains unchanged. CoreMX selects one socket/application worker, the KV validator and CentralFW. `applicationProfile` supplies startup and controller allowlist hooks. The HTTP application serves the generated static Nuxt portal through CentralFW; no Nitro HTTP server is started.

## Encryption

By default all CoreMX mail data is persisted through Central's `encryptedkv` client: original MIME messages and attachments, uploaded files, mailbox records, sync state, transaction journal and commit head. The optional S3 backend moves new binary blobs to encrypted S3 objects; authoritative mailbox records/manifests, sync state, journal and commit head remain in encryptedkv. `coremx.runDirectory` holds runtime sockets and the process lock; there is no `coremx.dataDirectory` setting.

The client compresses JSON values, encrypts them using Central's AES-256-GCM envelopes and HMACs their keys. CoreMX reads through `get` and writes mail data through the explicit encrypted `setDurable` API, without plaintext indexes, raw writes or a second encryption layer. Ordinary encrypted `set` uses ephemeral backend storage and must never carry mail journals, blobs or checkpoints. Both Central/ CentralFW and the datastore must support `setDurable`; deploying the CoreMX overlay alone is insufficient. Identity and keychain handling remain owned by Central. Native mail protocols use standard TLS; they cannot use Central's proprietary browser message envelopes.

## Message and attachment storage

Original MIME messages retain their embedded attachments. With default KV storage, binary blobs are split into 256 KiB chunks at `coremx:v2:blobs:<blob-id>:chunk:<index>`, with an encrypted manifest at `coremx:v2:blobs:<blob-id>:manifest`. Chunks use base64 for the KV JSON interface; the existing client compresses before encryption. The manifest records object ID, size, chunk count and SHA-256. Reads validate chunk identity, exact chunk lengths and the complete checksum. A manifest is published only after all chunks are acknowledged, and mailbox references are committed afterward.

Chunk reads and writes run in batches of up to four per blob. Reading allocates one destination buffer and copies each decoded chunk into its position, avoiding a second full-message allocation from concatenation. The service still buffers complete messages for MIME parsing; end-to-end streaming and storage-level range reads are not implemented (protocol attachment ranges still load and parse the full message). The whole encoded message is limited to 32 MiB. New deliveries and submissions limit indexed address/subject/reference headers to 128 KiB in total and subjects to 8,192 characters; original MIME is retained. Older stored messages remain readable. Mailbox quota accounting uses raw message bytes, not encrypted KV size.

## Optional S3 blobs

`coremx.blobStorage.type: "s3"` selects a dedicated endpoint/bucket/prefix and separate protected credential/encryption-key files. HTTPS is the default; explicit `allowHttpLoopback: true` also permits HTTP to localhost or a loopback IP, with DNS answers checked before connection. New raw MIME/upload blobs are compressed when beneficial, bound to their opaque blob ID and encrypted once with Central's binary AES-256-GCM envelope before upload. A catalog entry is durable before the PUT; objects use conditional create. The uploaded ciphertext is read back/decrypted/hashed before a version-2 encrypted KV manifest is published. Mailbox/outbox references are committed afterward, so failed or uncertain uploads cannot acknowledge a mailbox mutation. Unpublished objects remain catalogued for offline collection.

Version-1 KV chunk manifests remain readable alongside S3 manifests. There is no automatic migration or fallback of failed S3 reads/writes to KV. The catalog/manifest binds the S3 endpoint, bucket/prefix identity and encryption key ID; missing/changed storage configuration or unavailable retained keys reject reopening. Key files may contain a key ring (active first, previous keys retained for reads). Readers verify bounded ciphertext length, envelope authentication, blob identity, bounded decompression, original size and SHA-256. ETags are not treated as content checksums.

S3 requests use trusted TLS or explicitly enabled loopback HTTP, a bounded connection pool and per-request deadlines. Readiness checks both KV and S3 PUT/read/decrypt/delete using a single bounded health-probe key. A temporary S3 outage makes readiness fail and blob operations reject; it does not corrupt the KV journal. Offline blob collection deletes only unreferenced catalogued objects under the configured prefix, then removes KV manifests/catalog entries. Failed deletes retain tracking for retry. Bucket listing is not required by normal runtime operations.

S3 does not provide distributed mailbox transactions, a second application writer, streaming MIME parsing or faster mailbox searches. Full-message buffers and the 32 MiB limit remain. Backup/restore must cover KV, referenced S3 objects and versions, runtime configuration and all retained encryption keys as one consistent set. See [S3 deployment and qualification](deployment.md#optional-local-s3-blob-storage).

## Mailbox records and recovery

Each mailbox has one MailStore collection, `mailbox_<mailbox-id>`. Record keys are `coremx:v2:mailbox_<mailbox-id>:<kind>_<record-id>`. Kinds include messages, folders, outbox, hierarchy, sync, syncReplies, ping, cached Sync requests, search snapshots, preferences, upload references, calendar response history and PIM retry state. Wire IDs remain unchanged. A mailbox handle selects its collection before running predicates. Global domains, aliases, mailbox directory/quota records, device credentials and administration audit records remain shared. Collections are access/query boundaries, not separate encryption keys.

Experimental MAPI additionally stores mailbox-scoped `mapiNamedProperties` records. These map canonical property-set GUIDs and LIDs/string names to stable numeric IDs, through the same encrypted durable transactions. The registry has a 4,096-entry mailbox limit and is retained through checkpoint/recovery. No plaintext side index or separate metadata database is introduced. Registering a property name does not implement that property's read/write semantics.

Its `mapiObjectProperties` records hold bounded typed client metadata for folder/logon objects, independently of authoritative mail/folder fields. Supported client metadata and registered named-property values commit immediately. Per-object/mailbox limits bound this state; later changing writes collect records for removed folders. Message/PIM named-property interpretation remains separate implementation work.

`mapiAssociatedMessages` stores bounded Outlook configuration messages in the same encrypted mailbox collection, separately from ordinary mail and the outbox. Typed properties, streams and deletion markers commit at the owning message save, with revision checks and mailbox quotas. Such records cannot be submitted through SMTP. Associated-message attachment/recipient authoring and cached-mode synchronization remain separate implementation work.

Property deletion retains explicit absence markers where a provider-derived default would otherwise reappear. Validated custom-folder fields and dynamic search criteria live on the actual folder records. Empty-folder soft deletion retains bounded encrypted `mapiDeletedFolders` records; recovery and recursive content deletion remain separate work. Current permission-table reads derive the mailbox owner's rights and zero default/anonymous rights from the existing authorization model; they do not create delegation grants.

The mailbox's `mapiReplicaState/local` record reserves local ID ranges under a separate replica GUID. The counter advances through durable transactions before returning IDs, including when an acknowledgement is uncertain. It survives checkpoint/restart and fails on exhaustion. Offline import and reconciliation after restoring older replica state remain unimplemented synchronization work.

Transactions are serialized by the application worker. Each transaction writes its complete change list to `coremx:v2:journal:<sequence>`, then updates `coremx:v2:head` as its commit point, then updates the KV records and in-memory view. Journal records link to the previous record's SHA-256; the head contains the committed sequence and digest. A write error disables subsequent mutations until the store is reopened because a failed acknowledgement can still mean the write persisted. Recovery reads the committed journal from KV, verifies sequence/hash linkage and the head, and reconstructs the in-memory view and operation deduplication. It repairs only the final transaction's projections; historical records are not rewritten. Uncommitted journal tails are ignored and may be overwritten by the next transaction.

The supervisor runs one CoreMX application worker. The runtime process lock excludes another writer using the same runtime directory; it is not a distributed lock. Multiple application workers on different hosts/runtime directories must not share this namespace. No disk-store migration or legacy collection migration is performed; this layout uses the fresh `coremx:v2:` namespace.

Back up the complete encryptedkv data directory, including binlogs, binary payload files and snapshots, any configured S3 blob objects/versions, runtime configuration and required encryption keys as one recoverable set. Binlogs alone do not contain every referenced payload, especially with S3 enabled. There is no separate CoreMX mail directory to back up. Preserve the encryption keys needed to read retained data. Postfix and Rspamd spool/temp files still require encrypted volumes: those external processes do not write Central envelopes. SMTP handoff can be ambiguous across a crash after downstream acceptance; exactly-once internet delivery is not promised.

An inbound relay can protect a CoreMX outage only if it durably queues accepted mail and retries delivery. CoreMX's native SMTP listener has no independent disk spool and returns a temporary failure when its application worker is unavailable; its outbound relay setting does not provide an inbound catcher. Relay queue persistence across restart and delivery after CoreMX recovery require a separate acceptance test.

Optional startup maintenance checkpoints the current records and retry IDs into hashed encrypted pages before pruning covered journals. A separate committed blob catalog registers new blobs before their chunks are written. Offline collection removes catalogued, unreferenced blobs older than one day, including incomplete uploads. Expired upload references, sync/search caches older than 30 days, and completed/cancelled outbox records older than 30 days are pruned. Clients with expired sync state must resynchronize. Messages, calendar history and administration audit records are retained. See [deployment and maintenance](deployment.md) before enabling this option. Filtering runs in the application against metadata reconstructed from the journal; metadata/history size affects memory and restart time. Sync commits client changes, quota adjustments, snapshots and retry responses together. It returns at most 25 server changes per collection, a total encoded-response limit of 1 MiB and a 128 KiB per-email body cap; larger bodies may be fetched with ItemOperations. Transactions retain the 3 MiB/1,000-change limit.

## Portal and protocol services

The `Webmail` service and ActiveSync share MailService, CalendarService, SearchService and PolicyService. Calendar changes and notification outbox records commit together; attendees cannot change organizer-owned meeting details. Invitations are matched by UID within the mailbox and guarded by sender/organizer/attendee identity and sequence. These checks complement SMTP authentication; they do not replace DKIM/DMARC or prove a sender's cryptographic identity.

Native HTTP data commands require a final, current policy key. Changed policies invalidate old keys and wake pending requests. Full policy acknowledgement is required; partial acknowledgement is rejected. Server-side attachment/body/age limits are applied on retrieval, while device-side restrictions rely on the client's provisioning acknowledgement. Account-only wipe is available only to known 16.1 clients and revokes that device's credential after acknowledgement. Server mailbox data is retained.

The static webmail portal calls Central's passkey-authenticated API. Every mailbox operation rechecks ownership, including administrators opening messages. HTML and attachment handling are described in [webmail.md](webmail.md). All HTTP paths continue through CentralFW.

## Submission and readiness

Pending, sending and failed submissions reserve quota. A saved web draft is credited atomically when it becomes a submission. Delivery retries stop per permanently rejected recipient, or after 20 attempts/five days; users can inspect errors, retry, or cancel and restore a draft from the delivery queue. Partial SMTP acceptance records accepted recipients and automatically retries only remaining temporary/uncertain recipients. Permanent rejections remain visible for explicit intervention. Sent copies are committed after SMTP acceptance. Failed submissions retain their MIME until resolved.

Administration changes and their audit entry commit together. Owner reassignment revokes device credentials. Webmail, ActiveSync and MAPI mutations recheck mailbox ownership and device revocation at the transaction boundary. Alias and mailbox addresses share a single namespace, including disabled mailboxes.

`/healthz` returns readiness based on a cached encrypted KV write/read probe and transport verification (local worker/configuration in direct MX mode; upstream connection in relay mode), refreshed every 30 seconds. Results expire after 90 seconds. This is a dependency readiness signal; it does not prove internet delivery or client compatibility.

## Bounded MIME and indexed reads

MIME parsing, HTML-to-text extraction, HTML sanitization and message composition
use a shared bounded Node worker-thread pool. This first implementation preserves
the existing mailparser/nodemailer behaviour. It does not replace them with Rust
parsers or introduce a separate native protocol frontend. The reusable pool and
runner live in Central's `server/modules/computeWorkerPool.js` and
`computeWorkerRunner.js`; job policy and mail handling remain in CoreMX.

Each application process has up to two lazy MIME workers, 16 active/queued jobs,
a 64 MiB input-byte budget, a 96 MiB result limit and a 15-second deadline including
queue time. Threads have a 128 MiB V8 old-generation limit. ArrayBuffers and native
library allocations are outside that V8 limit; these limits are not a process RSS
cap or an OS sandbox. Overload/timeouts reject work instead of parsing inline on
the main event loop. Timed-out/crashed workers are retired; subsequent jobs start
new threads. In-flight work is not replayed. Admission/storage/delivery retries
retain their existing protocol and durable-operation contracts.

A separate worker owns an in-memory SQLite projection with indexes for mailbox,
folder, received date, unread and starred selections. Webmail page reads return
only the requested IDs; folder counts are grouped in the projection. The single
writer's committed-change events update rows and mailbox revisions. Pending
updates are bounded to 4,096 rows / 8 MiB; overflow marks the projection for rebuild.
Queries fence against committed mailbox revisions and retry changed snapshots at
most twice. Permission checks remain in the application; owner/device revocation
rejects late search results. The application prepares the worker modules and
projection before registering its HTTP worker, and shuts them down with the app.

Body search lazily extracts documents through MIME workers and uses a case-sensitive
trigram FTS5 index over normalized text to reduce candidates. Existing KQL predicates
verify candidates, including substrings, short terms, prefix wildcards, AND/OR/NOT
and property restrictions. Missing/evicted documents remain candidates and are
loaded as needed, so incomplete index coverage cannot hide messages. Documents
are keyed by immutable blob ID and bounded to 1,000 entries / 32 MiB of source JSON;
documents larger than 4 MiB are evaluated without retention. First/cold searches
still fetch and parse uncached mail. ActiveSync structured predicates retain their
compatibility evaluator and reuse extracted documents. MAPI's own tables/search
implementation is separate and is not moved into this projection.

SQLite uses memory-only main/temporary storage and a 256 MiB database-page limit;
this includes FTS structures but not all JavaScript/SQLite allocator overhead.
Searches allow four cursors and at most 250,000 candidates each. Source records,
blobs and the journal remain authoritative encrypted KV/S3 data. There is no new
plaintext disk index, second writer or persistent derived-data format. Restart or
worker replacement rebuilds metadata from the recovered store and warms body
indexes on demand. Node.js 24 with built-in SQLite/FTS5 is required.

`/healthz` includes payload-free MIME/read pool counters and the projection rebuild
flag; dependency readiness retains its existing meaning. `npm run test:mail-workers`
checks isolation, pressure, deadlines, recovery, semantic parity and revocation.
`npm run benchmark:mail-workers -- 5000 30` compares scan/sort and indexed page
reads in a local encrypted fixture. It is not SMTP, MAPI or production capacity
evidence. Sustained mixed-client load qualification remains outstanding.

## Routing and codec hot paths

Mailbox/alias/domain routing uses in-memory indexes fed by committed changes.
Lookups fetch fresh authoritative records, including enablement and owner, and
return detached copies. Disabled mailbox addresses remain reserved. The indexes
also support constant-time address/domain membership checks in administration and
Postfix socket maps. Recovery rebuilds them from the recovered encrypted store;
they add neither a writer nor a persistent index format.

RTF single-byte decoding reuses bounded codepage tables (Windows-1250 through
1258). MAPI writes small fields into buffer blocks instead of allocating/copying
a buffer per scalar; large inputs and returned frames retain ownership isolation.
WBXML reuses immutable token bytes, precomputed reverse code-page tables and a
fatal UTF-8 decoder. Existing wire bounds and malformed-input handling remain in
effect. These changes run in Node and require no new Rust compute role or binary.

`npm run test:hot-paths` covers routing lifecycle/recovery, codepage mappings and
binary compatibility. `npm run benchmark:hot-paths` runs local synthetic fixtures;
an optional directory argument compares codec source snapshots saved before a
change. No deployment is contacted and no internet mail is sent.

On Node 24.16.0/ARM64, 20-round local median comparisons recorded 26.12 → 0.52 ms
for 200 alias lookups with 5,000 aliases/mailboxes, 18.29 → 2.01 ms for a 50 KiB
RTF fixture, 1.63 → 0.60 ms for 1,000 MAPI rows, and 4.67 → 2.35 / 2.06 → 1.38 ms
for encoding/decoding a 50 KiB WBXML fixture. These are component measurements,
not production throughput or client acceptance evidence.

## Current release gate

The composition, shared Central extensions, encrypted store, webmail portal and expanded ActiveSync implementation are built and tested. This is **not yet a certified production Exchange replacement**. `coremx.experimentalActiveSync` and `coremx.experimentalMAPI` default to false. The [MAPI matrix](mapi.md) identifies its narrower supported subset. Enabling it advertises 14.1, 16.0 and 16.1. The [compatibility matrix](conformance.md) records supported behavior, optional extensions that return errors, resource limits and physical-device acceptance work.
