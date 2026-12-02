'use strict';
const { ComputeWorkerPool } = require('./central')('modules/computeWorkerPool');
let pool;
function mimePool() {
    if (!pool || pool.closed) pool = new ComputeWorkerPool({ module: require.resolve('./mime-worker'), workers: 2 });
    return pool;
}
function parsedBuffers(parsed) {
    for (const file of parsed.attachments || [])
        if (ArrayBuffer.isView(file.content) && !Buffer.isBuffer(file.content))
            file.content = Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength);
    return parsed;
}
function inputBytes(options) {
    let bytes = 1024;
    for (const key of ['text', 'html', 'subject', 'from', 'to', 'cc', 'bcc'])
        bytes += Buffer.byteLength(String(options[key] || ''));
    for (const file of options.attachments || []) bytes += Buffer.isBuffer(file.content)
        ? file.content.length : Buffer.byteLength(String(file.content || ''));
    return bytes;
}
module.exports = { mimePool, parsedBuffers, inputBytes,
    diagnostics: () => pool?.diagnostics() || { workers: 0, jobs: 0, bytes: 0 },
    close: async () => { await pool?.close(); } };
