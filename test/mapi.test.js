'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fixture = require('./helpers/mail');
const { createHttpHandler } = require('../server/coremx/http');
const { Reader, Writer, pack, unpack } = require('../server/coremx/mapi-binary');
const { dn, fid } = require('../server/coremx/mapi-rops');
async function client(t) {
    const f = await fixture(t);
    const credential = await f.mail.issueDevice(f.box, 'MAPI test', 'mapi');
    const handler = createHttpHandler({}, f.mail, {
        publicOrigin: 'https://mail.test',
        experimentalMAPI: true
    });
    let cookies = '',
        index = 0;
    const authorization = 'Basic ' + Buffer.from(f.box.email + ':' + credential.secret).toString('base64');
    async function call(type, bytes = Buffer.alloc(0), overrides = {}) {
        const request = {
            method: 'POST',
            target: '/mapi/emsmdb/',
            peer: 'local-test',
            signal: new AbortController().signal,
            headers: [
                ['authorization', authorization],
                ['content-type', 'application/mapi-http'],
                ['x-requesttype', type],
                ['x-requestid', 'test:' + ++index],
                ['cookie', cookies]
            ],
            body: Readable.from([bytes]),
            ...overrides
        };
        const response = await handler(request),
            chunks = [];
        for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks),
            headers = Object.fromEntries(response.headers || []);
        const returned = response.headers
            ?.filter(([k]) => k === 'set-cookie')
            .map(([, v]) => v.split(';')[0])
            .join('; ');
        if (returned) cookies = returned;
        const boundary = raw.indexOf('\r\n\r\n');
        return {
            status: response.status,
            headers,
            raw,
            body: boundary < 0 ? raw : raw.subarray(boundary + 4),
            request
        };
    }
    const connect = () =>
        call('Connect', new Writer().string(dn(f.box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish());
    return { f, call, connect, handler, authorization };
}
function executeBody(ops, handles, max = 65535) {
    const w = new Writer().u16(ops.length + 2).bytes(ops);
    for (const h of handles) w.u32(h);
    return new Writer().u32(3).sized(pack(w.finish())).u32(max).u32(0).finish();
}
function logon(box) {
    const essdn = Buffer.from(dn(box) + '\0');
    return new Writer().u8(0xfe).u8(0).u8(0).u8(1).u32(4).u32(0).u16(essdn.length).bytes(essdn).finish();
}
function ropResponse(body) {
    const r = new Reader(body);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    const result = new Reader(unpack(r.sized()));
    assert.equal(r.u32(), 0);
    r.end();
    const size = result.u16(),
        operations = new Reader(result.take(size - 2)),
        handles = [];
    while (result.offset < result.bytes.length) handles.push(result.u32());
    return { operations, handles };
}
async function mailboxSession(t) {
    const c = await client(t);
    await c.connect();
    let handles = ropResponse(
        (await c.call('Execute', executeBody(logon(c.f.box), Array(16).fill(0xffffffff)))).body
    ).handles;
    async function rop(id, input, fields = new Writer(), expected = 0) {
        const bytes = new Writer().u8(id).u8(0).u8(input).bytes(fields.finish()).finish();
        const wire = executeBody(bytes, handles);
        const response = await c.call('Execute', wire);
        const decoded = ropResponse(response.body);
        handles = decoded.handles;
        if (id === 1) {
            decoded.operations.end();
            return { r: decoded.operations, wire, response };
        }
        assert.equal(decoded.operations.u8(), id);
        decoded.operations.u8();
        assert.equal(decoded.operations.u32(), expected, 'ROP ' + id.toString(16));
        return { r: decoded.operations, wire, response };
    }
    return {
        ...c,
        rop,
        get handles() {
            return handles;
        },
        async draft() {
            const folder = c.f.scope.list('folders', (f) => f.type === 3)[0];
            await rop(6, 0, new Writer().u8(1).u16(1252).u64(fid(c.f.box, folder.id)).u8(0));
        },
        async save() {
            return rop(12, 0, new Writer().u8(1).u8(2));
        }
    };
}
function setProperties(entries) {
    const properties = new Writer().u16(entries.length);
    for (const [tag, value] of entries) {
        properties.u32(tag);
        if ((tag & 0xffff) === 31) properties.string(value, true);
        else if ((tag & 0xffff) === 258) properties.u16(value.length).bytes(value);
        else properties.u32(value);
    }
    const bytes = properties.finish();
    return new Writer().u16(bytes.length).bytes(bytes);
}
test('MAPI Connect, Logon and folder property reads use binary wire formats and mailbox data', async (t) => {
    const c = await client(t);
    const connected = await c.connect();
    assert.equal(connected.headers['x-responsecode'], '0');
    const connect = new Reader(connected.body);
    assert.equal(connect.u32(), 0);
    assert.equal(connect.u32(), 0);
    connect.take(12);
    assert.equal(connect.string(), '/o=CoreMX/ou=Mail/cn=Recipients/');
    assert.equal(connect.string(true), c.f.box.email);
    assert.equal(connect.u32(), 0);
    connect.end();
    const result = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    assert.equal(result.operations.u8(), 0xfe);
    assert.equal(result.operations.u8(), 0);
    assert.equal(result.operations.u32(), 0);
    const inbox = c.f.scope.list('folders', (folder) => folder.type === 2)[0];
    const ops = new Writer()
        .u8(2)
        .u8(0)
        .u8(0)
        .u8(1)
        .u64(fid(c.f.box, inbox.id))
        .u8(0)
        .u8(7)
        .u8(0)
        .u8(1)
        .u16(4096)
        .u16(1)
        .u16(1)
        .u32(0x3001001f)
        .finish();
    const read = ropResponse(
        (await c.call('Execute', executeBody(ops, [...result.handles, 0xffffffff]))).body
    );
    assert.deepEqual(read.operations.take(8), Buffer.from('0201000000000000', 'hex'));
    assert.deepEqual(read.operations.take(8), Buffer.from('0701000000000100', 'hex'));
    assert.equal(read.operations.string(true), 'Inbox');
    read.operations.end();
});
test('MAPI retries replay exact responses and changed bodies cannot reuse old sequence cookies', async (t) => {
    const c = await client(t);
    await c.connect();
    const first = await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]));
    const replay = await c.call('Execute', Buffer.alloc(0), {
        ...first.request,
        body: Readable.from([executeBody(logon(c.f.box), [0xffffffff])])
    });
    assert.deepEqual(replay.raw, first.raw);
    const bad = await c.call('Execute', Buffer.alloc(0), {
        ...first.request,
        body: Readable.from([Buffer.alloc(1)])
    });
    assert.equal(bad.headers['x-responsecode'], '15');
});
test('MAPI rejects foreign mailbox logons, revoked credentials and malformed ROP batches', async (t) => {
    const c = await client(t);
    await c.connect();
    const other = await c.f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const response = ropResponse((await c.call('Execute', executeBody(logon(other), [0xffffffff]))).body);
    response.operations.take(2);
    assert.equal(response.operations.u32(), 0x80070005);
    const malformed = await c.call('Execute', executeBody(Buffer.from([2, 0, 0]), [0xffffffff]));
    assert.equal(malformed.headers['x-responsecode'], '12');
    const device = c.f.store.list('devices', (d) => d.protocol === 'mapi')[0];
    await c.f.mail.revokeDevice(device.id);
    assert.equal((await c.call('PING')).status, 401);
});
test('MAPI stays disabled by default and ActiveSync credentials cannot access it', async (t) => {
    const c = await client(t);
    const disabled = createHttpHandler({}, c.f.mail, { publicOrigin: 'https://mail.test' });
    const response = await disabled({
        method: 'POST',
        target: '/mapi/emsmdb/',
        headers: [],
        body: Readable.from([]),
        signal: new AbortController().signal
    });
    assert.equal(response.status, 503);
    for await (const chunk of response.body) {
    }
    const eas = await c.f.mail.issueDevice(c.f.box, 'phone');
    const auth = 'Basic ' + Buffer.from(c.f.box.email + ':' + eas.secret).toString('base64');
    const denied = await c.call('PING', Buffer.alloc(0), {
        headers: [
            ['authorization', auth],
            ['content-type', 'application/mapi-http'],
            ['x-requesttype', 'PING'],
            ['x-requestid', '1']
        ]
    });
    assert.equal(denied.status, 401);
});
test('MAPI discovery advertises scoped mailbox and address-book endpoints only with an explicit capability', async (t) => {
    const c = await client(t);
    const body = Buffer.from(
        `<Autodiscover><Request><EMailAddress>${c.f.box.email}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`
    );
    const response = await c.call('Connect', body, {
        target: '/Autodiscover/Autodiscover.xml',
        headers: [
            ['authorization', c.authorization],
            ['x-mapihttpcapability', '1']
        ]
    });
    assert.equal(response.status, 200);
    assert.match(response.raw.toString(), /Protocol Type="mapiHttp"/);
    assert.match(response.raw.toString(), /\/mapi\/emsmdb\//);
    assert.match(response.raw.toString(), /\/mapi\/nspi\//);
});

test('MAPI creates, saves and submits a draft with SMTP recipients through the durable outbox', async (t) => {
    const c = await client(t);
    await c.connect();
    const initial = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    const folder = c.f.scope.list('folders', (f) => f.type === 3)[0];
    const recipient = new Writer().u16(0x020b).string('bob@example.test', true).u16(0).u8(0).finish();
    const props = new Writer()
        .u16(2)
        .u32(0x0037001f)
        .string('MAPI draft', true)
        .u32(0x1000001f)
        .string('MAPI body', true)
        .finish();
    const ops = new Writer()
        .u8(6)
        .u8(0)
        .u8(0)
        .u8(1)
        .u16(1252)
        .u64(fid(c.f.box, folder.id))
        .u8(0)
        .u8(10)
        .u8(0)
        .u8(1)
        .u16(props.length)
        .bytes(props)
        .u8(14)
        .u8(0)
        .u8(1)
        .u16(0)
        .u16(1)
        .u32(0)
        .u8(1)
        .u16(recipient.length)
        .bytes(recipient)
        .u8(12)
        .u8(0)
        .u8(1)
        .u8(1)
        .u8(2)
        .finish();
    const tooSmall = new Reader(
        (await c.call('Execute', executeBody(ops, [...initial.handles, 0xffffffff], 16))).body
    );
    assert.equal(tooSmall.u32(), 0);
    assert.equal(tooSmall.u32(), 0x8007007a);
    assert.equal(c.f.scope.list('messages', (m) => m.draft).length, 0);
    const saved = ropResponse(
        (await c.call('Execute', executeBody(ops, [...initial.handles, 0xffffffff]))).body
    );
    const draft = c.f.scope.list('messages', (m) => m.draft)[0];
    assert.equal(draft.subject, 'MAPI draft');
    assert.equal(draft.folder, folder.id);
    assert.equal(draft.to, 'bob@example.test');
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(draft.blob))).text.trim(), 'MAPI body');
    const submit = Buffer.from([0x32, 0, 1, 0]);
    const sent = ropResponse((await c.call('Execute', executeBody(submit, saved.handles))).body);
    assert.deepEqual(sent.operations.take(6), Buffer.from('320100000000', 'hex'));
    assert.equal(c.f.scope.list('outbox').length, 1);
    assert.equal(c.f.scope.get('messages', draft.id), null);
    await c.f.mail.flushOutbox({
        sendMail: async (message) => {
            assert.deepEqual(message.envelope.to, ['bob@example.test']);
            return { accepted: ['bob@example.test'], rejected: [] };
        }
    });
    assert.equal(c.f.scope.list('messages', (m) => m.subject === 'MAPI draft').length, 1);
});

