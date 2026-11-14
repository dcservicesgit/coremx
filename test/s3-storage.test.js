'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { MailStore } = require('../server/coremx/store');
const { MailService } = require('../server/coremx/mail');
const { createBlobStorage } = require('../server/coremx/s3-blobs');
const { startHealth } = require('../server/coremx/health');
const manifestKey = id => 'coremx:v2:blobs:' + id + ':manifest';

test('encrypted S3 blobs, mixed recovery, failures and cleanup', { timeout: 180000 }, async t => {
    const f = await require('./helpers/s3')(t);
    const kv = require('./helpers/kv')();
    const directory = await fs.mkdtemp(path.resolve('.cache/s3-store-'));
    let store;
    const open = async (config = f.config) => {
        const next = new MailStore({ runDirectory: directory, kv, blobStorage: await createBlobStorage(config) });
        await next.open(); store = next; return store;
    };
    t.after(async () => { await store?.close(); await fs.rm(directory, { recursive: true, force: true }); });
    let legacy, blob, other, data;
    await t.test('legacy reads coexist with encrypted binary objects and survive checkpoint/reopen', async () => {
        await open();
        await store.close(); await open({ type: 'kv' });
        legacy = await store.putBlob(Buffer.from('legacy retained'));
        await store.transaction('keep-legacy', () => [{ collection: 'testRecords', id: 'legacy', value: { blob: legacy } }]);
        await store.close(); await open();
        data = Buffer.concat([Buffer.from('PRIVATE-S3-MAIL-MARKER'), crypto.randomBytes(700000)]);
        blob = await store.putBlob(data); other = await store.putBlob(Buffer.from('other'));
        await store.transaction('keep-s3', () => [{ collection: 'testRecords', id: 's3', value: { files: [{ blob }] } }]);
        const manifest = await kv.get(manifestKey(blob));
        assert.equal(manifest.version, 2); assert.equal(manifest.backend, 's3');
        assert.equal(await kv.get('coremx:v2:blobs:' + blob + ':chunk:0'), null);
        const raw = (await f.client.request('GET', store.blobStorage.objectPath(blob))).buffer;
        assert.equal(raw.includes(Buffer.from('PRIVATE-S3-MAIL-MARKER')), false);
        assert.ok(raw.subarray(0,4).equals(Buffer.from('CEV2')));
        assert.deepEqual(await store.getBlob(blob), data);
        await assert.rejects(store.blobStorage.put(blob, Buffer.from('overwrite')), error => error.statusCode === 412);
        assert.deepEqual(await store.getBlob(blob), data);
        await store.checkpoint(); await store.close(); await open();
        assert.deepEqual(await store.getBlob(blob), data);
        assert.equal((await store.getBlob(legacy)).toString(), 'legacy retained');
        assert.equal((await store.getBlob(await store.putBlob(Buffer.alloc(0)))).length, 0);
        const repetitive = Buffer.alloc(65536, 65), compressed = await store.putBlob(repetitive);
        assert.ok((await kv.get(manifestKey(compressed))).encryptedSize < repetitive.length / 4);
        assert.deepEqual(await store.getBlob(compressed), repetitive);
    });
    await t.test('tampering, truncation and swapping authenticated blobs fail closed', async () => {
        const objectPath = store.blobStorage.objectPath(blob);
        const raw = (await f.client.request('GET', objectPath)).buffer;
        const bad = Buffer.from(raw); bad[bad.length - 1] ^= 1;
        await f.client.request('PUT', objectPath, {}, bad);
        await assert.rejects(store.getBlob(blob));
        // A same-length, correctly authenticated envelope for a different ID must not substitute.
        const substitution = crypto.randomUUID();
        await store.blobStorage.put(substitution, data);
        const alternate = (await f.client.request('GET', store.blobStorage.objectPath(substitution))).buffer;
        await f.client.request('PUT', objectPath, {}, alternate);
        await assert.rejects(store.getBlob(blob), /identity mismatch/);
        await f.client.request('PUT', objectPath, {}, raw.subarray(0, raw.length - 1));
        await assert.rejects(store.getBlob(blob), /length mismatch/);
        await f.client.request('PUT', objectPath, {}, raw);
        f.faults.oversize = raw.length + 1;
        await assert.rejects(store.getBlob(blob), /size limit/); delete f.faults.oversize;
        assert.deepEqual(await store.getBlob(blob), data);
    });
    await t.test('failed uploads and lost PUT acknowledgement never publish a mailbox mutation', async () => {
        await store.transaction('domain', () => [{ collection: 'domains', id: 'example', value: { name: 'example.test' } }]);
        const mail = new MailService(store), box = await mail.createMailbox({ email: 'test@example.test', owner: 'test' });
        const bytes = Buffer.from('From: sender@example.test\r\nTo: test@example.test\r\nSubject: failed S3 write\r\n\r\nbody\r\n');
        for (const fault of ['PUT','GET','dropPut']) {
            if (fault === 'dropPut') f.faults.dropPut = true; else f.faults.fail = fault;
            await assert.rejects(mail.deliver({ recipient: box.email, deliveryId: crypto.randomUUID(), bytes }));
            delete f.faults.dropPut; delete f.faults.fail;
            assert.equal(store.forMailbox(box.id).list('messages').length, 0);
            assert.equal(store.forMailbox(box.id).list('quarantine').length, 0);
            assert.equal(store.get('mailboxes', box.id).usedBytes, 0);
            assert.equal(store.failed, false, 'S3 outages do not corrupt the KV journal');
        }
        const durable = kv.setDurable.bind(kv);
        kv.setDurable = async (key, value) => {
            await durable(key, value);
            if (key.endsWith(':manifest')) throw new Error('S3 manifest acknowledgement lost');
        };
        try { await assert.rejects(mail.deliver({ recipient: box.email, deliveryId: crypto.randomUUID(), bytes }), /acknowledgement lost/); }
        finally { kv.setDurable = durable; }
        assert.equal(store.forMailbox(box.id).list('messages').length, 0);
        assert.equal(store.get('mailboxes', box.id).usedBytes, 0);
    });
    await t.test('readiness rejects S3 outage and recovers; request deadlines cancel hung reads', async () => {
        const mail = { store };
        const health = startHealth(mail, { verify: async () => true }, 3600000);
        try {
            await health.check(); assert.equal(mail.health.ready, true);
            f.faults.fail = 'GET'; await health.check(); assert.equal(mail.health.storage, false); assert.equal(mail.health.ready, false);
            delete f.faults.fail; await health.check(); assert.equal(mail.health.ready, true);
        } finally { health.close(); }
        const backend = await createBlobStorage({ ...f.config, timeoutMs: 150 });
        f.faults.hang = 'GET';
        const start = Date.now();
        await assert.rejects(backend.get(blob, await kv.get(manifestKey(blob))));
        assert.ok(Date.now() - start < 2000);
        delete f.faults.hang; backend.close();
    });
    await t.test('mail send/retry and attachment readback use S3 blobs with KV mailbox state', async () => {
        const mail = new MailService(store), box = mail.mailbox('test@example.test');
        const { Webmail } = require('../server/coremx/webmail');
        const web = new Webmail(mail, { mailbox: box, device: { id: 'web:test' } });
        const attachment = Buffer.from('Private S3 attachment');
        const upload = await web.upload({ index: 0, filename: 's3.txt', contentType: 'text/plain', base64: attachment.toString('base64') });
        const data = { clientId: 's3-send', subject: 'S3 mail workflow', text: 'Body through S3', to: 'recipient@example.test', attachments: [{ upload: upload.id }] };
        await web.send(data); await web.send(data);
        const sent = [];
        await mail.flushOutbox({ sendMail: async message => { sent.push(message.raw); return { accepted: ['recipient@example.test'], rejected: [] }; } });
        assert.equal(sent.length, 1);
        const folder = (await web.overview()).folders.find(f => f.type === 5);
        const items = (await web.list({ folder: folder.id })).items;
        assert.equal(items.length, 1);
        assert.equal((await web.read({ id: items[0].id, peek: true })).text.trim(), data.text);
        assert.deepEqual(Buffer.from((await web.attachment({ id: items[0].id, index: 0 })).base64, 'base64'), attachment);
        const record = store.forMailbox(box.id).get('messages', items[0].id);
        assert.equal((await kv.get(manifestKey(record.blob))).version, 2);
    });
    await t.test('wrong location/key, disabled backend and untrusted TLS cannot silently fall back', async () => {
        await store.close();
        await assert.rejects(open({ type: 'kv' }), /configuration required/);
        await assert.rejects(open({ ...f.config, prefix: 'different/prefix/' }), /does not match/);
        const previous = await fs.readFile(f.config.encryptionKeyFile);
        await fs.writeFile(f.config.encryptionKeyFile, JSON.stringify({ key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' }));
        await assert.rejects(open(), /does not match/);
        await fs.writeFile(f.config.encryptionKeyFile, previous);
        await open();
        if (!f.plaintext) {
            const untrusted = await createBlobStorage({ ...f.config, caFile: undefined });
            await assert.rejects(untrusted.get(blob, await kv.get(manifestKey(blob)))); untrusted.close();
        }
        await assert.rejects(createBlobStorage({ ...f.config, endpoint: 'http://127.0.0.1:9000', allowHttpLoopback: false }), /HTTPS/);
        await assert.rejects(createBlobStorage({ ...f.config, endpoint: 'http://192.168.11.198:9000', allowHttpLoopback: true }), /HTTPS/);
        if (f.plaintext) {
            const local = await createBlobStorage({ ...f.config, endpoint: f.config.endpoint.replace('127.0.0.1', 'localhost') });
            try { await local.verify(); } finally { local.close(); }
        }
        await assert.rejects(createBlobStorage({ ...f.config, prefix: '../' }), /dedicated prefix/);
    });
    await t.test('key rotation retains reads using previous keys', async () => {
        await store.close();
        const next = { key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' };
        await fs.writeFile(f.config.encryptionKeyFile, JSON.stringify([next, f.key]));
        await open();
        assert.deepEqual(await store.getBlob(blob), data);
        const rotated = await store.putBlob(Buffer.from('rotated key'));
        assert.equal((await kv.get(manifestKey(rotated))).keyId, store.blobStorage.keyId);
        assert.notEqual((await kv.get(manifestKey(blob))).keyId, store.blobStorage.keyId);
        assert.equal((await store.getBlob(rotated)).toString(), 'rotated key');
    });
    await t.test('offline collection retains nested live references and retries failed deletions', async () => {
        const orphan = await store.putBlob(Buffer.from('orphan'));
        f.faults.fail = 'DELETE';
        await assert.rejects(store.collectBlobs({ before: Date.now() + 1000 }));
        assert.ok(store.blobCatalog.has(orphan)); delete f.faults.fail;
        await store.collectBlobs({ before: Date.now() + 1000 });
        assert.equal(store.blobCatalog.has(orphan), false);
        await assert.rejects(store.getBlob(orphan), /manifest/);
        assert.deepEqual(await store.getBlob(blob), data);
        assert.equal((await store.getBlob(legacy)).toString(), 'legacy retained');
        await store.checkpoint(); await store.close(); await open();
        assert.deepEqual(await store.getBlob(blob), data);
        if (f.live) {
            f.restart();
            let recovered = false, lastError;
            for (let attempt = 0; attempt < 250; attempt++) {
                try { assert.deepEqual(await store.getBlob(blob), data); recovered = true; break; }
                catch (error) { lastError = error.message; await new Promise(resolve => setTimeout(resolve, 200)); }
            }
            assert.equal(recovered, true, 'Real S3 backend restart retains acknowledged data: ' + (lastError || ''));
        }
    });
    if (process.env.RUN_COREMX_S3_PROXMOX === '1') {
        assert.equal(f.live, true, 'Real-datastore campaign requires the real S3 backend');
        await t.test('real Proxmox datastore SIGKILL and cold restore retain S3 blobs', { timeout: 180000 }, async () => {
            await require('../scripts/lab/s3-kv-smoke.cjs')(f);
        });
    }
});
