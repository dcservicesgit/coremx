'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const readline = require('node:readline');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { forMail } = require('../server/coremx/mx-worker');
const fixture = require('./helpers/mail');
const binary = process.env.COREMX_MX_TEST_BINARY || path.resolve('.cache/cargo-mx/debug/coremx-mx');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(predicate) {
    for (let i = 0; i < 150; i++) {
        if (await predicate()) return;
        await delay(20);
    }
    throw new Error('Timed out waiting for MX interface');
}
async function gateway(t, relay = '127.0.0.1:10025') {
    await fs.access(binary);
    const directory = await fs.mkdtemp(path.resolve('.cache/mx-'));
    const socketPath = path.join(directory, 'mx.sock');
    const dns = await require('./helpers/dns')(t);
    const configFile = path.join(directory, 'mx.json');
    await fs.writeFile(
        configFile,
        JSON.stringify({
            bind: '127.0.0.1:0',
            workerSocket: socketPath,
            dnsServer: dns.server,
            delivery: {
                mode: 'relay',
                relay: { host: relay.split(':')[0], port: Number(relay.split(':')[1]), tls: 'none' }
            }
        })
    );
    const process = spawn(binary, [], {
        env: {
            ...global.process.env,
            COREMX_MX_CONFIG: configFile,
            COREMX_MX_BIND: '127.0.0.1:0',
            COREMX_MX_RELAY: relay,
            COREMX_MX_WORKER_SOCKET: socketPath
        }
    });
    let error = '';
    process.stderr.on('data', (b) => (error += b));
    t.after(async () => {
        if (process.exitCode === null && process.signalCode === null) {
            const exited = once(process, 'exit');
            process.kill();
            await exited;
        }
        await fs.rm(directory, { recursive: true, force: true });
    });
    const line = await Promise.race([
        once(readline.createInterface({ input: process.stdout }), 'line').then(([s]) => s),
        once(process, 'exit').then(() => {
            throw new Error(error);
        })
    ]);
    const port = Number(JSON.parse(line).listen.split(':').at(-1));
    return { port, socketPath, process };
}
async function client(t, port) {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    t.after(() => socket.destroy());
    const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
    async function read() {
        const result = await lines.next();
        if (result.done) throw new Error('SMTP closed');
        if (/^\d{3}-/.test(result.value)) return read();
        return result.value;
    }
    return {
        socket,
        read,
        async command(line) {
            socket.write(line + '\r\n');
            return read();
        }
    };
}
async function relay(t, final = '250 2.0.0 Accepted') {
    let body = '';
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.write('220 relay.test\r\n');
        let data = false;
        readline
            .createInterface({ input: socket })
            .on('error', () => {})
            .on('line', (line) => {
                if (data) {
                    if (line === '.') {
                        data = false;
                        if (final === 'disconnect') socket.destroy();
                        else socket.write(final + '\r\n');
                    } else body += line.replace(/^\./, '') + '\r\n';
                } else if (line.startsWith('RCPT TO:<reject'))
                    socket.write('550 5.1.1 No such recipient\r\n');
                else if (line.startsWith('RCPT TO:<later')) socket.write('450 4.2.0 Try later\r\n');
                else if (line === 'DATA') {
                    data = true;
                    socket.write('354 Continue\r\n');
                } else if (line === 'QUIT') socket.end('221 Bye\r\n');
                else socket.write('250 OK\r\n');
            });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        for (const s of sockets) s.destroy();
        await new Promise((resolve) => server.close(resolve));
    });
    return {
        address: '127.0.0.1:' + server.address().port,
        get body() {
            return body;
        }
    };
}
test('MX capabilities and public TLS requirement are explicit', () => {
    const caps = JSON.parse(execFileSync(binary, ['--capabilities']));
    assert.equal(caps.mxWorkerVersion, 2);
    assert.equal(caps.tls, true);
    assert.equal(caps.loopbackOnly, false);
    assert.throws(
        () =>
            execFileSync(binary, [], {
                env: { ...process.env, COREMX_MX_BIND: '0.0.0.0:2525' },
                stdio: 'pipe'
            }),
        /loopback/
    );
});
test(
    'native inbound fails closed, checks recipients and acknowledges durable held mail',
    { timeout: 15000 },
    async (t) => {
        const f = await fixture(t),
            g = await gateway(t);
        const absent = await client(t, g.port);
        assert.match(await absent.read(), /^421/);
        const worker = forMail(f.mail, g.socketPath);
        t.after(() => worker.close());
        await eventually(() => worker.ready);
        const smtp = await client(t, g.port);
        assert.match(await smtp.read(), /^220/);
        assert.match(await smtp.command('RCPT TO:<alice@example.test>'), /^503/);
        assert.match(await smtp.command('EHLO sender.test'), /^250/);
        assert.match(await smtp.command('MAIL FROM:<sender@example.test>'), /^250/);
        assert.match(await smtp.command('RCPT TO:<other@elsewhere.test>'), /^550/);
        assert.match(await smtp.command('RCPT TO:<alice@example.test>'), /^250/);
        assert.match(await smtp.command('DATA'), /^354/);
        const raw =
            'From: sender@example.test\r\nSubject: Native approval\r\n\r\n' +
            'long body\r\n'.repeat(10000) +
            '.dot\r\n';
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        const deliver = f.mail.deliverBatch.bind(f.mail);
        f.mail.deliverBatch = async (args) => {
            await gate;
            return deliver(args);
        };
        const response = smtp.command(raw.replace(/(^|\r\n)\./g, '$1..') + '.');
        let acknowledged = false;
        response.then(() => (acknowledged = true));
        await delay(80);
        assert.equal(acknowledged, false);
        release();
        assert.match(await response, /^250/);
        assert.equal(f.scope.list('messages').length, 0);
        assert.equal(f.scope.list('quarantine').length, 1);
        assert.equal(
            (await f.store.getBlob(f.scope.list('quarantine')[0].blob))
                .toString()
                .replace(/^Received:[^\r]*\r\n\t[^\r]*\r\n\t[^\r]*\r\n/, ''),
            raw
        );
        worker.close();
        await eventually(() => !worker.ready);
        const down = await client(t, g.port);
        assert.match(await down.read(), /^421/);
    }
);
test(
    'outbound bridge streams dot-stuffed mail and preserves per-recipient results',
    { timeout: 15000 },
    async (t) => {
        const f = await fixture(t),
            remote = await relay(t),
            g = await gateway(t, remote.address);
        const worker = forMail(f.mail, g.socketPath);
        t.after(() => worker.close());
        await eventually(() => worker.ready);
        assert.equal(await worker.verify(), true);
        const bytes = Buffer.from('From: alice@example.test\r\n\r\n' + '.private\r\n'.repeat(10000));
        const results = await worker.attempt({
            sender: f.box.email,
            recipients: ['good@example.test', 'reject@example.test', 'later@example.test'],
            bytes
        });
        assert.deepEqual(
            results.map((r) => r.state),
            ['accepted', 'rejected', 'deferred']
        );
        assert.equal(remote.body, bytes.toString());
        const invalid = await worker.attempt({
            sender: f.box.email,
            recipients: ['good@example.test'],
            bytes: Buffer.from('bare\nnewline\n')
        });
        assert.equal(invalid[0].state, 'rejected');
    }
);
test(
    'missing final SMTP reply is reported as uncertain and worker reconnects',
    { timeout: 15000 },
    async (t) => {
        const f = await fixture(t),
            remote = await relay(t, 'disconnect'),
            g = await gateway(t, remote.address);
        let worker = forMail(f.mail, g.socketPath);
        t.after(() => worker.close());
        await eventually(() => worker.ready);
        const result = await worker.attempt({
            sender: f.box.email,
            recipients: ['good@example.test'],
            bytes: Buffer.from('Subject: uncertain\r\n\r\nbody\r\n')
        });
        assert.equal(result[0].state, 'uncertain');
        worker.close();
        await delay(40);
        worker = forMail(f.mail, g.socketPath);
        await eventually(() => worker.ready);
        assert.equal(await worker.verify(), true);
    }
);

