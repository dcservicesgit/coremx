'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./helpers/mail');
const { Webmail } = require('../server/coremx/webmail');
const controller = require('../server/coremx/controller');
const bytes = (sender = 'sender@example.test', subject = 'Review me') =>
    Buffer.from(
        `From: ${sender}\r\nTo: alice@example.test\r\nSubject: ${subject}\r\n\r\nA private message\r\n`
    );
const receive = (f, id, sender = 'sender@example.test') =>
    f.mail.deliver({ recipient: f.box.email, bytes: bytes(sender), deliveryId: id, inbound: { sender } });
const api = (f) => (data) => new Webmail(f.mail, f.auth).handle('inbound', data);

test('unknown inbound mail is held encrypted, scoped, quota-reserved and survives restart', async (t) => {
    const f = await fixture(t);
    await receive(f, 'incoming');
    await receive(f, 'incoming');
    assert.equal(f.scope.list('messages').length, 0);
    assert.equal(f.scope.list('quarantine').length, 1);
    assert.equal(require('../server/coremx/quota').reserved(f.scope), bytes().length);
    await f.restart();
    const list = await api(f)({});
    assert.equal(list.defaultAction, 'hold');
    assert.equal(list.total, 1);
    assert.equal(list.items[0].blob, undefined);
    const preview = await api(f)({ action: 'read', id: list.items[0].id });
    assert.match(preview.text, /A private message/);
    assert.equal(preview.html, undefined);
    await api(f)({ action: 'approve', id: list.items[0].id });
    assert.equal(f.scope.list('quarantine').length, 0);
    assert.equal(f.scope.list('messages').length, 1);
    assert.equal(f.store.get('mailboxes', f.box.id).usedBytes, bytes().length);
    assert.equal(require('../server/coremx/quota').reserved(f.scope), 0);
    await assert.rejects(api(f)({ action: 'approve', id: list.items[0].id }), /unavailable/);
    await receive(f, 'incoming'); // SMTP retry must not recreate the approved hold.
    assert.equal(f.scope.list('quarantine').length, 0);
    await receive(f, 'different'); // Allowing one email does not allow its sender.
    assert.equal(f.scope.list('quarantine').length, 1);
});
test('sender allow/block rules, block precedence and removal affect future inbound mail', async (t) => {
    const f = await fixture(t),
        call = api(f);
    await receive(f, 'first');
    await call({ action: 'allowSender', id: f.scope.list('quarantine')[0].id });
    await receive(f, 'second');
    assert.equal(f.scope.list('messages').length, 2);
    await call({ action: 'rule', sender: 'sender@example.test', value: 'block' });
    await assert.rejects(receive(f, 'blocked'), (e) => e.smtpCode === 550);
    await call({ action: 'removeRule', sender: 'sender@example.test' });
    await receive(f, 'held-again');
    const held = f.scope.list('quarantine')[0];
    await call({ action: 'blockSender', id: held.id });
    assert.equal(f.scope.list('quarantine').length, 0);
    await assert.rejects(receive(f, 'blocked-again'), (e) => e.smtpCode === 550);
    await call({ action: 'rule', sender: 'good@example.test', value: 'allow' });
    await assert.rejects(
        f.mail.deliver({
            recipient: f.box.email,
            bytes: bytes('good@example.test'),
            deliveryId: 'spoof',
            inbound: { sender: 'sender@example.test' }
        }),
        (e) => e.smtpCode === 550
    );
});
test('held mail quota is credited atomically on approval and released on discard', async (t) => {
    const f = await fixture(t),
        call = api(f);
    await f.store.transaction('quota', (s) => [
        {
            collection: 'mailboxes',
            id: f.box.id,
            value: { ...s.get('mailboxes', f.box.id), quotaBytes: bytes().length }
        }
    ]);
    await receive(f, 'fits');
    await assert.rejects(receive(f, 'overflow'), /quota/);
    await call({ action: 'discard', id: f.scope.list('quarantine')[0].id });
    await receive(f, 'fits-again');
    await call({ action: 'approve', id: f.scope.list('quarantine')[0].id });
    assert.equal(f.store.get('mailboxes', f.box.id).usedBytes, bytes().length);
    assert.equal(f.scope.list('messages').length, 1);
});
test('concurrent approval/discard cannot create multiple messages or lose quota accounting', async (t) => {
    const f = await fixture(t),
        call = api(f);
    await receive(f, 'race');
    const id = f.scope.list('quarantine')[0].id;
    await Promise.allSettled([
        call({ action: 'approve', id }),
        call({ action: 'approve', id }),
        call({ action: 'discard', id })
    ]);
    assert.ok(f.scope.list('messages').length <= 1);
    assert.equal(f.scope.list('quarantine').length, 0);
    assert.equal(
        f.store.get('mailboxes', f.box.id).usedBytes,
        f.scope.list('messages').length * bytes().length
    );
});
test('review endpoint denies other mailbox owners, including administrators', async (t) => {
    const f = await fixture(t);
    await receive(f, 'private');
    const other = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const auth = await f.device(other);
    const bob = new Webmail(f.mail, auth);
    assert.equal((await bob.handle('inbound', {})).total, 0);
    await assert.rejects(
        bob.handle('inbound', { action: 'approve', id: f.scope.list('quarantine')[0].id }),
        /unavailable/
    );
    const common = {
        coremxMail: f.mail,
        dbmgr: { findSingle: async () => ({ assurance: 'webauthn_uv' }) },
        registration: { isMasterCompanyAdmin: async () => true }
    };
    const response = await controller.handler(common, 'mail.inbound', {
        thisdevice: { eguid: 'session', assurance: 'webauthn_uv', user: { eguid: 'bob' } },
        Payload: { data: { mailbox: f.box.id } }
    });
    assert.equal(response.status, 400);
    assert.equal(f.scope.list('quarantine').length, 1);
});

