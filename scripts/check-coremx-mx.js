'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const binary = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(binary + '.capabilities.json'));
if (
    manifest.mxWorkerVersion !== 2 ||
    manifest.unixWorkers !== true ||
    manifest.tls !== true ||
    manifest.directMX !== true ||
    manifest.spf !== true ||
    manifest.dkim !== true ||
    manifest.sha256 !== crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
)
    throw new Error('CoreMX MX capability/checksum mismatch');