test('MAPI strings preserve Windows-1252 and UTF-16 values', () => {
    const text = 'Price €10 — café';
    for (const unicode of [false, true]) {
        const encoded = new Writer().string(text, unicode).finish();
        assert.equal(new Reader(encoded).string(unicode), text);
        if (!unicode) assert.equal(encoded[6], 0x80);
    }
});

test('MAPI repeated oversized properties stay bounded and parse the MIME only once', async (t) => {
    const c = await client(t);
    const message = await c.f.deliver('large', new Date(), 'x'.repeat(100000));
    await c.connect();
    const initial = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    const ops = new Writer()
        .u8(3)
        .u8(0)
        .u8(0)
        .u8(1)
        .u16(1252)
        .u64(fid(c.f.box, message.folder))
        .u8(0)
        .u64(fid(c.f.box, message.id))
        .u8(7)
        .u8(0)
        .u8(1)
        .u16(4096)
        .u16(1)
        .u16(100);
    for (let index = 0; index < 100; index++) ops.u32(0x1000001f);
    const parse = c.f.mail.parse.bind(c.f.mail);
    let reads = 0;
    c.f.mail.parse = async (bytes) => {
        reads++;
        return parse(bytes);
    };
    const response = await c.call('Execute', executeBody(ops.finish(), [...initial.handles, 0xffffffff]));
    ropResponse(response.body);
    assert.equal(reads, 1);
    assert.ok(response.body.length < 1024);
});

