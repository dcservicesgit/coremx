'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function start() {
    if (process.getuid() === 0) throw new Error('CoreMX needs its service identity');
    const release = __dirname;
    const run = '/run/coremx';
    const input = [];
    for await (const chunk of process.stdin) input.push(chunk);
    let config;
    try { config = JSON.parse(Buffer.concat(input)); }
    catch { throw new Error('Expected CoreMX installation JSON on standard input'); }
    if (config?.applicationProfile !== 'coremx' || !config.coremx ||
        !Array.isArray(config.ekvservers) || !config.ekvservers.length || !config.ekvkey || !config.sysenclocal)
        throw new Error('Provide a separately provisioned CoreMX installation configuration');
    const origin = fs.readFileSync(path.join(release, 'origin'), 'utf8').trim();
    if (config.coremx.publicOrigin !== origin || config.webauthnOrigin !== origin ||
        config.webauthnRpId !== new URL(origin).hostname)
        throw new Error('CoreMX origin and WebAuthn settings must match the released portal');

    config.coremx.runDirectory = run;
    config.coremx.portalDirectory = path.join(release, 'public');
    const mx = config.runtimeosMX;
    delete config.runtimeosMX;
    if ((config.coremx.experimentalNativeMX === true) !== Boolean(mx))
        throw new Error('Native MX needs experimentalNativeMX and runtimeosMX together');

    if (mx && (!mx.config || typeof mx.config !== 'object')) throw new Error('Provide runtimeosMX.config');
    if (process.argv.includes('--check')) {
        require('./server/applications/coremx');
        return;
    }

    const children = new Set();
    let stopping = false;
    function stop(code) {
        if (stopping) return;
        stopping = true;
        process.exitCode = code;
        for (const child of children) child.kill('SIGTERM');
        const timer = setTimeout(() => {
            for (const child of children) child.kill('SIGKILL');
        }, 45000);
        timer.unref();
    }
    function supervise(binary, args, options) {
        const child = spawn(binary, args, options);
        children.add(child);
        child.once('error', error => {
            console.error('Could not start', path.basename(binary), error.code);
            stop(1);
        });
        child.once('close', (code, signal) => {
            children.delete(child);
            if (!stopping) console.error(path.basename(binary), 'exited', signal || code);
            stop(1);
        });
        return child;
    }
    process.once('SIGTERM', () => stop(0));
    process.once('SIGINT', () => stop(0));
    process.once('SIGHUP', () => stop(0));
    const cwd = path.join(release, 'server');
    if (mx) {
        // The native executable consumes protected files for TLS and relay credentials.
        const privateDir = fs.mkdtempSync(path.join(run, 'mx-'));
        process.on('exit', () => fs.rmSync(privateDir, { recursive: true, force: true }));
        function put(name, value) {
            const filename = path.join(privateDir, name);
            fs.writeFileSync(filename, value, { mode: 0o600, flag: 'wx' });
            return filename;
        }
        const settings = { ...mx.config, workerSocket: path.join(run, 'mx.sock') };
        if (mx.certificatePEM || mx.privateKeyPEM) {
            settings.tls = { ...settings.tls, certificate: put('chain', mx.certificatePEM),
                privateKey: put('key', mx.privateKeyPEM) };
        }
        if (mx.relayPassword !== undefined) settings.delivery.relay.passwordFile = put('relay', mx.relayPassword);
        supervise(path.join(cwd, 'coremx-mx'), [], { cwd, stdio: ['ignore', 'inherit', 'inherit'],
            env: { ...process.env, COREMX_MX_CONFIG: put('config.json', JSON.stringify(settings)) } });
    }
    const child = supervise(process.execPath, ['main.js', 'fullruntime'], { cwd, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.on('error', () => stop(1));
    child.stdin.end(JSON.stringify(config));
}
start().catch(error => {
    // Node's JSON/parser and filesystem exceptions can contain input or filenames.
    console.error('CoreMX startup failed:', error.constructor === Error ? error.message : 'Invalid installation settings');
    process.exitCode = 1;
});
