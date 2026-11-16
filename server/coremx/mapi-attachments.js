'use strict';
const crypto = require('node:crypto');
const composition = require('./mapi-compose');
const fail = (code = 0x80040102) => {
    throw Object.assign(new Error('MAPI attachment unavailable'), { mapiCode: code });
};
const strings = new Set([0x3001, 0x3703, 0x3704, 0x3707, 0x370e, 0x3712]);
const booleans=new Set([0x7ffe,0x7fff]);
// MAPIOID.H OID_MIMETAG: the by-value content is represented by canonical MIME.
const MIME_TAG=Buffer.from('2a864886f714030a04','hex');
function partIdentity(boxId,item,index) {
    return item.attachmentIds?.[index]||crypto.createHash('sha256').update(boxId+':'+item.id+':'+index).digest('hex');
}
async function load(mail, auth, message) {
    if (message.attachments) return message.attachments;
    const item = require('./mapi-message-record').get(mail.store.forMailbox(auth.mailbox.id),message);
    if (!item && !message.values) fail(0x8004010f);
    if (item && message.revision !== undefined && message.revision !== item.revision) fail(0x80040109);
    const parsed = item?.blob ? await mail.parse(await mail.store.getBlob(item.blob)) : {};
    const entries = new Map();
    for(const file of require('./mapi-embedded').load(item))entries.set(file.number,file);
    for (const [index, file] of (parsed.attachments || []).entries()) {
        const number = item.mapiAttachmentNumbers?.[index] ?? index;
        if (!Number.isInteger(number) || number < 0 || number >= 0xffffffff || entries.has(number)) fail();
        entries.set(number, {
            number,
            identity: partIdentity(auth.mailbox.id,item,index),
            messageId: message.id,
            createdAt:
                item.mapiAttachmentProperties?.[index]?.createdAt ||
                item.recordedAt ||
                new Date().toISOString(),
            source: { blob: item.blob, index },
            size: file.content.length,
            values: new Map([
                [0x3707, file.filename || 'attachment'],
                [0x3704, file.filename || 'attachment'],
                [0x370e, file.contentType || 'application/octet-stream'],
                [0x3712, file.cid || ''],
                [0x3705, 1],
                [0x370b, 0xffffffff],
                [0x3714, file.contentDisposition === 'inline' ? 4 : 0]
            ])
        });
        const saved = item.mapiAttachmentProperties?.[index];
        if (saved?.identity === entries.get(number).identity)
            for (const [key, value] of Object.entries(saved.values))
                entries.get(number).values.set(Number(key), value);
    }
    message.attachments = entries;
    message.nextAttachment = [...entries.keys()].reduce(
        (next, number) => Math.max(next, number + 1),
        item?.mapiNextAttachment || 0
    );
    if (item) message.revision = item.revision;
    return entries;
}
async function content(mail, attachment, cache = {},mailbox) {
    if (attachment.streamValues?.has(0x37010102)) {
        const value=attachment.streamValues.get(0x37010102),spool=require('./mapi-spool');
        return spool.is(value)?spool.range(mail,{mailbox:{id:mailbox}},value,0,value.size):value;
    }
    if (attachment.values?.has(0x3701)) return attachment.values.get(0x3701);
    if (!attachment.source) return Buffer.alloc(0);
    const source = attachment.source;
    if (!cache.parsed || cache.blob !== source.blob) {
        cache.parsed = await mail.parse(await mail.store.getBlob(source.blob));
        cache.blob = source.blob;
    }
    const file = cache.parsed.attachments[source.index];
    if (!file) fail(0x8004010f);
    return file.content;
}
async function property(mail, object, tag, cache, box) {
    const id = tag >>> 16,
        type = tag & 0xffff;
    if(id===0x674a && type===20 && box?.id && object.messageId)
        return require('./mapi-identifiers').fid(box,object.messageId);
    if(id===0x370a)return type===258 ? Buffer.from(MIME_TAG) : undefined;
    if ([0x0ff9,0x0ff6].includes(id) && type===258) {
        if(!box?.id||!object.messageId||!object.identity)fail(0x8004010f);
        return crypto.createHash('sha256').update(box.id+'\0'+object.messageId+'\0'+object.identity).digest();
    }
    if (id === 0x3701) return type === 258 ? content(mail, object, cache,box?.id) : undefined;
    if (booleans.has(id)) return type===11 ? object.values.get(id)??false : undefined;
    if (strings.has(id))
        return [30, 31].includes(type)
            ? object.values.get(id) ||
                  ([0x3001, 0x3704, 0x3707].includes(id)
                      ? object.values.get(0x3707) || object.values.get(0x3704) || 'attachment'
                      : undefined)
            : undefined;
    if ([0x3007, 0x3008].includes(id))
        return type === 64 ? (BigInt(Date.parse(object.createdAt)) + 11644473600000n) * 10000n : undefined;
    if(object.calendarException&&[0x7ffb,0x7ffc,0x7ff9].includes(id))return type===64?object.values.get(id):undefined;
    if (type !== 3) return undefined;
    if (id === 0x0ffe) return 7;
    if (id === 0x0ff7) return object.writable ? 1 : 0;
    if (id === 0x0e21) return object.number;
    if (id === 0x0e20)
        return (
            64 +
            (object.streamValues?.get(0x37010102)?.size ?? object.streamValues?.get(0x37010102)?.length ??
                object.values.get(0x3701)?.length ??
                object.size ??
                0)
        );
    if(id===0x7ffa)return object.values.get(id)??0;
    if(id===0x7ffd)return object.values.get(id)??0;
    return [0x3705, 0x370b, 0x3714].includes(id) ? object.values.get(id) : undefined;
}
function set(object, property) {
    const id = property.tag >>> 16,
        type = property.tag & 0xffff,
        value = property.value;
    if(id===0x370a)return type===258&&Buffer.isBuffer(value)&&value.equals(MIME_TAG);
    if(object.calendarException&&[0x7ffb,0x7ffc,0x7ff9].includes(id)&&type===64&&typeof value==='bigint') {object.values.set(id,value);object.dirty=true;return true;}
    if (
        (strings.has(id) && [30, 31].includes(type) && value.length <= 255 && !/[\r\n\0]/.test(value)) ||
        (id === 0x3701 && type === 258) ||
        (id === 0x3705 && type === 3 && (value === 1||value===5&&object.calendarException)) ||
        (booleans.has(id) && type===11 && typeof value==='boolean') ||
        ([0x7ffa,0x7ffd].includes(id) && type===3) ||
        (id === 0x370b && type === 3) ||
        (id === 0x3714 && type === 3 && !(value & ~7))
    ) {
        if (id === 0x370e && !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(value)) return false;
        object.values.set(id, value);
        if (id === 0x3701) object.streamValues?.delete(0x37010102);
        object.dirty = true;
        return true;
    }
    return false;
}
async function writable(mail, auth, object, objects) {
    const parent = objects.get(object.parent);
    if (object.type !== 'attachment' || !object.writable || !parent || parent.logon !== object.logon)
        fail(0x80070005);
    await composition.prepare(mail, auth, parent);
    if (!parent.attachments?.has(object.number) && !object.created) fail(0x8004010f);
    return parent;
}
async function files(mail, message,auth) {
    const result = [],
        cache = {};
    for (const file of message.attachments.values()) {
        result.push({
            filename:
                file.values.get(0x3707) || file.values.get(0x3704) || file.values.get(0x3001) || 'attachment',
            contentType: file.values.get(0x370e) || 'application/octet-stream',
            content: await content(mail, file, cache,auth?.mailbox.id),
            cid: file.values.get(0x3712) || undefined,
            contentDisposition: file.values.get(0x3714) & 4 ? 'inline' : 'attachment'
        });
    }
    return result;
}
module.exports = { load, content, property, set, writable, files, partIdentity };
