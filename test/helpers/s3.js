'use strict';
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { certificates } = require('./mx-public');
const S3 = require('../../server/coremx/central')('modules/s3');
const image = 'rustfs/rustfs@sha256:8cc9801755448b71a786705ce76692c77e14936cccd87cf2fc31842e58f4d1ff';

module.exports = async function fixture(t, { live = process.env.RUN_COREMX_S3_LIVE === '1', plaintext = process.env.COREMX_S3_TEST_HTTP === '1' } = {}) {
    const cert = await certificates(t);
    const access = 'coremx' + crypto.randomBytes(10).toString('hex'), secret = crypto.randomBytes(24).toString('hex');
    const objects = new Map(), requests = [], faults = {};
    let backendPort, container;
    if (live) {
        container = 'coremx-s3-' + crypto.randomUUID();
        const env = path.join(cert.dir, 'backend.env');
        await fs.writeFile(env, `RUSTFS_ACCESS_KEY=${access}\nRUSTFS_SECRET_KEY=${secret}\nRUSTFS_CONSOLE_ENABLE=false\nRUSTFS_OBS_LOGGER_LEVEL=error\n`, { mode: 0o600 });
        execFileSync('docker', ['run', '-d', '--name', container, '--label', 'coremx-test=s3', '--cpus=2', '--memory=1g',
            '--env-file', env, '-p', '127.0.0.1::9000', image, '/data'], { stdio: 'pipe' });
        t.after(async () => {
            await fs.mkdir('.cache/live-acceptance', { recursive: true });
            await fs.writeFile('.cache/live-acceptance/s3-rustfs-backend.log', execFileSync('docker', ['logs', container], { stdio: ['ignore','pipe','pipe'] }), { mode: 0o600 });
            await fs.writeFile('.cache/live-acceptance/s3-rustfs-state.json', execFileSync('docker', ['inspect', '--format', '{{json .State}}', container]), { mode: 0o600 });
            execFileSync('docker', ['rm', '-fv', container], { stdio: 'ignore' });
        });
        backendPort = Number(execFileSync('docker', ['port', container, '9000/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
    }
    const hmac = (key, bytes, encoding) => crypto.createHmac('sha256', key).update(bytes).digest(encoding);
    function authorized(req, body) {
        // Independent SigV4 verification for the fault fixture. Real mode is verified by RustFS.
        const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(req.headers.authorization || '');
        if (!match || match[1] !== access) return false;
        const names = match[3].split(';'), headers = names.map(name => name + ':' + String(req.headers[name]).trim().replace(/\s+/g, ' ') + '\n').join('');
        const payload = crypto.createHash('sha256').update(body).digest('hex');
        if (payload !== req.headers['x-amz-content-sha256']) return false;
        const url = new URL(req.url, 'https://fixture');
        const canonical = [req.method, url.pathname, url.search.slice(1), headers, match[3], payload].join('\n');
        const scope = match[2].split('/');
        const key = hmac(hmac(hmac(hmac('AWS4' + secret, scope[0]), scope[1]), scope[2]), 'aws4_request');
        const expected = hmac(key, ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], match[2], crypto.createHash('sha256').update(canonical).digest('hex')].join('\n'), 'hex');
        return match[4] === expected;
    }
    const transport = plaintext ? http : https;
    const proxy = transport.createServer(plaintext ? {} : { cert: await fs.readFile(cert.certificate), key: await fs.readFile(cert.privateKey) }, async (req, res) => {
        try {
            const parts = []; for await (const part of req) parts.push(part);
            const body = Buffer.concat(parts);
            requests.push({ method: req.method, path: req.url, bytes: body.length });
            if (faults.fail === req.method) { res.writeHead(503); return res.end(); }
            if (faults.hang === req.method) { res.writeHead(200); res.write(Buffer.from('x')); return; }
            if (faults.oversize && req.method === 'GET') { res.writeHead(200); return res.end(Buffer.alloc(faults.oversize)); }
            const done = (status, headers, output) => {
                if (faults.dropPut && req.method === 'PUT' && body.length && status < 300) return res.destroy();
                res.writeHead(status, headers); res.end(output);
            };
            if (live) {
                const upstream = http.request({ hostname: '127.0.0.1', port: backendPort, path: req.url, method: req.method, headers: req.headers }, response => {
                    const chunks = []; response.on('data', chunk => chunks.push(chunk));
                    response.on('end', () => done(response.statusCode, response.headers, Buffer.concat(chunks)));
                });
                upstream.on('error', () => { res.writeHead(503); res.end(); });
                upstream.end(body); return;
            }
            if (!authorized(req, body)) { res.writeHead(403); return res.end(); }
            if (req.method === 'PUT') {
                if (req.headers['if-none-match'] === '*' && objects.has(req.url)) return done(412, {}, '');
                if (req.headers['content-md5'] && crypto.createHash('md5').update(body).digest('base64') !== req.headers['content-md5']) return done(400, {}, '');
                objects.set(req.url, body); return done(200, {}, '');
            }
            if (req.method === 'DELETE') { objects.delete(req.url); return done(204, {}, ''); }
            if (req.method === 'GET' && objects.has(req.url)) return done(200, {}, objects.get(req.url));
            return done(404, {}, '');
        } catch { res.destroy(); }
    });
    proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
    t.after(() => { proxy.closeAllConnections(); proxy.close(); });
    const endpoint = (plaintext ? 'http' : 'https') + '://127.0.0.1:' + proxy.address().port;
    const key = { key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' };
    const credentialsFile = path.join(cert.dir, 'credentials.json'), encryptionKeyFile = path.join(cert.dir, 'blob-key.json');
    await fs.writeFile(credentialsFile, JSON.stringify({ accessKeyId: access, secretAccessKey: secret }), { mode: 0o600 });
    await fs.writeFile(encryptionKeyFile, JSON.stringify(key), { mode: 0o600 });
    const agent = plaintext ? new http.Agent() : new https.Agent({ ca: await fs.readFile(cert.ca) });
    t.after(() => agent.destroy());
    const client = new S3({ region: 'us-east-1', host: new URL(endpoint).host, endpoint, id: access, key: secret, agent, allowHttpLoopback: plaintext });
    const config = { type: 's3', endpoint, allowHttpLoopback: plaintext, region: 'us-east-1', bucket: 'coremx-test', prefix: 'acceptance/mail/', caFile: plaintext ? undefined : cert.ca,
        credentialsFile, encryptionKeyFile, timeoutMs: 5000 };
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
        try { await client.request('PUT', '/coremx-test'); ready = true; break; }
        catch { await new Promise(resolve => setTimeout(resolve, 200)); }
    }
    if (!ready) throw new Error('Disposable S3 fixture did not start');
    return { config, key, client, faults, requests, cert, live, plaintext, container, image,
        restart() {
            if (!live) throw new Error('A process restart requires the real backend');
            execFileSync('docker', ['restart', container], { stdio: 'ignore' });
            // Docker may assign a different host port to an ephemeral binding on restart.
            backendPort = Number(execFileSync('docker', ['port', container, '9000/tcp'], { encoding: 'utf8' }).trim().split(':').pop());
        } };
};
