'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const CHUNK = 256 * 1024;
const LIMIT = 32 * 1024 * 1024;
const IO_CONCURRENCY = 4;
const PREFIX = 'coremx:v2:';
const HEAD = PREFIX + 'head';
const journalKey = (sequence) => PREFIX + 'journal:' + sequence;
const blobKey = (blob, part) => PREFIX + 'blobs:' + blob + ':' + part;
const MAILBOX_KINDS = new Set([
    'quarantine',
    'senderRules',
    'folders',
    'messages',
    'outbox',
    'hierarchy',
    'sync',
    'syncReplies',
    'ping',
    'pimOperations',
    'clientState',
    'searches',
    'preferences',
    'uploads',
    'calendarHistory',
    'mapiNamedProperties',
    'mapiObjectProperties',
    'mapiReplicaState',
    'mapiDeletedFolders',
    'mapiAssociatedMessages',
    'mapiDeletedMessages'
]);
const id = () => crypto.randomUUID();
const digest = (b) => crypto.createHash('sha256').update(b).digest('hex');
function validId(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
        throw new Error('Invalid object identifier');
    return value;
}
// One physical collection per mailbox. Logical record types share that collection,
// never a global message list. IDs remain unchanged on the wire.
class MailboxCollection {
    constructor(store, mailbox) {
        this.store = store;
        this.mailbox = validId(mailbox);
        this.collection = validId('mailbox_' + mailbox);
    }
    unpack(value) {
        if (!value) return null;
        const { kind, recordId, ...record } = value;
        return { ...record, id: recordId };
    }
    get(kind, id) {
        if (MAILBOX_KINDS.has(kind)) return this.unpack(this.store.get(this.collection, `${kind}_${id}`));
        const record = this.store.get(kind, id);
        if (kind === 'mailboxes' && id === this.mailbox) return record;
        if (kind === 'devices' && record?.mailbox === this.mailbox) return record;
        throw new Error('Record outside mailbox collection');
    }
    list(kind, predicate = () => true) {
        if (!MAILBOX_KINDS.has(kind)) throw new Error('Mailbox record type required');
        return this.store
            .list(this.collection, (record) => record.kind === kind)
            .map((record) => this.unpack(record))
            .filter(predicate);
    }
    change({ collection: kind, id, value, ...rest }) {
        if (!MAILBOX_KINDS.has(kind)) {
            if (kind !== 'mailboxes' && kind !== 'devices')
                throw new Error('Record outside mailbox collection');
            if (
                kind === 'mailboxes'
                    ? id !== this.mailbox
                    : (value?.mailbox || this.store.get(kind, id)?.mailbox) !== this.mailbox
            )
                throw new Error('Record outside mailbox collection');
            return { ...rest, collection: kind, id, value };
        }
        validId(id);
        if (value?.mailbox && value.mailbox !== this.mailbox)
            throw new Error('Record outside mailbox collection');
        return {
            ...rest,
            collection: this.collection,
            id: validId(`${kind}_${id}`),
            value: value === null ? null : { ...value, kind, recordId: id, mailbox: this.mailbox }
        };
    }
    transaction(operation, build) {
        return this.store.transaction(operation, async () =>
            (await build(this)).map((change) => this.change(change))
        );
    }
}
// Wait for the whole batch before propagating a failure, so no writes outlive it.
async function batch(count, work) {
    for (let start = 0; start < count; start += IO_CONCURRENCY) {
        const results = await Promise.allSettled(
            Array.from({ length: Math.min(IO_CONCURRENCY, count - start) }, (_, offset) =>
                work(start + offset)
            )
        );
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
    }
}
class MailStore extends EventEmitter {
    constructor({ runDirectory, kv, blobStorage = null }) {
        super();
        if (!kv || typeof kv.get !== 'function' || typeof kv.setDurable !== 'function' || kv.ekvserver)
            throw new Error('CoreMX requires an encryptedkv client with setDurable');
        this.runDirectory = path.resolve(runDirectory);
        this.kv = kv;
        this.blobStorage = blobStorage;
        this.records = new Map();
        this.operations = new Map();
        this.operationTimes = new Map();
        this.blobCatalog = new Map();
        this.blobSequence = 0;
        this.catalogTail = Promise.resolve();
        this.sequence = 0;
        this.previous = '';
        this.tail = Promise.resolve();
        this.blobWrites = new Set();
        this.failed = false;
        this.closing = false;
        this.context = new AsyncLocalStorage();
    }
    async open() {
        // Only process coordination lives here; authoritative records remain in encryptedkv.
        // The deployment runs one application worker against this KV namespace.
        await fs.mkdir(this.runDirectory, { recursive: true, mode: 0o700 });
        this.lockPath = path.join(this.runDirectory, 'coremx-writer.lock');
        try {
            this.lock = await fs.open(this.lockPath, 'wx', 0o600);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const pid = Number(await fs.readFile(this.lockPath, 'utf8'));
            if (!Number.isSafeInteger(pid) || pid <= 1)
                throw new Error('Invalid writer lock; operator inspection required');
            try {
                process.kill(pid, 0);
                throw new Error('Mailbox writer already running');
            } catch (e) {
                if (e.code !== 'ESRCH') throw e;
            }
            await fs.unlink(this.lockPath);
            this.lock = await fs.open(this.lockPath, 'wx', 0o600);
        }
        try {
            await this.lock.writeFile(String(process.pid));
            const head = await this.kv.get(HEAD);
            if (
                head !== null &&
                head !== undefined &&
                (head.version !== 1 ||
                    !Number.isSafeInteger(head.sequence) ||
                    head.sequence < 1 ||
                    typeof head.digest !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(head.digest))
            )
                throw new Error('Invalid journal head');
            await require('./checkpoint').load(this, head);
            let last;
            for (let sequence = this.sequence + 1; sequence <= (head?.sequence || 0); sequence++) {
                const record = await this.kv.get(journalKey(sequence));
                if (!record) throw new Error('Journal was truncated');
                this.validateRecord(record);
                if (record.sequence !== sequence || record.previous !== this.previous)
                    throw new Error('Journal integrity failure');
                // Replay only into memory. Historical KV projections need no rewrites.
                await this.apply(record, false);
                this.previous = digest(JSON.stringify(record));
                last = record;
            }
            if (head && head.digest !== this.previous) throw new Error('Journal head integrity failure');
            // Only the final committed transaction can have an incomplete projection.
            if (last) await this.apply(last);
            await require('./blob-catalog').load(this);
            for (const info of this.blobCatalog.values()) {
                if (info.backend === 's3') this.requireS3(info);
                else if (info.backend) throw new Error('Unknown blob catalog backend');
            }
            await require('./checkpoint').cleanup(this);
        } catch (error) {
            await this.close();
            throw error;
        }
        return this;
    }
    get(collection, key) {
        return structuredClone(this.records.get(collection)?.get(key) ?? null);
    }
    forMailbox(mailbox) {
        return new MailboxCollection(this, mailbox);
    }
    list(collection, predicate = () => true) {
        return [...(this.records.get(collection)?.values() || [])]
            .filter(predicate)
            .map((v) => structuredClone(v));
    }
    validateRecord(record) {
        if (
            record.version !== 1 ||
            !Number.isSafeInteger(record.sequence) ||
            record.sequence < 1 ||
            typeof record.operation !== 'string' ||
            !record.operation ||
            record.operation.length > 512 ||
            !Array.isArray(record.changes) ||
            record.changes.length > 1000
        )
            throw new Error('Invalid transaction');
        if (Buffer.byteLength(JSON.stringify(record)) > 3 * 1024 * 1024)
            throw new Error('Transaction too large');
        for (const change of record.changes) {
            validId(change.collection);
            validId(change.id);
            if (
                change.preserveRevision !== undefined ||
                (change.value !== null &&
                    (!change.value || typeof change.value !== 'object' || Array.isArray(change.value)))
            )
                throw new Error('Invalid record value');
        }
        require('./mapi-change-tracking').check(record);
    }
    async apply(record, project = true) {
        for (const [index,change] of record.changes.entries()) {
            if (!this.records.has(change.collection)) this.records.set(change.collection, new Map());
            const value =
                change.value === null
                    ? null
                    : require('./mapi-change-tracking').project({ ...change.value, id: change.id, revision: record.sequence, recordedAt: record.at },this.get(change.collection,change.id),record,index,change.collection);
            if (project) {
                const key = `${PREFIX}${change.collection}:${change.id}`;
                if (value === null) await this.kv.del(key);
                else await this.kv.setDurable(key, value);
            }
            if (value === null) this.records.get(change.collection).delete(change.id);
            else this.records.get(change.collection).set(change.id, value);
        }
        this.sequence = record.sequence;
        this.operations.set(record.operation, record.sequence);
        this.operationTimes.set(record.operation, record.at);
    }
    transaction(operation, build) {
        if (this.closing) return Promise.reject(new Error('Mailbox writer unavailable'));
        if (typeof operation !== 'string' || !operation || operation.length > 512)
            return Promise.reject(new Error('Invalid operation id'));
        const pending = this.tail.then(async () => {
            if (this.failed || !this.lock) throw new Error('Mailbox writer unavailable');
            const context = this.context.getStore();
            if (context?.auth) {
                const auth = context.auth,
                    box = this.get('mailboxes', auth.mailbox.id);
                if (!box?.enabled || box.owner !== auth.mailbox.owner) throw new Error('Mailbox unavailable');
                if (!auth.device.id.startsWith('web:')) {
                    const device = this.get('devices', auth.device.id);
                    if (
                        !device ||
                        device.revoked ||
                        device.mailbox !== box.id ||
                        device.wipe?.status === 'pending'
                    )
                        throw new Error('Device unavailable');
                }
            }
            if (this.operations.has(operation)) return this.operations.get(operation);
            const changes = await build(this);
            if (context?.audit && changes.length)
                changes.push({
                    collection: 'audit',
                    id: id(),
                    value: { ...context.audit, at: new Date().toISOString() }
                });
            const record = {
                version: 1,
                sequence: this.sequence + 1,
                previous: this.previous,
                operation,
                at: new Date().toISOString(),
                changes
            };
            this.validateRecord(record);
            // Snapshot JSON exactly as encryptedkv serializes it, before any async writes.
            const serialized = JSON.stringify(record);
            const committed = JSON.parse(serialized);
            const hash = digest(serialized);
            const previous = committed.changes.map(change => this.get(change.collection,change.id));
            try {
                await this.kv.setDurable(journalKey(record.sequence), committed);
                // The head is the commit point. Uncommitted journal tails are ignored on restart.
                await this.kv.setDurable(HEAD, { version: 1, sequence: record.sequence, digest: hash });
                await this.apply(committed);
                this.previous = hash;
            } catch (error) {
                // A failed acknowledgement may still have persisted. Reopen before retrying.
                this.failed = true;
                this.emit('unavailable');
                throw error;
            }
            this.emit('change', committed, previous);
            return record.sequence;
        });
        this.tail = pending.catch(() => {});
        return pending;
    }
    withContext(context, work) {
        return this.context.run({ ...this.context.getStore(), ...context }, work);
    }
    putBlob(bytes) {
        if (this.failed || !this.lock || this.closing)
            return Promise.reject(new Error('Mailbox writer unavailable'));
        if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT)
            return Promise.reject(new Error('Message size limit'));
        const pending = this.writeBlob(bytes);
        this.blobWrites.add(pending);
        return pending.finally(() => this.blobWrites.delete(pending));
    }
    async writeBlob(bytes) {
        const blobId = id();
        const chunks = Math.ceil(bytes.length / CHUNK);
        const sha256 = digest(bytes);
        if (this.blobStorage) {
            const location = { backend: 's3', storeId: this.blobStorage.id, keyId: this.blobStorage.keyId };
            await require('./blob-catalog').change(this, blobId, {
                ...location, chunks: 0, size: bytes.length, createdAt: new Date().toISOString()
            });
            const uploaded = await this.blobStorage.put(blobId, bytes);
            // Verify the encrypted object before publishing a reference or acknowledging mail.
            const readback = await this.blobStorage.get(blobId, uploaded);
            if (readback.length !== bytes.length || digest(readback) !== sha256) throw new Error('S3 upload integrity failure');
            await this.kv.setDurable(blobKey(blobId, 'manifest'), {
                version: 2, blobId, ...location, ...uploaded, size: bytes.length, sha256
            });
            return blobId;
        }
        // Register before writing any chunks so crashes and rejected uploads can be collected.
        await require('./blob-catalog').change(this, blobId, {
            chunks,
            size: bytes.length,
            createdAt: new Date().toISOString()
        });
        // Base64 preserves binary through KV's JSON API; KV handles compression/encryption once.
        await batch(chunks, (index) =>
            this.kv.setDurable(blobKey(blobId, `chunk:${index}`), {
                version: 1,
                blobId,
                index,
                data: bytes.subarray(index * CHUNK, (index + 1) * CHUNK).toString('base64')
            })
        );
        // Publish only after every chunk has been acknowledged.
        await this.kv.setDurable(blobKey(blobId, 'manifest'), {
            version: 1,
            blobId,
            chunks,
            size: bytes.length,
            sha256
        });
        return blobId;
    }
    async getBlob(blobId) {
        validId(blobId);
        const manifest = await this.kv.get(blobKey(blobId, 'manifest'));
        if (manifest?.version === 2) {
            if (manifest.backend !== 's3' || manifest.blobId !== blobId ||
                !Number.isSafeInteger(manifest.size) || manifest.size < 0 || manifest.size > LIMIT ||
                typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256))
                throw new Error('Invalid S3 blob manifest');
            const bytes = await this.requireS3(manifest).get(blobId, manifest);
            if (bytes.length !== manifest.size || digest(bytes) !== manifest.sha256) throw new Error('S3 blob integrity failure');
            return bytes;
        }
        if (
            !manifest ||
            manifest.version !== 1 ||
            manifest.blobId !== blobId ||
            !Number.isSafeInteger(manifest.size) ||
            manifest.size < 0 ||
            manifest.size > LIMIT ||
            manifest.chunks !== Math.ceil(manifest.size / CHUNK) ||
            typeof manifest.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(manifest.sha256)
        )
            throw new Error('Invalid blob manifest');
        // One output allocation, plus at most four decoded chunks, instead of concatenating all chunks.
        const bytes = Buffer.allocUnsafe(manifest.size);
        await batch(manifest.chunks, async (index) => {
            const item = await this.kv.get(blobKey(blobId, `chunk:${index}`));
            if (
                !item ||
                item.version !== 1 ||
                item.blobId !== blobId ||
                item.index !== index ||
                typeof item.data !== 'string'
            )
                throw new Error('Blob chunk identity mismatch');
            const expected = Math.min(CHUNK, manifest.size - index * CHUNK);
            if (item.data.length !== Math.ceil(expected / 3) * 4) throw new Error('Invalid blob chunk');
            const chunk = Buffer.from(item.data, 'base64');
            if (chunk.length !== expected || chunk.toString('base64') !== item.data)
                throw new Error('Invalid blob chunk');
            chunk.copy(bytes, index * CHUNK);
        });
        if (digest(bytes) !== manifest.sha256) throw new Error('Blob integrity failure');
        return bytes;
    }
    requireS3(info) {
        if (!this.blobStorage || this.blobStorage.type !== 's3') throw new Error('S3 blob storage configuration required');
        this.blobStorage.assertLocation(info);
        return this.blobStorage;
    }
    async verifyBlobStorage() { await this.blobStorage?.verify(); }
    async close() {
        this.closing = true;
        this.emit('closing');
        await this.tail;
        await Promise.allSettled([...this.blobWrites]);
        this.blobStorage?.close();
        if (this.lock) {
            await this.lock.close();
            this.lock = null;
            await fs.unlink(this.lockPath);
        }
    }
    checkpoint() {
        if (this.closing) return Promise.reject(new Error('Mailbox writer unavailable'));
        const pending = this.tail.then(async () => {
            if (this.failed || !this.lock) throw new Error('Mailbox writer unavailable');
            try {
                return await require('./blob-catalog').serialize(this, () =>
                    require('./checkpoint').save(this)
                );
            } catch (error) {
                this.failed = true;
                this.emit('unavailable');
                throw error;
            }
        });
        this.tail = pending.catch(() => {});
        return pending;
    }
    async collectBlobs({ before = Date.now() - 86400000 } = {}) {
        if (this.failed || !this.lock || this.closing) throw new Error('Mailbox writer unavailable');
        // Run during startup/offline maintenance, before exposing any request handlers.
        if (this.blobWrites.size || this.serving)
            throw new Error('Blob collection requires offline maintenance');
        const referenced = new Set();
        const visit = (value) => {
            if (!value || typeof value !== 'object') return;
            if (typeof value.blob === 'string') referenced.add(value.blob);
            for (const child of Object.values(value)) visit(child);
        };
        for (const [collection, records] of this.records) {
            for (const record of records.values()) visit(record);
        }
        let deleted = 0;
        for (const [blobId, info] of this.blobCatalog) {
            if (Date.parse(info.createdAt) >= before || referenced.has(blobId)) continue;
            const blob = { ...info, id: blobId };
            if (blob.backend === 's3') await this.requireS3(blob).delete(blob.id, blob);
            for (let index = 0; index < blob.chunks; index++)
                await this.kv.del(blobKey(blob.id, 'chunk:' + index));
            await this.kv.del(blobKey(blob.id, 'manifest'));
            await require('./blob-catalog').change(this, blob.id, null);
            deleted++;
        }
        return { deleted };
    }
    async pruneRecords(now = Date.now()) {
        if (this.failed || !this.lock || this.closing) throw new Error('Mailbox writer unavailable');
        if (this.serving || this.blobWrites.size)
            throw new Error('Record pruning requires offline maintenance');
        const cacheKinds = new Set(['sync', 'syncReplies', 'hierarchy', 'searches', 'pimOperations']);
        const changes = [];
        for (const [collection, records] of this.records)
            for (const item of records.values()) {
                const age = now - Date.parse(item.recordedAt);
                if (
                    (item.kind === 'uploads' && item.expires < now) ||
                    (age > 30 * 86400000 &&
                        (cacheKinds.has(item.kind) ||
                            (item.kind === 'outbox' && ['queued', 'cancelled'].includes(item.status))))
                )
                    changes.push({ collection, id: item.id, value: null });
            }
        for (let i = 0; i < changes.length; i += 500)
            await this.transaction('prune:' + id(), () => changes.slice(i, i + 500));
        return { deleted: changes.length };
    }
}
module.exports = { MailStore, validId, LIMIT };
