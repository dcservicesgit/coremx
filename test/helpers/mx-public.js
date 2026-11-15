'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const readline = require('node:readline');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { forMail } = require('../../server/coremx/mx-worker');
const binary = process.env.COREMX_MX_TEST_BINARY || path.resolve('.cache/cargo-mx/debug/coremx-mx');
async function certificates(t) {
    const dir = await fs.mkdtemp(path.resolve('.cache/mx-cert-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const run = (args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    run([
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        'ca.key',
        '-out',
        'ca.pem',
        '-days',
        '2',
        '-subj',
        '/CN=CoreMX Test CA'
    ]);
    run([
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        'key.pem',
        '-out',
        'leaf.csr',
        '-subj',
        '/CN=mx.test'
    ]);
    await fs.writeFile(
        path.join(dir, 'ext'),
        'subjectAltName=DNS:mx.test,DNS:relay.test,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n'
    );
    run([
        'x509',
        '-req',
        '-in',
        'leaf.csr',
        '-CA',
        'ca.pem',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-out',
        'cert.pem',
        '-days',
        '2',
        '-extfile',
        'ext'
    ]);
    return {
        ca: path.join(dir, 'ca.pem'),
        certificate: path.join(dir, 'cert.pem'),
        privateKey: path.join(dir, 'key.pem'),
        dir
    };
}
async function gateway(t, mail, config) {
    const dir = await fs.mkdtemp(path.resolve('.cache/mx-public-'));
    const socketPath = path.join(dir, 'mx.sock');
    const filename = path.join(dir, 'config.json');
    await fs.writeFile(
        filename,
        JSON.stringify({ bind: '127.0.0.1:0', hostname: 'mx.test', ...config, workerSocket: socketPath })
    );
    const child = spawn(binary, [], {
        env: { ...process.env, COREMX_MX_CONFIG: filename },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let error = '';
    child.stderr.on('data', (bytes) => (error += bytes));
    let worker;
    t.after(async () => {
        worker?.close();
        if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill();
            await exit;
        }
        await fs.rm(dir, { recursive: true, force: true });
    });
    const stdout = readline.createInterface({ input: child.stdout });
    const ready = await Promise.race([
        once(stdout, 'line').then(([line]) => JSON.parse(line)),
        once(child, 'exit').then(() => {
            throw new Error(error);
        })
    ]);
    worker = forMail(mail, socketPath);
    for (let i = 0; i < 100 && !worker.ready; i++) await new Promise((r) => setTimeout(r, 20));
    if (!worker.ready) throw new Error('MX worker not ready');
    return { worker, port: Number(ready.listen.split(':').at(-1)), dir };
}
async function client(t, port) {
    let socket = net.createConnection({ host: '127.0.0.1', port });
    socket.on('error', () => {});
    let reader = readline.createInterface({ input: socket }),
        lines = reader[Symbol.asyncIterator]();
    t.after(() => socket.destroy());
    const api = {
        get socket() {
            return socket;
        },
        async read() {
            const output = [];
            for (;;) {
                const { value, done } = await lines.next();
                if (done) throw new Error('SMTP closed');
                output.push(value);
                if (!/^\d{3}-/.test(value)) return output.join('\n');
            }
        },
        async command(value) {
            socket.write(value + '\r\n');
            return api.read();
        },
        async starttls(ca) {
            const response = await api.command('STARTTLS');
            if (!response.startsWith('220')) throw new Error(response);
            reader.close();
            socket = tls.connect({ socket, ca: await fs.readFile(ca), servername: 'mx.test' });
            await once(socket, 'secureConnect');
            reader = readline.createInterface({ input: socket });
            lines = reader[Symbol.asyncIterator]();
        }
    };
    await api.read();
    return api;
}
async function relay(t, cert, { implicit = false, auth = true, starttls = true, mechanism = 'PLAIN', dataDelayMs = 0 } = {}) {
    const options = { key: await fs.readFile(cert.privateKey), cert: await fs.readFile(cert.certificate) };
    const context = tls.createSecureContext(options);
    const sockets = new Set(),
        received = [],
        commands = [];
    function attach(socket, greeting = true) {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => sockets.delete(socket));
        if (greeting) socket.write('220 relay.test\r\n');
        const reader = readline.createInterface({ input: socket });
        reader.on('error', () => {});
        let data = false,
            body = '',
            authenticated = !auth,
            login = 0;
        reader.on('line', (line) => {
            if (data) {
                if (line === '.') {
                    data = false;
                    received.push(body);
                    body = '';
                    socket.write('250 2.0.0 Accepted\r\n');
                } else body += line.replace(/^\./, '') + '\r\n';
                return;
            }
            if (login) {
                if (login === 1) {
                    authenticated = Buffer.from(line, 'base64').toString() === 'test-user';
                    login = 2;
                    socket.write('334 UGFzc3dvcmQ6\r\n');
                } else {
                    authenticated =
                        authenticated && Buffer.from(line, 'base64').toString() === 'test-password';
                    login = 0;
                    socket.write(authenticated ? '235 Authenticated\r\n' : '535 Authentication failed\r\n');
                }
                return;
            }
            commands.push(line.startsWith('AUTH') ? 'AUTH' : line);
            if (line.startsWith('EHLO'))
                socket.write(
                    '250-relay.test\r\n250-8BITMIME\r\n' +
                        (!socket.encrypted && starttls ? '250-STARTTLS\r\n' : '') +
                        (socket.encrypted ? '250-AUTH ' + mechanism + '\r\n' : '') +
                        '250 SIZE 33554432\r\n'
                );
            else if (line === 'STARTTLS' && starttls && !socket.encrypted) {
                socket.write('220 Ready\r\n');
                reader.close();
                attach(new tls.TLSSocket(socket, { isServer: true, secureContext: context }), false);
            } else if (line === 'AUTH LOGIN' && socket.encrypted) {
                login = 1;
                socket.write('334 VXNlcm5hbWU6\r\n');
            } else if (line.startsWith('AUTH PLAIN ') && socket.encrypted) {
                authenticated =
                    Buffer.from(line.slice(11), 'base64').toString() === '\0test-user\0test-password';
                socket.write(authenticated ? '235 Authenticated\r\n' : '535 Authentication failed\r\n');
            } else if (line.startsWith('MAIL') && !authenticated) socket.write('530 Authenticate first\r\n');
            else if (line.startsWith('RCPT TO:<reject')) socket.write('550 Rejected\r\n');
            else if (line.startsWith('RCPT TO:<later')) socket.write('450 Deferred\r\n');
            else if (line === 'DATA') {
                data = true;
                socket.write('354 Continue\r\n');
                if (dataDelayMs) {
                    socket.pause();
                    setTimeout(() => socket.resume(), dataDelayMs);
                }
            } else if (line === 'QUIT') socket.end('221 Bye\r\n');
            else socket.write('250 OK\r\n');
        });
    }
    const server = implicit
        ? tls.createServer(options, (socket) => attach(socket))
        : net.createServer((socket) => attach(socket));
    server.on('tlsClientError', () => {});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((r) => server.close(r));
    });
    return { port: server.address().port, received, commands };
}
module.exports = { certificates, gateway, client, relay };
