'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fixture = require('./helpers/mail');
const { Webmail } = require('../server/coremx/webmail');
const { compose } = require('../server/coremx/mime');
test('worker MIME keeps Maps, dates, binary attachments, HTML sanitization and header limits', async t => {
    const f = await fixture(t), content = Buffer.from([0, 1, 255, 128]);
    const raw = await compose({ from: 'Alice <alice@example.test>', to: 'bob@example.test', subject: 'café 🌍',
        html: '<b>Text</b><script>bad()</script><img src="https://tracker.test/pixel">',
        attachments: [{ filename: 'binary.dat', content }], date: new Date('2026-01-01T12:00:00Z') });
    const parsed = await f.mail.parse(raw);
    assert.ok(parsed.headers instanceof Map); assert.ok(parsed.date instanceof Date);
    assert.deepEqual(parsed.attachments[0].content, content);
    assert.equal(parsed.subject, 'café 🌍');
    assert.ok(!parsed.safeHtml.includes('tracker.test')); assert.ok(!parsed.safeHtml.includes('bad()'));
    await assert.rejects(f.mail.parse(Buffer.from('Subject: ' + 'x'.repeat(8193) + '\r\n\r\nbody'), true), { code: 'EMIME', permanent: true });
});
test('indexed paging and folder counts follow commits without rescanning the mailbox', async t => {
    const f = await fixture(t), web = new Webmail(f.mail, f.auth);
    const a = await f.deliver('Alpha', new Date('2026-01-01')), b = await f.deliver('Beta', new Date('2026-01-02'));
    assert.deepEqual((await web.list({ limit: 1 })).items.map(item => item.id), [b.id]);
    const original = f.store.list.bind(f.store);
    f.store.list = (collection, ...args) => {
        if (collection === 'mailbox_' + f.box.id) throw new Error('Full mailbox scan');
        return original(collection, ...args);
    };
    t.after(() => { f.store.list = original; });
    const page = await web.list({ offset: 1, limit: 1 });
    assert.equal(page.total, 2); assert.equal(page.items[0].id, a.id);
    await f.scope.transaction('mark', () => [{ collection: 'messages', id: a.id,
        value: { ...f.scope.get('messages', a.id), read: true, starred: true } }]);
    assert.equal((await f.mail.search.mailbox(f.auth, { starred: true })).items[0].id, a.id);
    const counts = await f.mail.search.projection.overview(f.box.id);
    assert.equal(counts.counts.find(row => row.folder === a.folder).unread, 1);
    await f.scope.transaction('delete', () => [{ collection: 'messages', id: a.id, value: null }]);
    assert.equal((await web.list({})).total, 1);
});
test('search preserves KQL, substring and Unicode semantics; warm body searches use the trigram index', async t => {
    const f = await fixture(t);
    const a = await f.deliver('Alpha report', new Date('2026-01-03'), 'café needle in a haystack');
    const b = await f.deliver('Beta report', new Date('2026-01-02'), 'different content');
    const c = await f.deliver('Gamma', new Date('2026-01-01'), 'Θεμα and short xy');
    const cases = [
        ['body:needle', [a.id]], ['body:"café needle"', [a.id]], ['body:xy', [c.id]],
        ['body:Θεμα', [c.id]], ['subject:report', [a.id, b.id]], ['subject:Al*', [a.id]],
        ['(Alpha OR Beta) NOT Gamma', [a.id, b.id]], ['NOT needle', [b.id, c.id]],
        ['body:eed', [a.id]], ['body:NEEDLE OR subject:Gamma', [a.id, c.id]]
    ];
    for (const [query, ids] of cases) assert.deepEqual((await f.mail.search.mailbox(f.auth, { query })).ids, ids, query);
    const get = f.store.getBlob.bind(f.store);
    f.store.getBlob = async () => { throw new Error('Unexpected repeated MIME read'); };
    assert.deepEqual((await f.mail.search.mailbox(f.auth, { query: 'body:needle' })).ids, [a.id]);
    assert.equal((await f.mail.search.projection.diagnostics()).lastCandidates, 1);
    f.store.getBlob = get;
});
test('projection restarts and encrypted-store recovery rebuild correct reads without a disk index', async t => {
    const f = await fixture(t), a = await f.deliver('Retained', new Date(), 'private needle');
    await f.mail.search.mailbox(f.auth, { query: 'needle' });
    const pool = f.mail.search.projection.pool;
    await [...pool.slots][0].worker.terminate();
    assert.deepEqual((await f.mail.search.mailbox(f.auth)).ids, [a.id]);
    await f.restart();
    assert.deepEqual((await f.mail.search.mailbox(f.auth, { query: 'needle' })).ids, [a.id]);
    assert.deepEqual(await fs.readdir(f.store.runDirectory), ['coremx-writer.lock']);
});
test('mailbox changes during extraction restart searches and owner/device revocation rejects late reads', async t => {
    const f = await fixture(t), a = await f.deliver('Original', new Date(), 'needle');
    const projection = f.mail.search.projection, load = projection.loadDocument;
    let changed = false;
    projection.loadDocument = async (...args) => {
        if (!changed) {
            changed = true;
            await f.scope.transaction('remove-during-search', () => [{ collection: 'messages', id: a.id, value: null }]);
        }
        return load(...args);
    };
    assert.equal((await f.mail.search.mailbox(f.auth, { query: 'needle' })).total, 0);
    const b = await f.deliver('Next', new Date(), 'secret');
    projection.loadDocument = async (...args) => {
        await f.store.transaction('owner-change', () => [{ collection: 'mailboxes', id: f.box.id,
            value: { ...f.store.get('mailboxes', f.box.id), owner: 'someone-else' } }]);
        return load(...args);
    };
    await assert.rejects(f.mail.search.mailbox(f.auth, { query: 'secret' }), /Mailbox unavailable/);
    assert.ok(b.id);
});
test('revoking a device during extraction rejects the retry before it can read cached content', async t => {
    const f = await fixture(t); await f.deliver('Secret', new Date(), 'private needle');
    const projection = f.mail.search.projection, load = projection.loadDocument;
    projection.loadDocument = async (...args) => { await f.mail.revokeDevice(f.auth.device.id); return load(...args); };
    await assert.rejects(f.mail.search.mailbox(f.auth, { query: 'needle' }), /Device unavailable/);
});
test('a full text-index budget never hides an uncached message', async t => {
    const { ComputeWorkerPool } = require('../server/coremx/central')('modules/computeWorkerPool');
    const pool = new ComputeWorkerPool({ module: require.resolve('../server/coremx/read-worker'), workers: 1 });
    t.after(() => pool.close());
    await pool.run('reset', { sequence: 1, maxPages: 32 });
    await pool.run('apply', { sequence: 1, rows: [{ mailbox: 'box', kind: 'messages', id: 'message',
        value: { id: 'message', blob: 'blob', folder: 'inbox', date: '2026-01-01', read: false } }] });
    const document = { text: 'needle ' + require('node:crypto').randomBytes(120000).toString('hex'), attachments: [] };
    const cached = await pool.run('putDocument', { blob: 'blob', document });
    assert.equal(cached.cached, false);
    const search = await pool.run('searchStart', { mailbox: 'box', query: 'body:needle' });
    assert.deepEqual((await pool.run('searchStep', { id: search.id })).needs.map(item => item.id), ['message']);
    await pool.run('searchSupply', { id: search.id, message: 'message', document });
    assert.deepEqual((await pool.run('searchStep', { id: search.id })).ids, ['message']);
});