test('MAPI NSPI Bind and QueryRows return the visible organization directory', async (t) => {
    const c = await client(t);
    const bind = new Writer().u32(0).u8(0).u32(0).finish();
    assert.equal((await c.call('Bind', bind, { target: '/mapi/nspi/' })).headers['x-responsecode'], '0');
    const query = new Writer()
        .u32(0)
        .u8(0)
        .u32(0)
        .u32(10)
        .u8(1)
        .u32(2)
        .u32(0x3001001f)
        .u32(0x39fe001f)
        .u32(0)
        .finish();
    const response = await c.call('QueryRows', query, { target: '/mapi/nspi/' });
    assert.equal(response.headers['x-responsecode'], '0');
    const r = new Reader(response.body);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    assert.equal(r.u8(), 255);
    r.take(36);
    assert.equal(r.u8(), 255);
    assert.equal(r.u32(), 2);
    r.take(8);
    assert.equal(r.u32(), 1);
    assert.equal(r.u8(), 1);
    for (let i = 0; i < 2; i++) {
        assert.equal(r.u8(), 0);
        assert.equal(r.u8(), 255);
        assert.equal(r.string(true), c.f.box.email);
    }
    assert.equal(r.u32(), 0);
    r.end();
});

test('MAPI attachment saves, binary streams, table reads and restart preserve the exact content', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    const created = await c.rop(0x23, 1, new Writer().u8(2));
    assert.equal(created.r.u32(), 0);
    created.r.end();
    const props = await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'binary.dat'],
            [0x370e001f, 'application/octet-stream']
        ])
    );
    assert.equal(props.r.u16(), 0);
    await c.rop(0x2b, 2, new Writer().u8(3).u32(0x37010102).u8(2));
    const original = Buffer.from(Array.from({ length: 8192 }, (_, i) => i % 256));
    const written = await c.rop(0x2d, 3, new Writer().u16(original.length).bytes(original));
    assert.equal(written.r.u16(), original.length);
    await c.save();
    let message = c.f.scope.list('messages')[0];
    assert.equal(message.hasAttachments, false, 'attachment must be saved before its parent');
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(message.blob))).attachments.length, 0);
    await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    assert.equal(
        c.f.scope.get('messages', message.id).hasAttachments,
        false,
        'attachment save alone is not durable'
    );
    await c.save();
    message = c.f.scope.get('messages', message.id);
    const parsed = await c.f.mail.parse(await c.f.store.getBlob(message.blob));
    assert.equal(parsed.attachments[0].filename, 'binary.dat');
    assert.deepEqual(parsed.attachments[0].content, original);
    assert.deepEqual(message.mapiAttachmentNumbers, [0]);
    await c.rop(0x21, 1, new Writer().u8(4).u8(0x40));
    await c.rop(0x12, 4, new Writer().u8(0).u16(2).u32(0x0e210003).u32(0x3707001f));
    const row = (await c.rop(0x15, 4, new Writer().u8(0).u8(1).u16(10))).r;
    assert.equal(row.u8(), 2);
    assert.equal(row.u16(), 1);
    assert.equal(row.u8(), 1);
    assert.equal(row.u8(), 0);
    assert.equal(row.u32(), 0);
    assert.equal(row.u8(), 0);
    assert.equal(row.string(true), 'binary.dat');
    row.end();
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, message.folder)).u8(0).u64(fid(c.f.box, message.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(0).u32(0));
    await c.rop(0x2b, 6, new Writer().u8(7).u32(0x37010102).u8(0));
    const read = (await c.rop(0x2c, 7, new Writer().u16(10000))).r;
    assert.equal(read.u16(), original.length);
    assert.deepEqual(read.take(original.length), original);
    read.end();
    const denied = (await c.rop(0x2d, 7, new Writer().u16(1).u8(0), 0x80030005)).r;
    assert.equal(denied.u16(), 0);
    denied.end();
    await c.f.restart();
    assert.deepEqual(
        (await c.f.mail.parse(await c.f.store.getBlob(c.f.scope.get('messages', message.id).blob)))
            .attachments[0].content,
        original
    );
});

