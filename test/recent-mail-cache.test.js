const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { webcrypto } = require('node:crypto');

const shared = pathToFileURL(path.resolve(__dirname, '../../central/portal/utils/offline_handler.js')).href;
const source = fs.readFileSync(path.resolve(__dirname, '../portal/utils/recentMailCache.js'), 'utf8')
    .replace("'./offline_handler.js'", JSON.stringify(shared));
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(source + '\n//# sourceURL=coremx-recent-mail-cache.js').toString('base64'));
const items = Array.from({ length: 55 }, (_, index) => ({ id: `message-${index}`, revision: 1,
    subject: `Subject ${index}`, date: new Date(Date.now() - index * 1000).toISOString() }));
async function harness() {
    const { createRecentMailCache } = await modulePromise;
    const saved = new Map(), calls = [];
    const store = { token: 'private-token', offlineCacheEnabled: true, websocketConnected: true,
        thisdevice: { user: { eguid: 'user-a', name: 'User A' } } };
    const context = { sessiontoken: 'session-a', company: null };
    let failure, delay;
    const transport = async options => {
        calls.push(options);
        if (delay) await delay;
        if (failure) return failure;
        const data = options.data || {};
        const mailbox = data.mailbox || 'mailbox-a';
        const payload = options.handle === 'list' ? { ownedMailboxes: [{ id: 'mailbox-a', email: 'a@example.test' }] }
            : options.handle === 'mail.overview' ? { mailbox: { id: mailbox }, folders: [{ id: 'inbox', type: 2 }], preferences: {} }
            : options.handle === 'mail.list' ? { total: items.length, items: items.slice(0, data.limit || 50) }
            : options.handle === 'mail.read' ? { ...items.find(item => item.id === data.id),
                text: `Private body for ${mailbox}/${data.id}`, html: '<p>Private message</p>', attachments: [{ filename: 'attachment.pdf' }] }
            : {};
        return { status: 100, payload };
    };
    const storage = { get: async key => saved.get(key), set: async (key, value) => saved.set(key, value),
        delete: async key => saved.delete(key), clear: async () => saved.clear() };
    const make = () => createRecentMailCache({ store, request: transport, storage, cryptoApi: webcrypto,
        context: () => context, validateSession: async () => { store.offlineSession = false; } });
    const mail = make();
    const read = (id, extra = {}) => ({ handle: 'mail.read', data: { mailbox: 'mailbox-a', id, peek: true }, ...extra });
    return { mail, saved, storage, store, context, calls, make, read,
        fail: value => { failure = value; }, delay: value => { delay = value; } };
}

test('prefetch downloads the latest 50 bodies without marking mail read; encrypted cache survives reopening', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    const reads = h.calls.filter(call => call.handle === 'mail.read');
    assert.equal(reads.length, 50);
    assert.ok(reads.every(call => call.data.peek === true));
    assert.equal(h.calls.filter(call => call.handle === 'mail.mutate').length, 0);
    const stored = JSON.stringify([...h.saved]);
    assert.ok(!stored.includes('Private body'));
    assert.ok(!stored.includes('private-token'));
    assert.ok(!stored.includes('Subject 0'));
    const offline = h.make();
    h.store.websocketConnected = false;
    assert.equal(await offline.restore(), true);
    assert.equal(h.store.offlineSession, true);
    const result = await offline.request(h.read('message-0', { cacheOnly: true }));
    assert.equal(result.status, 100);
    assert.equal(result.payload.text, 'Private body for mailbox-a/message-0');
    assert.equal(result.offline.cached, true);
    assert.equal(await offline.request(h.read('message-54', { cacheOnly: true })), null);
    const before = h.calls.length;
    const deniedWrite = await offline.request({ handle: 'mail.send', data: {} });
    assert.equal(deniedWrite.status, 503);
    assert.equal(h.calls.length, before);
});

test('offline bodies are isolated by mailbox, session, company and user token', async () => {
    const h = await harness();
    await h.mail.request(h.read('message-0', { networkOnly: true }));
    const changed = [
        { ...h.read('message-0'), data: { mailbox: 'mailbox-b', id: 'message-0', peek: true }, cacheOnly: true },
        h.read('message-other', { cacheOnly: true })
    ];
    for (const options of changed) assert.equal(await h.mail.request(options), null);
    h.context.company = 'other';
    assert.equal(await h.mail.request(h.read('message-0', { cacheOnly: true })), null);
    h.context.company = null; h.context.sessiontoken = 'other';
    assert.equal(await h.mail.request(h.read('message-0', { cacheOnly: true })), null);
    h.context.sessiontoken = 'session-a'; h.store.token = 'other-token';
    assert.equal(await h.mail.request(h.read('message-0', { cacheOnly: true })), null);
});

test('sign-out cleanup fences late responses and removes bodies and startup snapshots', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    let finish;
    h.delay(new Promise(resolve => { finish = resolve; }));
    const pending = h.mail.request(h.read('message-52', { networkOnly: true }));
    await new Promise(resolve => setImmediate(resolve));
    await h.mail.clear();
    finish();
    await assert.rejects(pending, /Account changed|Session needs validation/);
    assert.equal(h.saved.size, 0);
    assert.equal(await h.mail.restore(), false);
});

test('server rejections are not replaced by cached mail and invalidate the saved account snapshot', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    h.fail({ status: 403, payload: { msg: 'Mailbox access revoked' } });
    const denied = await h.mail.request(h.read('message-0', { networkOnly: true }));
    assert.equal(denied.status, 403);
    assert.equal(h.saved.size, 0);
    assert.equal(await h.mail.restore(), false);
});

test('expired bodies cannot be restored; offline cache can be disabled', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    for (const saved of h.saved.values()) saved.savedAt = Date.now() - 8 * 86400000;
    assert.equal(await h.mail.restore(), false);
    assert.equal(await h.mail.request(h.read('message-0', { cacheOnly: true })), null);
    await h.mail.clear();
    h.store.offlineCacheEnabled = false;
    await h.mail.request(h.read('message-0', { networkOnly: true }));
    assert.equal(h.saved.size, 0);
});

test('a successful destructive change drops cached messages instead of restoring deleted mail', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    await h.mail.request({ handle: 'mail.mutate', data: { mailbox: 'mailbox-a', ids: ['message-0'], action: 'delete' } });
    assert.equal(h.saved.size, 0);
    assert.equal(await h.mail.restore(), false);
});

test('a failed cleanup disables cache reads until cleanup can be retried', async () => {
    const h = await harness();
    await h.mail.prepare('mailbox-a', 'inbox');
    h.storage.clear = async () => { throw new Error('storage unavailable'); };
    await assert.rejects(h.mail.clear(), /storage unavailable/);
    assert.equal(await h.mail.request(h.read('message-0', { cacheOnly: true })), null);
    assert.equal(await h.mail.restore(), false);
});
