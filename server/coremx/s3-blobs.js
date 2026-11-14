'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const https = require('node:https');
const http = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const deflate = promisify(zlib.deflateRaw), inflate = promisify(zlib.inflateRaw);
const envelope = require('./central')('database/envelope_v2');
const S3 = require('./central')('modules/s3');
const MAX = 32 * 1024 * 1024;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const binding = id => Buffer.from('coremx-s3-blob-v1\0' + id + '\0');

function settings(config) {
    if (config.allowHttpLoopback !== undefined && typeof config.allowHttpLoopback !== 'boolean')
        throw new Error('allowHttpLoopback must be a boolean');
    if (typeof S3.validateEndpoint !== 'function') throw new Error('Central S3 transport upgrade required');
    const url = S3.validateEndpoint(config.endpoint, config.allowHttpLoopback);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
        throw new Error('S3 blob endpoint must be an origin without credentials or path');
    if (url.protocol === 'http:' && config.caFile) throw new Error('S3 caFile applies only to HTTPS endpoints');
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket || '') ||
        config.bucket.includes('..') || /^\d+\.\d+\.\d+\.\d+$/.test(config.bucket))
        throw new Error('Invalid S3 blob bucket');
    if (typeof config.prefix !== 'string' || config.prefix.length > 512 ||
        !/^(?:[a-zA-Z0-9_-]{1,128}\/)+$/.test(config.prefix))
        throw new Error('S3 blob storage requires a dedicated prefix ending in /');
    if (!/^[a-z0-9-]{1,63}$/.test(config.region || '')) throw new Error('Invalid S3 region');
    const timeoutMs = config.timeoutMs ?? 15000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000)
        throw new Error('Invalid S3 request deadline');
    return { ...config, endpoint: url.origin, host: url.host, timeoutMs };
}

class S3Blobs {
    constructor({ config, client, encryptionKeys, agent }) {
        this.config = settings(config);
        this.client = client;
        this.agent = agent;
        this.type = 's3';
        this.id = hash([this.config.endpoint, this.config.bucket, this.config.prefix].join('\0'));
        this.keys = encryptionKeys.map(key => envelope.normalizeKeyObject(key));
        if (!this.keys.length || this.keys.length > 8) throw new Error('S3 blob encryption key ring requires 1–8 keys');
        this.keyIds = this.keys.map(key => envelope.parseBinary(envelope.encryptBytes(Buffer.alloc(0), key)).kid.toString('hex'));
        this.keyId = this.keyIds[0];
    }
    assertLocation(info) {
        if (info.storeId !== this.id || !this.keyIds.includes(info.keyId))
            throw new Error('S3 blob location or encryption key does not match configuration');
    }
    objectPath(id, health = false) {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid S3 blob identifier');
        const key = this.config.prefix + (health ? 'health/' : 'blobs/') + id;
        return '/' + this.config.bucket + '/' + key;
    }
    async request(method, objectPath, bytes = '', headers = {}, limit = 4096) {
        return this.client.request(method, objectPath, {}, bytes, {
            headers, maxResponseBytes: limit, binaryOnly: true,
            signal: AbortSignal.timeout(this.config.timeoutMs)
        });
    }
    async put(id, bytes, health = false) {
        if (!Buffer.isBuffer(bytes) || bytes.length > MAX) throw new Error('S3 blob size limit');
        const compressed = await deflate(bytes, { level: 3 });
        const useCompression = compressed.length < bytes.length;
        const encrypted = envelope.encryptBytes(Buffer.concat([binding(id), Buffer.from([useCompression ? 1 : 0]),
            useCompression ? compressed : bytes]), this.keys[0]);
        await this.request('PUT', this.objectPath(id, health), encrypted, {
            'content-type': 'application/octet-stream',
            'content-md5': crypto.createHash('md5').update(encrypted).digest('base64'),
            ...(!health ? { 'if-none-match': '*' } : {})
        });
        return { storeId: this.id, keyId: this.keyId, encryptedSize: encrypted.length };
    }
    async get(id, info, health = false) {
        this.assertLocation(info);
        if (!Number.isSafeInteger(info.encryptedSize) || info.encryptedSize < 58 || info.encryptedSize > MAX + 1024)
            throw new Error('Invalid S3 blob encrypted size');
        const { buffer } = await this.request('GET', this.objectPath(id, health), '', {}, info.encryptedSize);
        if (buffer.length !== info.encryptedSize) throw new Error('S3 blob length mismatch');
        const bytes = envelope.decryptBytes(buffer, this.keys, { maxCiphertextLen: MAX + 256 });
        const prefix = binding(id);
        if (!bytes.subarray(0, prefix.length).equals(prefix)) throw new Error('S3 blob identity mismatch');
        const format = bytes[prefix.length], content = bytes.subarray(prefix.length + 1);
        if (format === 0) return content;
        if (format === 1) return inflate(content, { maxOutputLength: MAX });
        throw new Error('Unsupported S3 blob compression');
    }
    async delete(id, info, health = false) {
        this.assertLocation(info);
        try { await this.request('DELETE', this.objectPath(id, health)); }
        catch (error) { if (error.statusCode !== 404) throw error; }
    }
    async verify() {
        const bytes = crypto.randomBytes(32), id = 'probe';
        // One fixed health key bounds leftovers if an outage interrupts probe cleanup.
        const info = await this.put(id, bytes, true);
        try {
            if (!(await this.get(id, info, true)).equals(bytes)) throw new Error('S3 blob probe mismatch');
        } finally { await this.delete(id, info, true); }
    }
    close() { this.agent?.destroy(); }
}

async function createBlobStorage(config) {
    if (!config || config.type === 'kv') return null;
    if (config.type !== 's3') throw new Error('Unknown CoreMX blob storage type');
    const c = settings(config);
    for (const field of ['credentialsFile', 'encryptionKeyFile'])
        if (!path.isAbsolute(c[field] || '')) throw new Error('S3 blob storage requires absolute ' + field);
    if (c.caFile && !path.isAbsolute(c.caFile)) throw new Error('S3 CA file must be absolute');
    const credentials = JSON.parse(await fs.readFile(c.credentialsFile, 'utf8'));
    const configuredKeys = JSON.parse(await fs.readFile(c.encryptionKeyFile, 'utf8'));
    for (const field of ['accessKeyId', 'secretAccessKey'])
        if (typeof credentials[field] !== 'string' || !credentials[field] || /[\x00-\x1f]/.test(credentials[field]))
            throw new Error('Invalid S3 credential file');
    if (credentials.sessionToken !== undefined &&
        (typeof credentials.sessionToken !== 'string' || !credentials.sessionToken || /[\x00-\x1f]/.test(credentials.sessionToken)))
        throw new Error('Invalid S3 session token');
    const keys = Array.isArray(configuredKeys) ? configuredKeys : [configuredKeys];
    const Agent = new URL(c.endpoint).protocol === 'http:' ? http.Agent : https.Agent;
    const agent = new Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2,
        ...(c.caFile ? { ca: await fs.readFile(c.caFile) } : {}) });
    try {
        const client = new S3({ region: c.region, endpoint: c.endpoint, host: c.host,
            id: credentials.accessKeyId, key: credentials.secretAccessKey,
            sessionToken: credentials.sessionToken, timeoutMs: c.timeoutMs, agent, allowHttpLoopback: c.allowHttpLoopback });
        if (client.agent !== agent) throw new Error('Central S3 transport upgrade required');
        return new S3Blobs({ config: c, encryptionKeys: keys, agent, client });
    } catch (error) { agent.destroy(); throw error; }
}
module.exports = { S3Blobs, createBlobStorage };
