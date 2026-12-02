'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./helpers/mail');
const { Writer, Reader, ansi } = require('../server/coremx/mapi-binary');
const rtf = require('../server/coremx/mapi-rtf');
const wbxml = require('../server/coremx/wbxml');
function rawRtf(text) {
    const body = Buffer.from(text, 'latin1'), header = Buffer.alloc(16);
    header.writeUInt32LE(body.length + 12); header.writeUInt32LE(body.length, 4); header.writeUInt32LE(0x414c454d, 8);
    return Buffer.concat([header, body]);
}
test('routing indexes track alias changes, enablement, owners and renames without collection scans', async t => {
    const f = await fixture(t), bob = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    await f.store.transaction('alias', () => [{ collection: 'aliases', id: 'sales', value: { email: 'sales@example.test', target: f.box.email } }]);
    const store = f.store, list = store.list;
    store.list = () => { throw new Error('Unexpected routing collection scan'); };
    t.after(() => { store.list = list; });
    assert.equal(f.mail.mailbox(' SALES@EXAMPLE.TEST ').id, f.box.id);
    const returned = f.mail.mailbox(f.box.email); returned.owner = 'forged';
    assert.equal(f.mail.mailbox(f.box.email).owner, 'alice');
    await store.transaction('retarget', () => [{ collection: 'aliases', id: 'sales', value: { email: 'sales@example.test', target: bob.email } }]);
    assert.equal(f.mail.mailbox('sales@example.test').id, bob.id);
    await store.transaction('disable', () => [{ collection: 'mailboxes', id: bob.id, value: { ...store.get('mailboxes', bob.id), enabled: false } }]);
    assert.equal(f.mail.mailbox('sales@example.test'), undefined);
    assert.throws(() => f.mail.assertAddressAvailable(store, bob.email), /already exists/);
    await store.transaction('rename', () => [{ collection: 'mailboxes', id: bob.id,
        value: { ...store.get('mailboxes', bob.id), enabled: true, email: 'robert@example.test', owner: 'new-owner' } }]);
    assert.equal(f.mail.mailbox(bob.email), undefined);
    assert.equal(f.mail.mailbox('robert@example.test').owner, 'new-owner');
    assert.equal(f.mail.mailbox('sales@example.test'), undefined);
    await store.transaction('remove-alias', () => [{ collection: 'aliases', id: 'sales', value: null }]);
    assert.equal(f.mail.directory.hasAddress('sales@example.test'), false);
    assert.equal(f.mail.directory.hasDomain('example.test'), true);
    assert.equal(f.mail.directory.domainInUse('example.test'), true);
    assert.equal(f.mail.directory.domainInUse('unused.test'), false);
    const next = await f.mail.createMailbox({ email: 'sales@example.test', owner: 'sales' });
    assert.equal(f.mail.mailbox(next.email).id, next.id);
});
test('routing rebuilds from committed encrypted records after an uncertain projection write', async t => {
    const f = await fixture(t), write = f.store.kv.setDurable.bind(f.store.kv);
    f.store.kv.setDurable = async (key, value) => {
        if (key.endsWith(':aliases:sales')) throw new Error('Projection unavailable');
        return write(key, value);
    };
    await assert.rejects(f.store.transaction('uncertain-alias', () => [{ collection: 'aliases', id: 'sales',
        value: { email: 'sales@example.test', target: f.box.email } }]), /Projection unavailable/);
    f.store.kv.setDurable = write;
    await f.restart();
    assert.equal(f.mail.mailbox('sales@example.test').id, f.box.id);
    assert.throws(() => f.mail.assertAddressAvailable(f.store, 'sales@example.test'), /already exists/);
});
test('alias retargeting and disablement cannot reuse credentials for the previous mailbox', async t => {
    const f = await fixture(t), bob = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const aliceKey = await f.mail.issueDevice(f.box, 'alias-alice'), bobKey = await f.mail.issueDevice(bob, 'alias-bob');
    const login = key => f.mail.authenticate('Basic ' + Buffer.from('sales@example.test:' + key.secret).toString('base64'), 'alias-test');
    await f.store.transaction('alias-alice', () => [{ collection: 'aliases', id: 'sales', value: { email: 'sales@example.test', target: f.box.email } }]);
    assert.equal((await login(aliceKey)).mailbox.id, f.box.id);
    await f.store.transaction('alias-bob', () => [{ collection: 'aliases', id: 'sales', value: { email: 'sales@example.test', target: bob.email } }]);
    assert.equal(await login(aliceKey), null);
    assert.equal((await login(bobKey)).mailbox.id, bob.id);
    await f.store.transaction('disable-bob', () => [{ collection: 'mailboxes', id: bob.id, value: { ...f.store.get('mailboxes', bob.id), enabled: false } }]);
    assert.equal(await login(bobKey), null);
});
test('legacy duplicate routing records retain first-match order after updates', async t => {
    const f = await fixture(t);
    await f.store.transaction('legacy', () => [
        { collection: 'aliases', id: 'first', value: { email: 'sales@example.test', target: f.box.email } },
        { collection: 'aliases', id: 'second', value: { email: 'sales@example.test', target: 'missing@example.test' } }
    ]);
    await f.store.transaction('edit-first', () => [{ collection: 'aliases', id: 'first',
        value: { email: 'sales@example.test', target: f.box.email, label: 'updated' } }]);
    assert.equal(f.mail.mailbox('sales@example.test').id, f.box.id);
    await f.store.transaction('recreate-first', () => [
        { collection: 'aliases', id: 'first', value: null },
        { collection: 'aliases', id: 'first', value: { email: 'sales@example.test', target: f.box.email } }
    ]);
    assert.equal(f.mail.mailbox('sales@example.test'), undefined);
    await f.store.transaction('delete-second', () => [{ collection: 'aliases', id: 'second', value: null }]);
    assert.equal(f.mail.mailbox('sales@example.test').id, f.box.id);
});
test('RTF codepage caching preserves each single-byte mapping and nested codepage state', () => {
    for (let cp = 1250; cp <= 1258; cp++) {
        const decoder = new TextDecoder('windows-' + cp, { fatal: true });
        for (let byte = 1; byte < 256; byte++) {
            let expected;
            try { expected = decoder.decode(Uint8Array.of(byte)); } catch { continue; }
            const data = rawRtf(`{\\rtf1\\ansi\\ansicpg${cp} \\'${byte.toString(16).padStart(2, '0')}}`);
            assert.equal(rtf.toText(data), expected, `${cp}/${byte}`);
        }
    }
    assert.equal(rtf.toText(rawRtf("{\\rtf1\\ansicpg1251 \\'e0{\\ansicpg1252 \\'e0}\\'e0}")), 'аàа');
    assert.throws(() => rtf.toText(rawRtf("{\\rtf1 \\'00}")), { mapiCode: 0x80070057 });
});
test('MAPI writer preserves wire bytes, ownership and continued writes across buffer boundaries', () => {
    const wire = new Writer().u8(0xa5).u16(0x1234).u32(0x89abcdef).u64(0x0123456789abcdefn).f64(1.5)
        .string('A').string('🌍', true).finish();
    assert.equal(wire.toString('hex'), 'a53412efcdab89efcdab8967452301000000000000f83f41003cd80ddf0000');
    const source = Buffer.alloc(9000, 7), writer = new Writer().bytes(Buffer.alloc(255, 0xaa)).u16(0x1234).bytes(source).u8(257);
    source.fill(9);
    const first = writer.finish();
    assert.equal(first.readUInt16LE(255), 0x1234); assert.equal(first[257], 7); assert.equal(first.at(-1), 1);
    first.fill(0);
    assert.equal(writer.finish()[257], 7);
    const prior = writer.finish();
    assert.throws(() => writer.u16(65536), RangeError);
    assert.throws(() => writer.u64(-1n), RangeError);
    assert.deepEqual(writer.finish(), prior);
    writer.u32(42);
    assert.deepEqual(writer.finish().subarray(0, prior.length), prior);
    assert.equal(writer.finish().readUInt32LE(prior.length), 42);
    assert.equal(ansi('A€🌍').toString('hex'), '41803f');
    const reader = new Reader(wire);
    assert.equal(reader.u8(), 0xa5); assert.equal(reader.u16(), 0x1234); assert.equal(reader.u32(), 0x89abcdef);
    assert.equal(reader.u64(), 0x0123456789abcdefn); assert.equal(reader.f64(), 1.5);
    assert.equal(reader.string(), 'A'); assert.equal(reader.string(true), '🌍'); reader.end();
});
test('WBXML cached tables/decoders preserve golden frames, opaque data and failure isolation', () => {
    const root = wbxml.node('AirSync:Sync', wbxml.node('AirSync:SyncKey', '1'));
    const hex = '03016a00454b0331000101';
    assert.equal(wbxml.encode(root).toString('hex'), hex);
    wbxml.encode(root).fill(0);
    assert.equal(wbxml.encode(root).toString('hex'), hex);
    assert.deepEqual(wbxml.decode(Buffer.from(hex, 'hex')), root);
    const opaque = wbxml.node('AirSync:Sync', wbxml.node('AirSyncBase:Data', Buffer.from([0, 255, 1])));
    assert.deepEqual(wbxml.decode(wbxml.encode(opaque)), opaque);
    for (let i = 0; i < 3; i++) {
        assert.throws(() => wbxml.decode(Buffer.from([3, 1, 106, 0, 0x45, 3, 0xc3, 0, 1])));
        assert.deepEqual(wbxml.decode(wbxml.encode(wbxml.node('AirSync:Sync', '\ufeffok'))), wbxml.node('AirSync:Sync', 'ok'));
    }
    assert.throws(() => wbxml.encode(wbxml.node('AirSync:Sync', '\0')), /NUL/);
});