test('MAPI stream seek, resize, response rollback and replay do not corrupt staged bytes', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x10130102).u8(2));
    const first = await c.rop(0x2d, 3, new Writer().u16(4).bytes(Buffer.from('abcd')));
    const replay = await c.call('Execute', Buffer.alloc(0), {
        ...first.response.request,
        body: Readable.from([first.wire])
    });
    assert.deepEqual(replay.raw, first.response.raw);
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 4);
    const seek = await c.rop(0x2e, 3, new Writer().u8(2).u64(BigInt.asUintN(64, -2n)));
    assert.equal(seek.r.u64(), 2n);
    await c.rop(0x2d, 3, new Writer().u16(1).bytes(Buffer.from('X')));
    await c.rop(0x2f, 3, new Writer().u64(6));
    await c.rop(0x2e, 3, new Writer().u8(0).u64(0));
    const mutation = new Writer().u8(0x2d).u8(0).u8(3).u16(1).bytes(Buffer.from('Z')).finish();
    const small = new Reader((await c.call('Execute', executeBody(mutation, c.handles, 8))).body);
    assert.equal(small.u32(), 0);
    assert.equal(small.u32(), 0x8007007a);
    const read = (await c.rop(0x2c, 3, new Writer().u16(10))).r;
    assert.equal(read.u16(), 6);
    assert.deepEqual(read.take(6), Buffer.from([97, 98, 88, 100, 0, 0]));
    await c.rop(0x2f, 3, new Writer().u64(1n << 63n), 0x80040305);
    await c.rop(0x2f, 3, new Writer().u64(2 * 1024 * 1024), 0x8007000e);
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 6);
    await c.rop(0x2e, 3, new Writer().u8(0).u64(BigInt.asUintN(64, -1n)), 0x80030019);
    await c.rop(0x2e, 3, new Writer().u8(3).u64(0), 0x80030057);
    await c.rop(0x2e, 3, new Writer().u8(0).u64(8));
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 8);
    await c.rop(0x2e, 3, new Writer().u8(2).u64(BigInt.asUintN(64, -2n)));
    const zeros = (await c.rop(0x2c, 3, new Writer().u16(2))).r;
    assert.equal(zeros.u16(), 2);
    assert.deepEqual(zeros.take(2), Buffer.alloc(2));
});