test(
    'native inbound rejects blocked senders and never acknowledges failed durable storage',
    { timeout: 15000 },
    async (t) => {
        const f = await fixture(t),
            g = await gateway(t);
        const { Webmail } = require('../server/coremx/webmail');
        await new Webmail(f.mail, f.auth).handle('inbound', {
            action: 'rule',
            sender: 'blocked@example.test',
            value: 'block'
        });
        const worker = forMail(f.mail, g.socketPath);
        t.after(() => worker.close());
        await eventually(() => worker.ready);
        const smtp = await client(t, g.port);
        await smtp.read();
        await smtp.command('EHLO sender.test');
        await smtp.command('MAIL FROM:<blocked@example.test>');
        assert.match(await smtp.command('RCPT TO:<alice@example.test>'), /^550/);
        await smtp.command('MAIL FROM:<sender@example.test>');
        await smtp.command('RCPT TO:<alice@example.test>');
        await smtp.command('DATA');
        assert.match(await smtp.command('From: blocked@example.test\r\n\r\nblocked body\r\n.'), /^550/);
        assert.equal(f.scope.list('quarantine').length, 0);
        await smtp.command('MAIL FROM:<sender@example.test>');
        await smtp.command('RCPT TO:<alice@example.test>');
        await smtp.command('DATA');
        f.mail.deliverBatch = async () => {
            throw new Error('Storage failure');
        };
        assert.match(await smtp.command('From: sender@example.test\r\n\r\nbody\r\n.'), /^451/);
        assert.equal(f.scope.list('quarantine').length, 0);
    }
);

test('incompatible workers and oversized SMTP lines fail closed', { timeout: 15000 }, async (t) => {
    const f = await fixture(t),
        g = await gateway(t);
    const wrong = net.createConnection({ path: g.socketPath });
    await once(wrong, 'connect');
    const closed = once(wrong, 'close');
    wrong.write('{"type":"workerHello","mxVersion":999}\n');
    await closed;
    const smtp = await client(t, g.port);
    assert.match(await smtp.read(), /^421/);
    const worker = forMail(f.mail, g.socketPath);
    t.after(() => worker.close());
    await eventually(() => worker.ready);
    const excessive = await client(t, g.port);
    await excessive.read();
    excessive.socket.on('error', () => {}); // Closing an unread oversized frame may reset TCP.
    const ended = new Promise((resolve) => excessive.socket.once('close', resolve));
    excessive.socket.write('A'.repeat(70000));
    await ended;
    assert.equal(f.scope.list('quarantine').length, 0);
});
