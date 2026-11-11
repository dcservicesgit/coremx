'use strict';
const PREFIX = 'coremx:v2:blobCatalog:';
const hash = (value) =>
    require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
function serialize(store, work) {
    const pending = store.catalogTail.then(work);
    store.catalogTail = pending.catch(() => {});
    return pending;
}
async function load(store) {
    const head = await store.kv.get(PREFIX + 'head');
    if (!head) {
        if (store.blobSequence) throw new Error('Blob catalog head missing');
        return;
    }
    if (
        !Number.isSafeInteger(head.sequence) ||
        head.sequence < store.blobSequence ||
        !/^[a-f0-9]{64}$/.test(head.digest)
    )
        throw new Error('Invalid blob catalog head');
    for (let index = store.blobSequence + 1; index <= head.sequence; index++) {
        const entry = await store.kv.get(PREFIX + index);
        if (!entry || entry.sequence !== index || entry.previous !== (store.blobDigest || ''))
            throw new Error('Blob catalog integrity failure');
        apply(store, entry);
    }
    if (store.blobDigest !== head.digest) throw new Error('Blob catalog head integrity failure');
}
function apply(store, entry) {
    if (
        typeof entry.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(entry.id) ||
        (entry.value &&
            (!Number.isSafeInteger(entry.value.chunks) || entry.value.chunks < 0 || entry.value.chunks > 128))
    )
        throw new Error('Invalid blob catalog entry');
    if (entry.value) store.blobCatalog.set(entry.id, entry.value);
    else store.blobCatalog.delete(entry.id);
    store.blobSequence = entry.sequence;
    store.blobDigest = hash(entry);
}
function change(store, id, value) {
    return serialize(store, async () => {
        if (store.failed || !store.lock) throw new Error('Mailbox writer unavailable');
        const entry = { sequence: store.blobSequence + 1, previous: store.blobDigest || '', id, value };
        try {
            await store.kv.setDurable(PREFIX + entry.sequence, entry);
            await store.kv.setDurable(PREFIX + 'head', { sequence: entry.sequence, digest: hash(entry) });
            apply(store, entry);
        } catch (error) {
            store.failed = true;
            store.emit('unavailable');
            throw error;
        }
    });
}
module.exports = { serialize, load, change };