test('MAPI incomplete Unicode stream cannot silently lose bytes on save', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x1000001f).u8(2));
    await c.rop(0x2d, 3, new Writer().u16(1).u8(65));
    await c.rop(12, 0, new Writer().u8(1).u8(2), 0x80004005);
    assert.equal(c.f.scope.list('messages').length, 0);
    await c.rop(0x2d, 3, new Writer().u16(1).u8(0));
    await c.save();
    const message = c.f.scope.list('messages')[0];
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(message.blob))).text.trim(), 'A');
});

test('MAPI Unicode body streams save without CommitStream and attachment deletion preserves remaining IDs', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    const body = Buffer.from('Hello 🌍 — café', 'utf16le');
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x1000001f).u8(2));
    for (const bytes of [body.subarray(0, 5), body.subarray(5)])
        await c.rop(0x2d, 3, new Writer().u16(bytes.length).bytes(bytes));
    for (const name of ['first.txt', 'second.txt']) {
        await c.rop(0x23, 1, new Writer().u8(2));
        await c.rop(
            10,
            2,
            setProperties([
                [0x3707001f, name],
                [0x37010102, Buffer.from(name)]
            ])
        );
        await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    }
    await c.save();
    let item = c.f.scope.list('messages')[0];
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).text.trim(), 'Hello 🌍 — café');
    const identity = item.attachmentIds[1];
    await c.rop(0x24, 1, new Writer().u32(0));
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).attachments.length, 2);
    await c.save();
    item = c.f.scope.get('messages', item.id);
    assert.deepEqual(item.mapiAttachmentNumbers, [1]);
    assert.deepEqual(item.attachmentIds, [identity]);
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(1).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(1).u32(1));
    assert.equal((await c.rop(0x23, 5, new Writer().u8(7))).r.u32(), 2, 'deleted numbers must not be reused');
    await c.rop(1, 5);
    await c.rop(7, 6, new Writer().u16(4096).u16(1).u16(1).u32(0x3707001f), 0x8004010f);
});

