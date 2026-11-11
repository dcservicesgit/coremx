'use strict';
const crypto = require('node:crypto');
const PREFIX = 'coremx:v2:';
const POINTER = PREFIX + 'checkpoint';
const PENDING = PREFIX + 'checkpointPending';
const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (id, index) => `${PREFIX}checkpoints:${id}:${index}`;
const valid = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
// A checkpoint is published only after all its pages are durable. The journal head
// remains the transaction commit point; its digest anchors the checkpoint boundary.
async function load(store, head) {
    const pointer = await store.kv.get(POINTER);
    if (!pointer) return;
    if (
        pointer.version !== 1 ||
        !valid(pointer.id) ||
        !Array.isArray(pointer.pages) ||
        pointer.pages.length > 100000 ||
        !Number.isSafeInteger(pointer.sequence) ||
        pointer.sequence < 1 ||
        pointer.sequence > (head?.sequence || 0) ||
        !/^[a-f0-9]{64}$/.test(pointer.digest)
    )
        throw new Error('Invalid checkpoint');
    for (let index = 0; index < pointer.pages.length; index++) {
        const page = await store.kv.get(key(pointer.id, index));
        if (!page || page.id !== pointer.id || page.index !== index || hash(page) !== pointer.pages[index])
            throw new Error('Checkpoint integrity failure');
        for (const item of page.entries) {
            if (item.type === 'record') {
                if (
                    !valid(item.collection) ||
                    !valid(item.value?.id) ||
                    !Number.isSafeInteger(item.value.revision) ||
                    item.value.revision > pointer.sequence
                )
                    throw new Error('Invalid checkpoint record');
                if (!store.records.has(item.collection)) store.records.set(item.collection, new Map());
                const collection = store.records.get(item.collection);
                if (collection.has(item.value.id)) throw new Error('Duplicate checkpoint record');
                collection.set(item.value.id, item.value);
            } else if (item.type === 'operation') {
                if (
                    typeof item.operation !== 'string' ||
                    !Number.isSafeInteger(item.sequence) ||
                    item.sequence > pointer.sequence
                )
                    throw new Error('Invalid checkpoint operation');
                store.operations.set(item.operation, item.sequence);
                store.operationTimes.set(item.operation, item.at);
            } else if (item.type === 'blob') {
                if (!valid(item.id)) throw new Error('Invalid checkpoint blob');
                store.blobCatalog.set(item.id, item.value);
            } else throw new Error('Invalid checkpoint entry');
        }
    }
    store.sequence = pointer.sequence;
    store.previous = pointer.digest;
    store.checkpointInfo = pointer;
    store.blobSequence = pointer.blobSequence || 0;
    store.blobDigest = pointer.blobDigest || '';
}
async function save(store) {
    if (!store.sequence) return { sequence: 0, pages: 0 };
    const previous = store.checkpointInfo;
    const checkpoint = {
        version: 1,
        id: crypto.randomUUID(),
        sequence: store.sequence,
        digest: store.previous,
        pages: [],
        blobSequence: store.blobSequence,
        blobDigest: store.blobDigest || '',
        prunedThrough: previous?.prunedThrough || 0,
        blobsPrunedThrough: previous?.blobsPrunedThrough || 0
    };
    const pending = {
        id: checkpoint.id,
        pages: 0,
        previous: previous ? { id: previous.id, pages: previous.pages.length } : null
    };
    await store.kv.setDurable(PENDING, pending);
    let entries = [],
        size = 0;
    const flush = async () => {
        if (!entries.length) return;
        const index = checkpoint.pages.length,
            page = { id: checkpoint.id, index, entries };
        pending.pages = index + 1;
        await store.kv.setDurable(PENDING, pending);
        await store.kv.setDurable(key(checkpoint.id, index), page);
        checkpoint.pages.push(hash(page));
        entries = [];
        size = 0;
    };
    const add = async (item) => {
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (size + bytes > 512 * 1024) await flush();
        entries.push(item);
        size += bytes;
    };
    for (const [collection, records] of store.records)
        for (const value of records.values()) await add({ type: 'record', collection, value });
    for (const [id, value] of store.blobCatalog) await add({ type: 'blob', id, value });
    const cutoff = Date.now() - 30 * 86400000;
    const retained = new Map();
    for (const [operation, sequence] of store.operations) {
        const at = store.operationTimes.get(operation);
        if (!at || Date.parse(at) >= cutoff) {
            retained.set(operation, sequence);
            await add({ type: 'operation', operation, sequence, at });
        }
    }
    await flush();
    await store.kv.setDurable(POINTER, checkpoint);
    store.checkpointInfo = checkpoint;
    store.operations = retained;
    for (const operation of store.operationTimes.keys())
        if (!retained.has(operation)) store.operationTimes.delete(operation);
    // Deletion is restart-safe: recovery begins after the published checkpoint.
    // Starting at 1 also clears remnants of an interrupted earlier prune.
    for (let sequence = checkpoint.prunedThrough + 1; sequence <= checkpoint.sequence; sequence++) {
        await store.kv.del(PREFIX + 'journal:' + sequence);
        checkpoint.prunedThrough = sequence;
        if (sequence % 256 === 0) await store.kv.setDurable(POINTER, checkpoint);
    }
    for (let sequence = checkpoint.blobsPrunedThrough + 1; sequence <= checkpoint.blobSequence; sequence++) {
        await store.kv.del(PREFIX + 'blobCatalog:' + sequence);
        checkpoint.blobsPrunedThrough = sequence;
        if (sequence % 256 === 0) await store.kv.setDurable(POINTER, checkpoint);
    }
    await store.kv.setDurable(POINTER, checkpoint);
    await cleanup(store);
    return { sequence: checkpoint.sequence, pages: checkpoint.pages.length };
}
async function cleanup(store) {
    const pending = await store.kv.get(PENDING);
    if (!pending) return;
    for (const entry of [pending, pending.previous].filter(Boolean)) {
        if (!valid(entry.id) || !Number.isSafeInteger(entry.pages) || entry.pages < 0 || entry.pages > 100000)
            throw new Error('Invalid pending checkpoint');
        if (entry.id === store.checkpointInfo?.id) continue;
        for (let index = 0; index < entry.pages; index++) await store.kv.del(key(entry.id, index));
    }
    await store.kv.del(PENDING);
}
module.exports = { load, save, cleanup };