test('batch intake rolls back every mailbox on a commit-time quota failure and deduplicates aliases/retries', async (t) => {
    const f = await fixture(t),
        bob = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const bobScope = f.store.forMailbox(bob.id);
    await f.store.transaction('alias', () => [
        { collection: 'aliases', id: 'sales', value: { email: 'sales@example.test', target: f.box.email } }
    ]);
    const original = f.store.putBlob.bind(f.store);
    f.store.putBlob = async (data) => {
        const result = await original(data);
        await f.store.transaction('reduce-quota', (s) => [
            { collection: 'mailboxes', id: bob.id, value: { ...s.get('mailboxes', bob.id), quotaBytes: 1 } }
        ]);
        return result;
    };
    const receiveBatch = () =>
        f.mail.deliverBatch({
            recipients: [f.box.email, 'sales@example.test', bob.email],
            bytes: bytes(),
            deliveryId: 'atomic-batch',
            inbound: { sender: 'sender@example.test' }
        });
    await assert.rejects(receiveBatch(), /quota/);
    assert.equal(f.scope.list('quarantine').length, 0);
    assert.equal(bobScope.list('quarantine').length, 0);
    f.store.putBlob = original;
    await f.store.transaction('restore-quota', (s) => [
        { collection: 'mailboxes', id: bob.id, value: { ...s.get('mailboxes', bob.id), quotaBytes: 1000000 } }
    ]);
    await receiveBatch();
    assert.equal(f.scope.list('quarantine').length, 1);
    assert.equal(bobScope.list('quarantine').length, 1);
    await f.restart();
    await receiveBatch();
    assert.equal(f.scope.list('quarantine').length, 1);
    assert.equal(f.store.forMailbox(bob.id).list('quarantine').length, 1);
});
test('native allow rules require aligned authentication and reject partially signed bodies', async (t) => {
    const f = await fixture(t);
    await api(f)({ action: 'rule', sender: 'sender@example.test', value: 'allow' });
    for (const [name, auth, delivered] of [
        ['spf', { spf: { result: 'pass', domain: 'example.test' }, dkim: [] }, true],
        [
            'unaligned',
            {
                spf: { result: 'pass', domain: 'other.test' },
                dkim: [{ result: 'pass', domain: 'other.test' }]
            },
            false
        ],
        [
            'partial',
            {
                spf: { result: 'fail' },
                dkim: [{ result: 'pass', domain: 'example.test', bodyLengthLimited: true }]
            },
            false
        ],
        [
            'dkim',
            {
                spf: { result: 'fail' },
                dkim: [{ result: 'pass', domain: 'example.test', bodyLengthLimited: false }]
            },
            true
        ]
    ]) {
        const before = f.scope.list('messages').length;
        await f.mail.deliver({
            recipient: f.box.email,
            bytes: bytes(),
            deliveryId: name,
            inbound: { sender: 'sender@example.test', authentication: auth }
        });
        assert.equal(f.scope.list('messages').length, before + Number(delivered), name);
    }
});