test('MAPI attachments survive durable submission and Sent creation without changing the SMTP bytes', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(
        10,
        1,
        setProperties([
            [0x0037001f, 'Attachment send'],
            [0x1000001f, 'See attached.']
        ])
    );
    const recipient = new Writer().u16(0x020b).string('bob@example.test', true).u16(0).u8(0).finish();
    await c.rop(14, 1, new Writer().u16(0).u16(1).u32(0).u8(1).u16(recipient.length).bytes(recipient));
    await c.rop(0x23, 1, new Writer().u8(2));
    const content = Buffer.from([0, 255, 1, 128, 10, 13]);
    await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'bytes.bin'],
            [0x37010102, content]
        ])
    );
    await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    await c.save();
    await c.rop(0x32, 1, new Writer().u8(0));
    assert.equal(c.f.scope.list('messages').length, 0);
    await c.f.mail.flushOutbox({
        sendMail: async (message) => {
            const parsed = await c.f.mail.parse(message.raw);
            assert.deepEqual(parsed.attachments[0].content, content);
            assert.deepEqual(message.envelope.to, ['bob@example.test']);
            return { accepted: ['bob@example.test'] };
        }
    });
    const sent = c.f.scope.list('messages')[0];
    assert.equal(sent.hasAttachments, true);
    assert.deepEqual(
        (await c.f.mail.parse(await c.f.store.getBlob(sent.blob))).attachments[0].content,
        content
    );
    await c.rop(10, 2, setProperties([[0x3707001f, 'after-send.bin']]), 0x80040102);
});

test('MAPI attachment edits enforce parent handle, read-only saves and revision conflicts', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x23, 1, new Writer().u8(2));
    await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'original.txt'],
            [0x37010102, Buffer.from('original')]
        ])
    );
    await c.rop(0x25, 0, new Writer().u8(2).u8(2), 0x8004010f);
    await c.rop(0x25, 1, new Writer().u8(2).u8(1));
    await c.rop(10, 2, setProperties([[0x3707001f, 'denied.txt']]), 0x80070005);
    await c.save();
    const item = c.f.scope.list('messages')[0];
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(1).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(1).u32(0));
    await c.rop(10, 6, setProperties([[0x3707001f, 'stale.txt']]));
    await c.rop(0x25, 5, new Writer().u8(6).u8(2));
    await c.rop(10, 1, setProperties([[0x0037001f, 'concurrent']]));
    await c.save();
    await c.rop(12, 0, new Writer().u8(5).u8(2), 0x80040109);
    const stored = await c.f.mail.parse(await c.f.store.getBlob(c.f.scope.get('messages', item.id).blob));
    assert.equal(stored.subject, 'concurrent');
    assert.equal(stored.attachments[0].filename, 'original.txt');
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail, c.f.auth).mutate({
        ids: [item.id],
        action: 'delete'
    });
    await c.rop(12, 0, new Writer().u8(1).u8(2), 0x80040109);
    assert.equal(
        c.f.scope.get('messages', item.id),
        null,
        'a stale MAPI handle must not recreate a deleted draft'
    );
});

test('MAPI inline part regrouping preserves attachment identities and MIME metadata after reopening', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(10, 1, setProperties([[0x10130102, Buffer.from('<p><img src="cid:picture"></p>')]]));
    for (const [name, inline] of [
        ['file.dat', false],
        ['pixel.png', true]
    ]) {
        await c.rop(0x23, 1, new Writer().u8(2));
        await c.rop(
            10,
            2,
            setProperties([
                [0x3707001f, name],
                [0x37010102, Buffer.from(name)],
                [0x370e001f, inline ? 'image/png' : 'application/octet-stream'],
                [0x37140003, inline ? 4 : 0],
                [0x3712001f, inline ? 'picture' : ''],
                [0x370b0003, inline ? 1 : 0xffffffff]
            ])
        );
        await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    }
    await c.save();
    const item = c.f.scope.list('messages')[0];
    const parsed = await c.f.mail.parse(await c.f.store.getBlob(item.blob));
    for (const [index, file] of parsed.attachments.entries())
        assert.equal(item.mapiAttachmentNumbers[index], file.filename === 'pixel.png' ? 1 : 0);
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(0).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(0).u32(1));
    const read = (await c.rop(7, 6, new Writer().u16(4096).u16(1).u16(2).u32(0x3712001f).u32(0x370b0003))).r;
    assert.equal(read.u8(), 1);
    assert.equal(read.u8(), 0);
    assert.equal(read.string(true), 'picture');
    assert.equal(read.u8(), 0);
    assert.equal(read.u32(), 1);
    read.end();
});
