'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./helpers/mail');
const controller = require('../server/coremx/controller');
const { Webmail } = require('../server/coremx/webmail');
function admin(f) {
    const common = {
        coremxMail: f.mail,
        dbmgr: { findSingle: async () => ({ assurance: 'webauthn_uv' }) },
        registration: { isMasterCompanyAdmin: async () => true }
    };
    return (handle, data) =>
        controller.handler(common, handle, {
            thisdevice: { eguid: 'session', assurance: 'webauthn_uv', user: { eguid: 'alice' } },
            Payload: { data }
        });
}
test('admin updates preserve changes committed while the update is queued', async (t) => {
    const f = await fixture(t),
        call = admin(f);
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const concurrent = f.store.transaction('concurrent', async (store) => {
        await gate;
        return [
            {
                collection: 'mailboxes',
                id: f.box.id,
                value: {
                    ...store.get('mailboxes', f.box.id),
                    usedBytes: 12345,
                    devicePolicy: { AttachmentsEnabled: 0 }
                }
            }
        ];
    });
    const update = call('updateMailbox', { mailbox: f.box.id, quotaBytes: 100000 });
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await concurrent;
    assert.equal((await update).status, 100);
    const box = f.store.get('mailboxes', f.box.id);
    assert.equal(box.usedBytes, 12345);
    assert.deepEqual(box.devicePolicy, { AttachmentsEnabled: 0 });
});
test('aliases and mailboxes share an atomic address namespace, including disabled mailboxes', async (t) => {
    const f = await fixture(t),
        call = admin(f);
    assert.equal(
        (await call('createAlias', { email: 'sales@example.test', target: f.box.email })).status,
        100
    );
    await assert.rejects(
        f.mail.createMailbox({ email: 'sales@example.test', owner: 'sales' }),
        /Address already exists/
    );
    const results = await Promise.all([
        call('createAlias', { email: 'race@example.test', target: f.box.email }),
        call('createAlias', { email: 'race@example.test', target: f.box.email })
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [100, 400]);
    await call('updateMailbox', { mailbox: f.box.id, quotaBytes: f.box.quotaBytes, enabled: false });
    const other = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    assert.equal((await call('createAlias', { email: f.box.email, target: other.email })).status, 400);
});
test('incoming delivery respects pending send reservations', async (t) => {
    const f = await fixture(t);
    const raw = Buffer.from('From: alice@example.test\r\nTo: bob@example.test\r\n\r\n' + 'x'.repeat(1000));
    await admin(f)('updateMailbox', { mailbox: f.box.id, quotaBytes: raw.length + 10 });
    await f.mail.submit(f.auth, raw, 'send');
    await assert.rejects(f.mail.deliver({ recipient: f.box.email, bytes: raw, deliveryId: 'in' }), /quota/);
    await f.mail.flushOutbox({ sendMail: async () => ({ accepted: ['bob@example.test'], rejected: [] }) });
    assert.equal(f.store.get('mailboxes', f.box.id).usedBytes, raw.length);
});
test('sending a saved web draft credits the replaced draft before quota validation', async (t) => {
    const f = await fixture(t),
        web = new Webmail(f.mail, f.auth);
    const data = { to: 'bob@example.test', subject: 'draft', text: 'x'.repeat(1000) };
    const draft = await web.draft(data);
    const size = f.scope.get('messages', draft.id).size;
    await admin(f)('updateMailbox', { mailbox: f.box.id, quotaBytes: size + 200 });
    assert.deepEqual(
        await web.send({ ...data, id: draft.id, revision: draft.revision, clientId: 'send-draft' }),
        { queued: true }
    );
    assert.equal(f.store.get('mailboxes', f.box.id).usedBytes, 0);
});

test('permanent SMTP failures remain visible, hold quota, and can be retried or cancelled', async (t) => {
    const f = await fixture(t),
        web = new Webmail(f.mail, f.auth);
    const raw = Buffer.from('From: alice@example.test\r\nTo: bob@example.test\r\n\r\nhello');
    await f.mail.submit(f.auth, raw, 'failure');
    await f.mail.flushOutbox({
        sendMail: async () => {
            throw Object.assign(new Error('Rejected'), { responseCode: 550 });
        }
    });
    let entry = (await web.handle('outbox', {})).items[0];
    assert.equal(entry.status, 'failed');
    assert.equal(entry.lastError.responseCode, 550);
    assert.equal(entry.blob, undefined);
    assert.equal(require('../server/coremx/quota').reserved(f.scope), raw.length);
    await web.handle('outbox', { id: entry.id, action: 'retry' });
    assert.equal(f.scope.get('outbox', entry.id).status, 'pending');
    await web.handle('outbox', { id: entry.id, action: 'cancel' });
    assert.equal(require('../server/coremx/quota').reserved(f.scope), 0);
    assert.equal((await web.handle('outbox', {})).total, 0);
    assert.equal(f.scope.get('messages', entry.id).draft, true);
    assert.equal(f.store.get('mailboxes', f.box.id).usedBytes, raw.length);
});

test('owner transfer revokes devices, rejects queued old-owner writes and audits the same commit', async (t) => {
    const f = await fixture(t),
        call = admin(f);
    const transfer = await call('updateMailbox', {
        mailbox: f.box.id,
        owner: 'bob',
        quotaBytes: f.box.quotaBytes
    });
    assert.equal(transfer.status, 100);
    assert.ok(f.store.list('devices', (d) => d.mailbox === f.box.id).every((d) => d.revoked));
    const box = f.store.get('mailboxes', f.box.id);
    const audit = f.store.list('audit', (a) => a.action === 'updateMailbox')[0];
    assert.equal(audit.revision, box.revision);
    const web = new Webmail(f.mail, { ...f.auth, device: { id: 'web:alice' } });
    await assert.rejects(
        web.handle('draft', { to: 'bob@example.test', subject: 'stale', text: 'stale' }),
        /Mailbox unavailable/
    );
    await assert.rejects(f.mail.issueDevice(f.box, 'stale'), /Mailbox unavailable/);
});

test('revocation while first device binding is queued cannot finish authentication', async (t) => {
    const f = await fixture(t),
        credential = await f.mail.issueDevice(f.box, 'unbound');
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const pending = f.store.transaction('gate', async () => {
        await gate;
        return [];
    });
    const revoked = f.mail.revokeDevice(credential.id);
    const authentication = f.mail.authenticate(
        'Basic ' + Buffer.from(f.box.email + ':' + credential.secret).toString('base64'),
        'bind-race',
        'newPhone'
    );
    release();
    await pending;
    await revoked;
    assert.equal(await authentication, null);
});

test('address removal protects occupied domains and permits safe address reuse', async (t) => {
    const f = await fixture(t),
        call = admin(f);
    const domain = f.store.list('domains')[0];
    assert.equal((await call('removeDomain', { id: domain.id })).status, 400);
    const alias = await call('createAlias', { email: 'sales@example.test', target: f.box.email });
    assert.equal((await call('removeAlias', { id: alias.payload.id })).status, 100);
    await f.mail.createMailbox({ email: 'sales@example.test', owner: 'sales' });
    await call('createDomain', { domain: 'unused.test' });
    const unused = f.store.list('domains', (d) => d.name === 'unused.test')[0];
    assert.equal((await call('removeDomain', { id: unused.id })).status, 100);
    assert.equal((await call('createDomain', { domain: 'unused.test' })).status, 100);
    assert.ok(f.store.get('domains', unused.id));
});

test('partial submission retries only recipients the SMTP server did not accept', async (t) => {
    const f = await fixture(t);
    const raw = Buffer.from(
        'From: alice@example.test\r\nTo: bob@example.test, carol@example.test\r\n\r\nhello'
    );
    await f.mail.submit(f.auth, raw, 'partial');
    await f.mail.flushOutbox({
        sendMail: async () => ({ accepted: ['bob@example.test'], rejected: ['carol@example.test'] })
    });
    const entry = f.scope.list('outbox')[0];
    assert.deepEqual(entry.recipients, ['carol@example.test']);
    await new Webmail(f.mail, f.auth).handle('outbox', { id: entry.id, action: 'retry' });
    await f.mail.flushOutbox({
        sendMail: async (message) => {
            assert.deepEqual(message.envelope.to, ['carol@example.test']);
            return { accepted: ['carol@example.test'] };
        }
    });
    assert.equal(f.scope.get('outbox', entry.id).status, 'queued');
    assert.deepEqual(f.scope.get('outbox', entry.id).deliveredRecipients, [
        'bob@example.test',
        'carol@example.test'
    ]);
    assert.equal(f.scope.list('messages').length, 1);
});
test('a claimed submission cannot be cancelled and disabled mailboxes do not send', async (t) => {
    const f = await fixture(t),
        web = new Webmail(f.mail, f.auth);
    const raw = Buffer.from('From: alice@example.test\r\nTo: bob@example.test\r\n\r\nhello');
    await f.mail.submit(f.auth, raw, 'claim');
    const entry = f.scope.list('outbox')[0];
    await f.mail.flushOutbox({
        sendMail: async () => {
            await assert.rejects(web.handle('outbox', { id: entry.id, action: 'cancel' }), /already sending/);
            return { accepted: ['bob@example.test'], rejected: [] };
        }
    });
    await f.mail.submit(f.auth, raw, 'disabled');
    await admin(f)('updateMailbox', { mailbox: f.box.id, quotaBytes: f.box.quotaBytes, enabled: false });
    await f.mail.flushOutbox({
        sendMail: async () => {
            assert.fail('disabled mailbox sent mail');
        }
    });
    assert.equal(f.scope.list('outbox', (e) => e.status === 'pending').length, 1);
});

test('upload validation precedes blob writes and chunk retries do not grow storage', async (t) => {
    const f = await fixture(t),
        web = new Webmail(f.mail, f.auth);
    const count = f.store.blobCatalog.size;
    await assert.rejects(web.upload({ id: 'test-upload', index: 1, base64: 'aGVsbG8=' }), /Start upload/);
    assert.equal(f.store.blobCatalog.size, count);
    const data = { id: 'test-upload', index: 0, base64: 'aGVsbG8=' };
    await web.upload(data);
    await web.upload(data);
    assert.equal(f.store.blobCatalog.size, count + 1);
    await assert.rejects(web.upload({ ...data, base64: 'd29ybGQ=' }), /already committed/);
    assert.equal(f.store.blobCatalog.size, count + 1);
});

test('oversized message metadata is rejected before blob persistence or SMTP submission', async (t) => {
    const f = await fixture(t);
    const bytes = Buffer.from(
        'From: alice@example.test\r\nTo: bob@example.test\r\nSubject: ' + 'x'.repeat(9000) + '\r\n\r\nbody'
    );
    const blobs = f.store.blobCatalog.size;
    await assert.rejects(
        f.mail.deliver({ recipient: f.box.email, bytes, deliveryId: 'oversized' }),
        /header limit/
    );
    await assert.rejects(f.mail.submit(f.auth, bytes, 'oversized'), /header limit/);
    assert.equal(f.store.blobCatalog.size, blobs);
    assert.equal(f.scope.list('outbox').length, 0);
    // Limits on new ingestion do not make older, already stored mail unreadable.
    assert.equal((await f.mail.parse(bytes)).subject.length, 9000);
});
test('readiness checks KV round trips and SMTP availability and expires stale results', async (t) => {
    const f = await fixture(t);
    const { startHealth, status } = require('../server/coremx/health');
    let available = true;
    const health = startHealth(f.mail, {
        verify: async () => {
            if (!available) throw new Error('SMTP down');
        }
    });
    t.after(health.close);
    await health.check();
    assert.equal(status(f.mail).ready, true);
    available = false;
    await health.check();
    assert.equal(status(f.mail).ready, false);
    assert.equal(status(f.mail).storage, true);
    assert.equal(status(f.mail).submission, false);
    available = true;
    const durable = f.store.kv.setDurable.bind(f.store.kv);
    f.store.kv.setDurable = async () => { throw new Error('Durable writes unsupported'); };
    await health.check();
    assert.equal(status(f.mail).ready, false);
    assert.equal(status(f.mail).storage, false);
    assert.equal(status(f.mail).submission, true);
    f.store.kv.setDurable = durable;
    await health.check();
    assert.equal(status(f.mail).ready, true);
    f.mail.health.checkedAt -= 100000;
    assert.equal(status(f.mail).ready, false);
});

test('mixed native results persist across restart and retry only temporary recipient failures', async (t) => {
    const f = await fixture(t);
    await f.mail.submit(
        f.auth,
        Buffer.from(
            'From: alice@example.test\r\nTo: good@example.test, reject@example.test, later@example.test\r\n\r\nhello'
        ),
        'mixed'
    );
    await f.mail.flushOutbox({
        sendMail: async () => ({
            accepted: ['good@example.test'],
            deliveryResults: [
                { recipient: 'good@example.test', state: 'accepted', code: 250 },
                { recipient: 'reject@example.test', state: 'rejected', code: 550 },
                { recipient: 'later@example.test', state: 'deferred', code: 451 }
            ]
        })
    });
    let entry = f.scope.list('outbox')[0];
    assert.equal(entry.status, 'pending');
    await f.scope.transaction('ready', () => [
        { collection: 'outbox', id: entry.id, value: { ...entry, nextAttempt: 0 } }
    ]);
    await f.restart();
    await f.mail.flushOutbox({
        sendMail: async (message) => {
            assert.deepEqual(message.envelope.to, ['later@example.test']);
            return {
                accepted: ['later@example.test'],
                deliveryResults: [{ recipient: 'later@example.test', state: 'accepted', code: 250 }]
            };
        }
    });
    entry = f.scope.list('outbox')[0];
    assert.equal(entry.status, 'failed');
    assert.deepEqual(entry.recipients, ['reject@example.test']);
    assert.deepEqual(entry.deliveredRecipients, ['good@example.test', 'later@example.test']);
    await f.mail.flushOutbox({
        sendMail: async () => assert.fail('must not automatically retry rejected recipients')
    });
});
