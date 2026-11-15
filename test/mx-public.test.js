'use strict';
const test = require('node:test'),
    assert = require('node:assert/strict'),
    fs = require('node:fs/promises'),
    crypto = require('node:crypto');
const fixture = require('./helpers/mail'),
    dnsFixture = require('./helpers/dns');
const { certificates, gateway, client, relay } = require('./helpers/mx-public');
const { Webmail } = require('../server/coremx/webmail');
const raw = Buffer.from(
    'From: alice@example.test\r\nTo: good@destination.test\r\nSubject: Transport test\r\n\r\nPrivate body\r\n'
);
async function smtpMessage(c, from, recipients, bytes) {
    assert.match(await c.command('MAIL FROM:<' + from + '> SIZE=' + bytes.length), /^250/);
    for (const to of recipients) assert.match(await c.command('RCPT TO:<' + to + '>'), /^250/);
    assert.match(await c.command('DATA'), /^354/);
    return c.command(bytes.toString().replace(/(^|\r\n)\./g, '$1..') + '.');
}
test(
    'STARTTLS resets envelope state and commits all recipients with SPF results',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            dns = await dnsFixture(t, { 'example.test': { 16: ['v=spf1 ip4:127.0.0.1 -all'] } });
        const bob = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
        const g = await gateway(t, f.mail, {
            dnsServer: dns.server,
            tls: { ...cert, dir: undefined, ca: undefined, requireTls: true }
        });
        const c = await client(t, g.port);
        assert.match(await c.command('EHLO sender.test'), /STARTTLS/);
        assert.match(await c.command('MAIL FROM:<alice@example.test>'), /^530/);
        await c.starttls(cert.ca);
        assert.match(await c.command('MAIL FROM:<alice@example.test>'), /^503/);
        assert.doesNotMatch(await c.command('EHLO sender.test'), /STARTTLS/);
        assert.match(await smtpMessage(c, 'alice@example.test', [f.box.email, bob.email], raw), /^250/);
        for (const box of [f.box, bob]) {
            const scope = f.store.forMailbox(box.id);
            assert.equal(scope.list('messages').length, 0);
            const held = scope.list('quarantine')[0];
            assert.equal(held.authentication.spf.result, 'pass');
            assert.equal(held.authentication.tls, true);
            assert.equal(held.authentication.peer, '127.0.0.1');
        }
    }
);
test(
    'STARTTLS and implicit TLS relays authenticate and route all outbound recipients through relay',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            dns = await dnsFixture(t);
        const password = cert.dir + '/password';
        await fs.writeFile(password, 'test-password\n', { mode: 0o600 });
        for (const implicit of [false, true]) {
            const upstream = await relay(t, cert, { implicit, mechanism: implicit ? 'LOGIN' : 'PLAIN' });
            const g = await gateway(t, f.mail, {
                dnsServer: dns.server,
                caFile: cert.ca,
                delivery: {
                    mode: 'relay',
                    relay: {
                        host: '127.0.0.1',
                        port: upstream.port,
                        tls: implicit ? 'implicit' : 'starttls',
                        username: 'test-user',
                        passwordFile: password
                    }
                }
            });
            assert.equal(await g.worker.verify(), true);
            const results = await g.worker.attempt({
                sender: f.box.email,
                recipients: ['good@one.test', 'reject@two.test', 'later@three.test'],
                bytes: raw
            });
            assert.deepEqual(
                results.map((r) => r.state),
                ['accepted', 'rejected', 'deferred']
            );
            assert.equal(upstream.received[0], raw.toString());
            assert.ok(upstream.commands.includes('AUTH'));
            assert.equal(dns.queries.filter((q) => q.type === 15).length, 0);
            g.worker.close();
        }
    }
);
test(
    'TLS SMTP drains attachment data under backpressure before waiting for the final reply',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t), cert = await certificates(t), dns = await dnsFixture(t);
        for (const implicit of [false, true]) {
            const upstream = await relay(t, cert, { implicit, auth: false, dataDelayMs: 100 });
            const g = await gateway(t, f.mail, {
                dnsServer: dns.server,
                caFile: cert.ca,
                delivery: {
                    mode: 'relay',
                    relay: { host: '127.0.0.1', port: upstream.port, tls: implicit ? 'implicit' : 'starttls' }
                }
            });
            for (const size of [65536, 4 * 1024 * 1024]) {
                const content = Buffer.alloc(size);
                for (let index = 0; index < size; index++) content[index] = index % 256;
                const bytes = await require('../server/coremx/mime').compose({
                    from: f.box.email,
                    to: 'good@destination.test',
                    subject: 'TLS attachment fixture',
                    text: 'Exact binary attachment',
                    attachments: [{ filename: 'proof.bin', content }]
                });
                let timer;
                const results = await Promise.race([
                    g.worker.attempt({ sender: f.box.email, recipients: ['good@destination.test'], bytes }),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error('TLS final acknowledgement stalled after DATA')), 5000);
                    })
                ]).finally(() => clearTimeout(timer));
                assert.equal(results[0].state, 'accepted');
                assert.equal(upstream.received.at(-1), bytes.toString());
                const decoded = await f.mail.parse(Buffer.from(upstream.received.at(-1)));
                assert.deepEqual(decoded.attachments[0].content, content);
            }
            g.worker.close();
        }
    }
);
test(
    'relay certificate failure and missing STARTTLS never send credentials or message data',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            dns = await dnsFixture(t);
        const password = cert.dir + '/password';
        await fs.writeFile(password, 'test-password');
        for (const starttls of [true, false]) {
            const upstream = await relay(t, cert, { starttls });
            const g = await gateway(t, f.mail, {
                dnsServer: dns.server,
                delivery: {
                    mode: 'relay',
                    relay: {
                        host: '127.0.0.1',
                        port: upstream.port,
                        tls: 'starttls',
                        username: 'test-user',
                        passwordFile: password
                    }
                }
            });
            const result = await g.worker.attempt({
                sender: f.box.email,
                recipients: ['good@one.test'],
                bytes: raw
            });
            assert.equal(result[0].state, 'deferred');
            assert.equal(upstream.received.length, 0);
            assert.equal(upstream.commands.includes('AUTH'), false);
            g.worker.close();
        }
    }
);
test(
    'direct delivery orders MX hosts, falls back, handles null MX/NXDOMAIN and implicit MX',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            upstream = await relay(t, cert, { auth: false, starttls: false });
        const dns = await dnsFixture(t, {
            'destination.test': {
                15: [
                    [20, 'backup.test'],
                    [10, 'unreachable.test']
                ]
            },
            'unreachable.test': { 1: ['127.0.0.2'] },
            'backup.test': { 1: ['127.0.0.1'] },
            'null.test': { 15: [[0, '.']] },
            'missing.test': { rcode: 3 },
            'implicit.test': { 1: ['127.0.0.1'] }
        });
        const g = await gateway(t, f.mail, {
            dnsServer: dns.server,
            delivery: { mode: 'direct', allowPrivateNetworks: true, port: upstream.port }
        });
        const results = await g.worker.attempt({
            sender: f.box.email,
            recipients: [
                'good@destination.test',
                'good@null.test',
                'good@missing.test',
                'good@implicit.test'
            ],
            bytes: raw
        });
        assert.deepEqual(
            results.map((r) => r.state),
            ['accepted', 'rejected', 'rejected', 'accepted']
        );
        assert.equal(results[1].code, 556);
        assert.equal(results[2].code, 550);
        assert.equal(upstream.received.length, 2);
        const mx = dns.queries.filter((q) => q.type === 15).map((q) => q.name);
        assert.ok(mx.includes('destination.test'));
    }
);
test(
    'direct DNS destinations cannot connect to private networks by default',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            upstream = await relay(t, cert, { auth: false, starttls: false });
        const dns = await dnsFixture(t, {
            'destination.test': { 15: [[10, 'internal.test']] },
            'internal.test': { 1: ['127.0.0.1'] }
        });
        const g = await gateway(t, f.mail, {
            dnsServer: dns.server,
            delivery: { mode: 'direct', port: upstream.port }
        });
        const result = await g.worker.attempt({
            sender: f.box.email,
            recipients: ['good@destination.test'],
            bytes: raw
        });
        assert.equal(result[0].state, 'deferred');
        assert.equal(upstream.commands.length, 0);
    }
);
test(
    'inbound DKIM verification uses DNS keys and original bytes; spoofed headers cannot bypass review',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            dns = await dnsFixture(t, { 'example.test': { 16: ['v=spf1 -all'] } });
        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        dns.records['test._domainkey.example.test'] = { 16: ['v=DKIM1; k=rsa; p=' + publicKey] };
        const signer = require('../server/coremx/central')('node_modules/nodemailer/lib/dkim/sign');
        const bodyHash = crypto.createHash('sha256').update('Private body\r\n').digest('base64');
        const headers = raw
            .toString()
            .split('\r\n\r\n')[0]
            .split('\r\n')
            .map((line) => ({ key: line.split(':')[0].toLowerCase(), line }));
        const signature = signer(headers, 'sha256', bodyHash, {
            domainName: 'example.test',
            keySelector: 'test',
            privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
        });
        assert.ok(signature);
        const signed = Buffer.concat([Buffer.from(signature + '\r\n'), raw]);
        const g = await gateway(t, f.mail, { dnsServer: dns.server });
        const web = new Webmail(f.mail, f.auth);
        await web.handle('inbound', { action: 'rule', sender: f.box.email, value: 'allow' });
        const c = await client(t, g.port);
        await c.command('EHLO sender.test');
        assert.match(await smtpMessage(c, f.box.email, [f.box.email], signed), /^250/);
        const delivered = f.scope.list('messages')[0];
        assert.equal(delivered.authentication.spf.result, 'fail');
        assert.equal(delivered.authentication.dkim[0].result, 'pass');
        assert.equal(f.scope.list('quarantine').length, 0);
        const tampered = Buffer.from(
            'Authentication-Results: mx.test; dkim=pass; spf=pass\r\n' +
                signed.toString().replace('Private body', 'Altered body')
        );
        assert.match(await smtpMessage(c, f.box.email, [f.box.email], tampered), /^250/);
        const held = f.scope.list('quarantine')[0];
        assert.equal(held.authentication.dkim[0].result, 'fail');
        assert.equal(held.authentication.spf.result, 'fail');
        const preview = await web.handle('inbound', { action: 'read', id: held.id });
        assert.equal(preview.authentication.dkim[0].result, 'fail');
    }
);
test(
    'SPF evaluates DNS mechanisms, redirects, errors and the null-sender HELO identity',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            dns = await dnsFixture(t, {
                'include.test': { 16: ['v=spf1 include:allow.test -all'] },
                'allow.test': { 16: ['v=spf1 ip4:127.0.0.0/8 -all'] },
                'redirect.test': { 16: ['v=spf1 redirect=allow.test'] },
                'a.test': { 16: ['v=spf1 a -all'], 1: ['127.0.0.1'] },
                'mx.test': { 16: ['v=spf1 mx -all'], 15: [[10, 'host.test']] },
                'host.test': { 1: ['127.0.0.1'] },
                'exists.test': { 16: ['v=spf1 exists:host.test -all'] },
                'soft.test': { 16: ['v=spf1 ~all'] },
                'neutral.test': { 16: ['v=spf1 ?all'] },
                'broken.test': { 16: ['v=spf1 +all', 'v=spf1 -all'] },
                'error.test': { rcode: 2 },
                'badinclude.test': { 16: ['v=spf1 include:broken.test -all'] },
                'badredirect.test': { 16: ['v=spf1 redirect=broken.test'] },
                'loop.test': { 16: ['v=spf1 include:loop.test -all'] }
            });
        const g = await gateway(t, f.mail, { dnsServer: dns.server });
        const c = await client(t, g.port);
        await c.command('EHLO allow.test');
        for (const [domain, result] of [
            ['include', 'pass'],
            ['redirect', 'pass'],
            ['a', 'pass'],
            ['mx', 'pass'],
            ['exists', 'pass'],
            ['soft', 'softfail'],
            ['neutral', 'neutral'],
            ['broken', 'permerror'],
            ['badinclude', 'permerror'],
            ['badredirect', 'permerror'],
            ['error', 'temperror'],
            ['loop', 'permerror'],
            ['missing', 'none'],
            ['', 'pass']
        ]) {
            const before = new Set(f.scope.list('quarantine').map((m) => m.id));
            assert.match(
                await smtpMessage(c, domain ? 'sender@' + domain + '.test' : '', [f.box.email], raw),
                /^250/
            );
            const held = f.scope.list('quarantine').find((m) => !before.has(m.id));
            assert.equal(held.authentication.spf.result, result, domain || 'null sender');
            assert.equal(held.authentication.heloSpf.result, 'pass');
        }
    }
);
test(
    'requiring TLS for direct delivery defers recipients when MX does not offer STARTTLS',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            upstream = await relay(t, cert, { auth: false, starttls: false });
        const dns = await dnsFixture(t, {
            'destination.test': { 15: [[10, 'host.test']] },
            'host.test': { 1: ['127.0.0.1'] }
        });
        const g = await gateway(t, f.mail, {
            dnsServer: dns.server,
            delivery: { mode: 'direct', allowPrivateNetworks: true, requireTls: true, port: upstream.port }
        });
        const result = await g.worker.attempt({
            sender: f.box.email,
            recipients: ['good@destination.test'],
            bytes: raw
        });
        assert.equal(result[0].state, 'deferred');
        assert.equal(upstream.received.length, 0);
    }
);

