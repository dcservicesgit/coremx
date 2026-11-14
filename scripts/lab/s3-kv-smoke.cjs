'use strict';
// Called by the opt-in live S3 test while its disposable backend is running.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const root = path.resolve(__dirname, '../..');
const sshArgs = ['-F', path.join(root, '.cache/live-acceptance/ssh_config')];
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
module.exports = async fixture => {
    const name = 's3-kv-' + crypto.randomUUID();
    const guestDirectory = '/home/coremxlab/acceptance/coremx/.cache/' + name;
    const ssh = command => exec('ssh', [...sshArgs, 'coremx-lab', command], { timeout: 150000, maxBuffer: 1024 * 1024 });
    let tunnel, guestOwned = false;
    try {
        await ssh('test "$(hostname)" = coremx-lab && mkdir -m 700 ' + quote(guestDirectory));
        guestOwned = true;
        await ssh('mkdir -p /home/coremxlab/acceptance/coremx/scripts/lab');
        const localPort = new URL(fixture.config.endpoint).port;
        tunnel = spawn('ssh', [...sshArgs, '-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-o', 'LogLevel=DEBUG1',
            '-R', '127.0.0.1:0:127.0.0.1:' + localPort, 'coremx-lab'], { stdio: ['ignore','ignore','pipe'] });
        const port = await new Promise((resolve, reject) => {
            let text = ''; const timer = setTimeout(() => reject(new Error('Private S3 forwarding deadline')), 10000);
            tunnel.once('error', error => { clearTimeout(timer); reject(error); });
            tunnel.once('exit', () => { clearTimeout(timer); reject(new Error('Private S3 forwarding exited')); });
            tunnel.stderr.on('data', bytes => { text += bytes; const match = /Allocated port (\d+)/.exec(text);
                if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
        });
        const config = { ...fixture.config, endpoint: new URL(fixture.config.endpoint).protocol + '//127.0.0.1:' + port, prefix: 'acceptance/' + name + '/',
            caFile: fixture.config.caFile ? guestDirectory + '/ca.pem' : undefined,
            credentialsFile: guestDirectory + '/credentials.json', encryptionKeyFile: guestDirectory + '/key.json' };
        const localConfig = path.join(fixture.cert.dir, 'guest-config.json');
        await fs.writeFile(localConfig, JSON.stringify(config), { mode: 0o600 });
        await exec('scp', [...sshArgs, localConfig, 'coremx-lab:' + guestDirectory + '/config.json']);
        for (const [local, remote] of [[fixture.config.caFile, 'ca.pem'], [fixture.config.credentialsFile, 'credentials.json'], [fixture.config.encryptionKeyFile, 'key.json']])
            if (local) await exec('scp', [...sshArgs, local, 'coremx-lab:' + guestDirectory + '/' + remote]);
        await exec('rsync', ['-a', '-e', 'ssh -F ' + quote(sshArgs[1]), path.join(root, 'server/coremx/'), 'coremx-lab:/home/coremxlab/acceptance/coremx/server/coremx/']);
        await exec('scp', [...sshArgs, path.join(root, 'scripts/lab/real-kv-smoke.cjs'), 'coremx-lab:/home/coremxlab/acceptance/coremx/scripts/lab/real-kv-smoke.cjs']);
        const shared = path.join(root, '.cache/live-acceptance/central-source/server/modules/s3.js');
        await exec('scp', [...sshArgs, shared, 'coremx-lab:/home/coremxlab/acceptance/central/server/modules/s3.js']);
        const command = 'cd /home/coremxlab/acceptance/coremx && env CENTRAL_DIR=/home/coremxlab/acceptance/central ' +
            'ENCRYPTEDKV_CONNECTOR_PATH=/opt/coremx-lab/composite_server/centralfw-x86_64-unknown-linux-musl COREMX_S3_TEST_CONFIG=' + quote(guestDirectory + '/config.json') +
            ' /opt/coremx-lab/node/bin/node scripts/lab/real-kv-smoke.cjs';
        const result = await ssh(command);
        await fs.writeFile(path.join(root, '.cache/live-acceptance/s3-real-kv-smoke.log'), result.stdout + result.stderr);
        const report = JSON.parse(result.stdout);
        if (report.status !== 'passed' || !report.cleanup || report.blobBackend !== 's3') throw new Error('S3 real-datastore campaign failed');
        console.log('Real Proxmox KV + S3: 100 records, encrypted blob, SIGKILL, cold restore and checked I/O rejection passed');
    } finally {
        if (tunnel) tunnel.kill('SIGTERM');
        // These are newly created fixture credentials, never the configured lab application's keys.
        if (guestOwned) await ssh('rm -f ' + ['config.json','credentials.json','key.json'].map(file => quote(guestDirectory + '/' + file)).join(' '));
    }
};
