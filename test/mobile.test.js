'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { MailStore } = require('../server/coremx/store');
const { MailService } = require('../server/coremx/mail');
const { createMobilePush } = require('../server/coremx/mobile');
const controller = require('../server/coremx/controller');
const push = require('../server/coremx/central')('modules/mobilePush');

async function fixture(t) {
    await fs.mkdir('.cache', { recursive: true });
    const directory = await fs.mkdtemp(path.resolve('.cache/mobile-'));
    const kv = require('./helpers/kv')();
    const store = await new MailStore({ runDirectory: directory, kv }).open();
    const mail = new MailService(store), sent = [];
    mail.configuration = { publicOrigin: 'https://mail.example.test' };
    const session = { eguid: 'session', eguid_device: 'alice', assurance: 'webauthn_uv',
        expires_at: new Date(Date.now() + 86400000).toISOString() };
    const common = { coremxMail: mail,
        dbmgr: { findSingle: async collection => collection === 'auth' ? session : { eguid: 'alice' } },
        registration: { isMasterCompanyAdmin: async () => false } };
    mail.mobilePush = await createMobilePush({ common, mail, config: { enabled: true }, send: async (...args) => sent.push(args) });
    t.after(async () => { await mail.mobilePush?.close(); await store.close(); await fs.rm(directory, { recursive: true, force: true }); });
    await store.transaction('domain', () => [{ collection: 'domains', id: 'domain', value: { name: 'example.test' } }]);
    const mailbox = await mail.createMailbox({ email: 'alice@example.test', owner: 'alice' });
    const principal = { eguid: 'session', user: { eguid: 'alice' }, assurance: 'webauthn_uv' };
    const data = { version: 1, appId: 'coremx', installationId: 'phone', platform: 'android', token: 'synthetic-push-token-1234567890' };
    return { common, mail, store, kv, directory, mailbox, principal, data, sent, session };
}
test('registration requires a live passkey session; disabled push fails closed', async t => {
    const f = await fixture(t);
    const request = { thisdevice: { ...f.principal, assurance: 'password' }, Payload: { data: f.data } };
    assert.equal((await controller.handler(f.common, 'mobile.register', request)).status, 403);
    request.thisdevice = f.principal;
    assert.equal((await controller.handler(f.common, 'mobile.register', request)).status, 100);
    f.session.revoked = true;
    assert.equal((await controller.handler(f.common, 'mobile.register', request)).status, 403);
    assert.equal(await createMobilePush({ common: f.common, mail: f.mail, config: {} }), null);
});
test('account setup verifies passkey mailbox access even when push is disabled', async t => {
    const f = await fixture(t);
    await f.mail.mobilePush.close();
    f.mail.mobilePush = null;
    const request = { thisdevice: f.principal, Payload: { data: {} } };
    assert.deepEqual(await controller.handler(f.common, 'mobile.session', request),
        { status: 100, payload: { version: 1, authenticated: true } });
    request.thisdevice = { ...f.principal, user: { eguid: 'other-user' } };
    assert.equal((await controller.handler(f.common, 'mobile.session', request)).status, 400);
    request.thisdevice = { ...f.principal, assurance: 'password' };
    assert.equal((await controller.handler(f.common, 'mobile.session', request)).status, 403);
});
test('committed delivery queues generic notifications once; held mail sends nothing', async t => {
    const f = await fixture(t);
    await f.mail.mobilePush.register(f.principal, f.data);
    const bytes = Buffer.from('From: sender@example.test\r\nSubject: PRIVATE SUBJECT\r\n\r\nPRIVATE BODY');
    await f.mail.deliver({ recipient: f.mailbox.email, bytes, deliveryId: 'delivery' });
    await f.mail.deliver({ recipient: f.mailbox.email, bytes, deliveryId: 'delivery' });
    await f.mail.mobilePush.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(JSON.stringify(f.sent).includes('PRIVATE'), false);
    assert.match(f.sent[0][1].route, /^\/mail\?mailbox=.*&message=/);
    assert.equal(f.sent[0][1].serverOrigin, 'https://mail.example.test');
    await f.mail.deliver({ recipient: f.mailbox.email, bytes, deliveryId: 'held', inbound: { sender: 'unknown@example.test' } });
    await f.mail.mobilePush.flush();
    assert.equal(f.sent.length, 1);
    assert.equal(f.store.forMailbox(f.mailbox.id).list('quarantine').length, 1);
});
test('pending notifications recover from encrypted storage and revoked sessions cannot receive them', async t => {
    const f = await fixture(t);
    await f.mail.mobilePush.register(f.principal, f.data);
    await f.mail.mobilePush.close();
    const bytes = Buffer.from('Subject: durable\r\n\r\nbody');
    await f.mail.deliver({ recipient: f.mailbox.email, bytes, deliveryId: 'restart' });
    assert.equal(f.store.list(push.QUEUE).length, 1);
    await f.store.close();
    const restored = await new MailStore({ runDirectory: f.directory,
        kv: require('./helpers/kv')({ backend: f.kv.backend, key: f.kv.gek }) }).open();
    assert.equal(restored.list(push.QUEUE).length, 1);
    f.session.revoked = true;
    const mail = new MailService(restored);
    mail.configuration = { publicOrigin: 'https://mail.example.test' };
    mail.mobilePush = await createMobilePush({ common: f.common, mail, config: { enabled: true },
        send: async () => assert.fail('revoked session must not receive push') });
    await mail.mobilePush.flush();
    await mail.mobilePush.close();
    assert.equal(restored.list(push.QUEUE).length, 0);
    await restored.close();
});
test('a failed mailbox commit cannot emit a notification', async t => {
    const f = await fixture(t);
    await f.mail.mobilePush.register(f.principal, f.data);
    const write = f.kv.setDurable.bind(f.kv);
    f.kv.setDurable = async (key, value) => {
        if (key === 'coremx:v2:head') throw new Error('Injected durable commit failure');
        return write(key, value);
    };
    await assert.rejects(f.mail.deliver({ recipient: f.mailbox.email,
        bytes: Buffer.from('Subject: failed\r\n\r\nbody'), deliveryId: 'failed' }), /Injected/);
    await f.mail.mobilePush.flush();
    assert.equal(f.sent.length, 0);
    assert.equal(f.store.list(push.QUEUE).length, 0);
});
