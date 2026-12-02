'use strict';
const { simpleParser } = require('mailparser');
const { LIMIT } = require('./store');
const mime = require('./mime');
module.exports = async function execute(task, input) {
    if (task === 'capabilities') return { version: 1, parse: true, compose: true };
    if (task === 'compose') return mime.composeDirect({ ...input, attachments: (input.attachments || []).map(file => ({
        ...file, content: ArrayBuffer.isView(file.content)
            ? Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength) : file.content
    })) });
    if (!['parse', 'document'].includes(task)) throw new Error('Unknown MIME job');
    const bytes = Buffer.from(input.bytes);
    if (bytes.length > LIMIT) throw Object.assign(new Error('Message size limit'), { permanent: true, code: 'EMIME' });
    const parsed = await simpleParser(bytes, { skipHtmlToText: false, skipTextToHtml: true,
        skipImageLinks: true, maxHtmlLengthToParse: 1024 * 1024, checksumAlgo: 'sha256' });
    const headers = [parsed.subject, parsed.messageId, parsed.inReplyTo,
        ...(Array.isArray(parsed.references) ? parsed.references : [parsed.references]),
        ...['from', 'to', 'cc', 'bcc', 'replyTo'].map(key => parsed[key]?.text)];
    if (input.validateMetadata && (headers.reduce((size, value) => size + Buffer.byteLength(String(value || '')), 0) > 128 * 1024
        || String(parsed.subject || '').length > 8192))
        throw Object.assign(new Error('Message header limit'), { permanent: true, code: 'EMIME' });
    if (task === 'document') return {
        subject: parsed.subject, text: parsed.text, priority: parsed.priority,
        ...Object.fromEntries(['from', 'to', 'cc', 'bcc'].map(key => [key, { text: parsed[key]?.text }])),
        attachments: parsed.attachments.map(file => ({ filename: file.filename }))
    };
    parsed.safeHtml = parsed.html ? mime.safeHtml(parsed.html, parsed.attachments) : '';
    return parsed;
};