test(
    'DKIM verifies Ed25519 and handles multiple, expired, missing-key and partial signatures',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            dns = await dnsFixture(t, { 'example.test': { 16: ['v=spf1 -all'] } });
        const keys = crypto.generateKeyPairSync('ed25519');
        dns.records['ed._domainkey.example.test'] = {
            16: [
                'v=DKIM1; k=ed25519; p=' +
                    Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
            ]
        };
        const [header, body] = raw.toString().split('\r\n\r\n');
        function signature({ extra = '', selector = 'ed', length } = {}) {
            const hash = crypto
                .createHash('sha256')
                .update(length ? body.slice(0, length) : body)
                .digest('base64');
            const prefix = `DKIM-Signature: v=1; a=ed25519-sha256; c=simple/simple; d=example.test; s=${selector}; h=from:to:subject; bh=${hash}; ${extra}b=`;
            const digest = crypto
                .createHash('sha256')
                .update(header + '\r\n' + prefix)
                .digest();
            return prefix + crypto.sign(null, digest, keys.privateKey).toString('base64') + '\r\n';
        }
        const g = await gateway(t, f.mail, { dnsServer: dns.server });
        const c = await client(t, g.port);
        await c.command('EHLO sender.test');
        const web = new Webmail(f.mail, f.auth);
        await web.handle('inbound', { action: 'rule', sender: f.box.email, value: 'allow' });
        const valid = signature();
        assert.match(await smtpMessage(c, f.box.email, [f.box.email], Buffer.from(valid + raw)), /^250/);
        assert.equal(f.scope.list('messages')[0].authentication.dkim[0].result, 'pass');
        for (const options of [
            { extra: 't=1; x=2; ' },
            { selector: 'missing' },
            { extra: 'l=5; ', length: 5 }
        ]) {
            const before = new Set(f.scope.list('quarantine').map((m) => m.id));
            assert.match(
                await smtpMessage(c, f.box.email, [f.box.email], Buffer.from(signature(options) + raw)),
                /^250/
            );
            const held = f.scope.list('quarantine').find((m) => !before.has(m.id));
            assert.ok(held, 'invalid or partial signature must not bypass review');
            assert.ok(held.authentication.dkim.every((r) => r.result !== 'pass' || r.bodyLengthLimited));
        }
        assert.match(
            await smtpMessage(
                c,
                f.box.email,
                [f.box.email],
                Buffer.from(signature({ extra: 't=1; x=2; ' }) + valid + raw)
            ),
            /^250/
        );
        assert.equal(f.scope.list('messages').length, 2);
        assert.ok(f.scope.list('messages').some((m) => m.authentication.dkim.length === 2));
    }
);

test(
    'a trusted certificate for another hostname cannot authenticate the relay',
    { timeout: 20000 },
    async (t) => {
        const f = await fixture(t),
            cert = await certificates(t),
            upstream = await relay(t, cert);
        const dns = await dnsFixture(t, { 'wrong.test': { 1: ['127.0.0.1'] } });
        const password = cert.dir + '/password';
        await fs.writeFile(password, 'test-password');
        const g = await gateway(t, f.mail, {
            dnsServer: dns.server,
            caFile: cert.ca,
            delivery: {
                mode: 'relay',
                relay: {
                    host: 'wrong.test',
                    port: upstream.port,
                    tls: 'starttls',
                    username: 'test-user',
                    passwordFile: password
                }
            }
        });
        const result = await g.worker.attempt({
            sender: f.box.email,
            recipients: ['good@destination.test'],
            bytes: raw
        });
        assert.equal(result[0].state, 'deferred');
        assert.equal(upstream.commands.includes('AUTH'), false);
        assert.equal(upstream.received.length, 0);
    }
);
