'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const central = require('../server/coremx/central');
const { WebSocketServer } = central('node_modules/ws');
const { encryptBinary, decryptBinary } = central('database/encrypt');
const { NativeKV } = central('modules/ekvConnector');
const { MailStore } = require('../server/coremx/store');
const suffix = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const binary = process.env.ENCRYPTEDKV_CONNECTOR_PATH || path.resolve(`composite_server/centralfw-${suffix}-unknown-linux-musl`);

test('MailStore recovers encrypted mail through the packaged native KV connector', {
    skip: !require('node:fs').existsSync(binary) && 'Compose current Central before testing its native connector'
}, async t => {
    process.env.ENCRYPTEDKV_CONNECTOR_PATH = binary;
    const key = { key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' };
    const backend = new Map();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
    await once(server, 'listening');
    const directory = await fs.mkdtemp(path.resolve('.cache/native-store-'));
    let kv, store;
    t.after(async () => {
        await store?.close();
        kv?.close();
        for (const socket of server.clients) socket.terminate();
        await new Promise(resolve => server.close(resolve));
        await fs.rm(directory, { recursive: true, force: true });
    });
    server.on('connection', socket => socket.on('message', bytes => {
        const request = JSON.parse(decryptBinary(bytes, key));
        let value = null;
        if (request.key !== '__keepalive__') {
            if (request.action === 'get') value = backend.get(request.key) ?? null;
            else if (request.action === 'setDurable') {
                assert.equal(request.index, false);
                assert.match(request.value, /^ce2\./);
                backend.set(request.key, request.value); value = true;
            }
            else if (request.action === 'del') { backend.delete(request.key); value = true; }
            else throw new Error('Unexpected native KV operation: ' + request.action);
        }
        socket.send(encryptBinary(JSON.stringify({ messageid: request.messageid, status: 'ok', value }), key));
    }));
    kv = new NativeKV({ url: `ws://127.0.0.1:${server.address().port}`, gek: key, ekvkey: key, readPoolSize: 0 });
    const deadline = Date.now() + 6000;
    while (!kv.wsClientReady) {
        if (Date.now() > deadline) throw new Error('Native KV connector failed admission');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    store = await new MailStore({ runDirectory: directory, kv }).open();
    const bytes = crypto.randomBytes(700000);
    const blob = await store.putBlob(bytes);
    await store.transaction('native-op', () => [{ collection: 'messages', id: 'message', value: { blob, subject: 'native private subject' } }]);
    await store.close();
    store = await new MailStore({ runDirectory: directory, kv }).open();
    assert.equal(store.get('messages', 'message').subject, 'native private subject');
    assert.deepEqual(await store.getBlob(blob), bytes);
    await store.transaction('native-op', () => { throw new Error('Recovered operation must deduplicate'); });
    await store.checkpoint();
    await store.close();
    store = await new MailStore({ runDirectory: directory, kv }).open();
    assert.deepEqual(await store.getBlob(blob), bytes);
    assert.equal(store.get('messages', 'message').subject, 'native private subject');
    for (const [key, value] of backend) {
        assert.equal(key.includes('coremx'), false);
        assert.equal(String(value).includes('native private subject'), false);
    }
});
