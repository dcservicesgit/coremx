'use strict';
// Proxmox-only smoke: actual native datastore and connector, no mocked KV transport.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { MailStore } = require(path.resolve('server/coremx/store'));
const central = require(path.resolve('server/coremx/central'));
const { NativeKV } = central('modules/ekvConnector');
const { createBlobStorage } = require(path.resolve('server/coremx/s3-blobs'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const key = () => ({ key: crypto.randomBytes(32).toString('base64'), method: 'aes-256-gcm' });
(async () => {
    assert.equal(require('node:os').hostname(), 'coremx-lab', 'Only the owned lab guest');
    const blobConfig = process.env.COREMX_S3_TEST_CONFIG
        ? JSON.parse(await fs.readFile(process.env.COREMX_S3_TEST_CONFIG, 'utf8')) : undefined;
    const directory = await fs.mkdtemp(path.resolve('.cache/real-kv-'));
    await fs.chmod(directory, 0o700);
    const data = path.join(directory, 'data'), restored = path.join(directory, 'restored');
    await fs.mkdir(data);
    const gek = key(), transport = key();
    // Fixture keys remain in the private local evidence directory, never stdout.
    await fs.writeFile(path.join(directory, 'keys.json'), JSON.stringify({ gek, transport }), { mode: 0o600 });
    let child, kv, store;
    const report = { directory, phases: [], synthetic: true, cleanup: false, node: process.version,
        uid: process.getuid(), blobBackend: blobConfig?.type || 'kv', source_sha256: {} };
    for (const source of ['server/coremx/store.js', 'server/coremx/checkpoint.js', 'server/coremx/blob-catalog.js', 'server/coremx/s3-blobs.js'])
        report.source_sha256[source] = crypto.createHash('sha256').update(await fs.readFile(path.resolve(source))).digest('hex');
    report.engine_sha256 = crypto.createHash('sha256').update(await fs.readFile('/home/coremxlab/incoming/bin/dccengine')).digest('hex');
    report.connector_sha256 = crypto.createHash('sha256').update(await fs.readFile(process.env.ENCRYPTEDKV_CONNECTOR_PATH)).digest('hex');
    const bytes = crypto.randomBytes(700000);
    let blob;
    async function start(datadir) {
        const reservation = net.createServer();
        reservation.listen(0, '127.0.0.1');
        await once(reservation, 'listening');
        const port = reservation.address().port;
        await new Promise(resolve => reservation.close(resolve));
        const output = await fs.open(path.join(directory, `engine-${report.phases.length}.log`), 'a', 0o600);
        child = spawn('/home/coremxlab/incoming/bin/dccengine', [], { cwd: datadir, stdio: ['pipe', output.fd, output.fd] });
        child.stdin.end(JSON.stringify({ kvserver: true, kvport: port, kvkey: transport.key }));
        await output.close();
        let ready = false;
        for (let attempt = 0; attempt < 100 && !ready; attempt++) {
            assert.equal(child.exitCode, null, 'Datastore exited; inspect retained engine log');
            ready = await new Promise(resolve => {
                const socket = net.connect(port, '127.0.0.1');
                socket.once('connect', () => { socket.destroy(); resolve(true); });
                socket.once('error', () => resolve(false));
            });
            if (!ready) await pause(100);
        }
        assert.ok(ready, 'Datastore listener deadline');
        kv = new NativeKV({ url: `ws://127.0.0.1:${port}`, gek, ekvkey: transport, readPoolSize: 0 });
        for (let attempt = 0; attempt < 100 && !kv.wsClientReady; attempt++) await pause(100);
        assert.ok(kv.wsClientReady, 'Authenticated native connector admission');
        store = await new MailStore({ runDirectory: path.join(directory, 'run'), kv,
            blobStorage: await createBlobStorage(blobConfig) }).open();
    }
    async function stop(signal = 'SIGTERM') {
        await store?.close(); store = null;
        kv?.close(); kv = null;
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill(signal);
            await Promise.race([exited, pause(10000).then(() => { throw new Error('Owned datastore stop deadline'); })]);
        }
        child = null;
    }
    async function verify() {
        assert.equal(store.list('messages').length, 100);
        assert.equal(store.get('messages', 'message99').subject, 'CoreMX synthetic private subject 99');
        assert.deepEqual(await store.getBlob(blob), bytes);
        await store.transaction('batch', () => { throw new Error('Recovered deduplication failed'); });
    }
    try {
        await start(data);
        blob = await store.putBlob(bytes);
        await store.transaction('batch', () => Array.from({ length: 100 }, (_, index) => ({
            collection: 'messages', id: `message${index}`, value: { subject: `CoreMX synthetic private subject ${index}`, blob }
        })));
        await verify();
        report.phases.push('100 records and 700000-byte encrypted blob acknowledged and verified');
        await stop('SIGKILL');
        await start(data);
        await verify();
        report.phases.push('acknowledged records, blob and deduplication recovered after datastore SIGKILL');
        await store.checkpoint();
        await stop();
        for (const entry of await fs.readdir(data, { recursive: true, withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const content = await fs.readFile(path.join(entry.parentPath, entry.name));
            assert.equal(content.includes(Buffer.from('CoreMX synthetic private subject')), false);
        }
        report.phases.push('on-disk datastore files contain no synthetic plaintext subject marker');
        await fs.cp(data, restored, { recursive: true });
        await start(restored);
        await verify();
        report.phases.push('cold restored datastore opens checkpoint with exact record count and blob checksum');
        await stop();
        const faultData = path.join(directory, 'fault-data');
        await fs.mkdir(faultData);
        await start(faultData);
        const namespaces = await fs.readdir(path.join(faultData, 'datastore'));
        assert.equal(namespaces.length, 1);
        const blocked = path.join(faultData, 'datastore', namespaces[0], 'binlogs');
        await fs.writeFile(blocked, 'owned fixture blocks binlog directory creation', { flag: 'wx', mode: 0o600 });
        await assert.rejects(store.transaction('disk-failure', () => [{ collection: 'messages', id: 'uncommitted', value: { subject: 'must fail' } }]), error => {
            report.disk_error = { code: error.code, message: error.message };
            return true;
        });
        assert.equal(store.failed, true);
        assert.equal(store.get('messages', 'uncommitted'), null);
        await assert.rejects(store.transaction('after-disk-failure', () => []));
        report.phases.push('real binlog-directory I/O failure rejects commit and poisons subsequent mailbox writes');
        await stop();
        report.cleanup = true;
        report.status = 'passed';
    } catch (error) {
        report.status = 'failed'; report.error = error.stack;
        throw error;
    } finally {
        await stop().catch(error => { report.cleanup_error = error.message; });
        report.cleanup = !report.cleanup_error;
        await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
        console.log(JSON.stringify(report, null, 2));
    }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
