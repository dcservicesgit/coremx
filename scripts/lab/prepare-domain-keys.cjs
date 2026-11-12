'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const directory = path.resolve(__dirname, '../../.cache/live-acceptance/domain-lab');
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
fs.chmodSync(directory, 0o700);
const key = path.join(directory, 'dkim.key');
if (!fs.existsSync(key)) {
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(key, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
}
if (!fs.lstatSync(key).isFile()) throw new Error('Private lab DKIM key must be a regular file');
fs.chmodSync(key, 0o600);
const publicKey = crypto.createPublicKey(fs.readFileSync(key)).export({ type: 'spki', format: 'der' }).toString('base64');
fs.writeFileSync(path.join(directory, 'dkim-public.txt'), publicKey + '\n');
console.log('Private synthetic DKIM key retained; public DNS record prepared');
