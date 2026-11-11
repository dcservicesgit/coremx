'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EncryptedKV = require('../server/coremx/central')('modules/encryptedkv');
class Transport extends EncryptedKV {
    constructor() {
        super({ connector: false, gek: { key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' } });
        this.requests = [];
        this.backend = new Map();
    }
    _ensureWSClient() {}
    _initReadPool() {}
    _getReadSocketState() { return null; }
    async _wsClientRequest(request) {
        this.requests.push(request);
        if (request.action === 'get') return this.backend.get(request.key) ?? null;
        this.backend.set(request.key, request.value);
    }
}
test('durable encrypted writes preserve confidential values and leave ordinary cache writes unchanged', async () => {
    const kv = new Transport();
    try {
        for (const value of [{ subject: 'private' }, true, false, null]) {
            await kv.setDurable('coremx:v2:private', value);
            const request = kv.requests.at(-1);
            assert.equal(request.action, 'setDurable');
            assert.equal(request.index, false);
            assert.notEqual(request.key, 'coremx:v2:private');
            assert.match(request.value, /^ce2\./);
            assert.deepEqual(await kv.get('coremx:v2:private'), value);
        }
        await kv.set('cache', { temporary: true });
        assert.equal(kv.requests.at(-1).action, 'set');
        assert.equal(kv.requests.at(-1).index, false);
    } finally { kv.close(); }
});
