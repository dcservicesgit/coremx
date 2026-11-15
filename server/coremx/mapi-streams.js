'use strict';
const { ansi } = require('./mapi-binary');
const { LIMIT } = require('./mapi-state');
const composition = require('./mapi-compose');
const attachment = require('./mapi-attachments');
const fail = (code) => {
    throw Object.assign(new Error('MAPI stream operation failed'), { mapiCode: code });
};
function value(object, tag) {
    const entry = [...(object.streamValues || [])].find(([key]) => key >>> 16 === tag >>> 16);
    if (!entry) return undefined;
    const [storedTag, bytes] = entry;
    return (storedTag & 0xffff) === 258
        ? bytes
        : ((storedTag & 0xffff) === 31
              ? new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(bytes)
              : new TextDecoder('windows-1252').decode(bytes)
          ).replace(/\0+$/, '');
}
async function data(mail, auth, object, tag, property) {
    if (object.streamValues?.has(tag)) return object.streamValues.get(tag);
    const contents = await property(mail, auth.mailbox, object, tag);
    if (contents === undefined) fail(0x8004010f);
    return Buffer.isBuffer(contents)
        ? contents
        : (tag & 0xffff) === 31
          ? Buffer.from(contents, 'utf16le')
          : ansi(contents);
}
async function writable(mail, auth, object, objects, tag) {
    if(object.associated) {
        require('./mapi-associated').streamWritable(mail.store.forMailbox(auth.mailbox.id),object,tag);
    } else if (object.type === 'attachment') {
        if (tag !== 0x37010102) fail(0x80040102);
        await attachment.writable(mail, auth, object, objects);
    } else if (object.type === 'message') {
        if (![0x1000001f, 0x1000001e, 0x10130102].includes(tag)) fail(0x80040102);
        await composition.prepare(mail, auth, object);
    } else fail(0x80040102);
}
function set(object, tag, bytes) {
    if (!object.streamValues) object.streamValues = new Map();
    // ANSI and Unicode represent the same property; a later write supersedes both.
    for (const existing of object.streamValues.keys())
        if (existing >>> 16 === tag >>> 16) object.streamValues.delete(existing);
    object.values.delete(tag >>> 16);
    if(object.associated) {
        object.propertyTypes.set(tag>>>16,tag&0xffff);
        object.deletedProperties=new Set(object.deletedProperties);object.deletedProperties.delete(tag>>>16);
    }
    object.streamValues.set(tag, bytes);
    object.dirty = true;
}
async function execute(mail, auth, op, stream, objects, property, body) {
    if (stream.type !== 'stream') fail(0x80040102);
    const owner = objects.get(stream.parent);
    if (!owner || owner.logon !== stream.logon) fail(0x8004010f);
    const bytes = stream.snapshot || await data(mail, auth, owner, stream.tag, property);
    if (op.id === 0x2c) {
        const chunk = bytes.subarray(stream.position, stream.position + Math.min(op.count, 32768));
        stream.position += chunk.length;
        body.u16(chunk.length).bytes(chunk);
        return;
    }
    if (op.id === 0x5e) {
        body.u32(bytes.length);
        return;
    }
    if (op.id === 0x2e) {
        if (op.origin > 2) fail(0x80030057);
        const position =
            BigInt(op.origin === 0 ? 0 : op.origin === 1 ? stream.position : bytes.length) +
            BigInt.asIntN(64, op.offset);
        if (position < 0n || position > 0x7fffffffn) fail(0x80030019);
        if (position > BigInt(bytes.length)) {
            if (!stream.writable) fail(0x80030005);
            await writable(mail, auth, owner, objects, stream.tag);
            if (position > BigInt(LIMIT)) fail(0x80040305);
            const resized = Buffer.alloc(Number(position));
            bytes.copy(resized);
            set(owner, stream.tag, resized);
        }
        stream.position = Number(position);
        body.u64(position);
        return;
    }
    if (!stream.writable) fail(0x80030005);
    await writable(mail, auth, owner, objects, stream.tag);
    if (op.id === 0x5d) return; // Writes already update the owning object's property.
    const length =
        op.id === 0x2f ? op.size : BigInt(Math.max(bytes.length, stream.position + op.data.length));
    if (length > BigInt(LIMIT)) fail(0x80040305);
    const updated = Buffer.alloc(Number(length));
    bytes.copy(updated);
    if (op.id === 0x2d) {
        op.data.copy(updated, stream.position);
        stream.position += op.data.length;
        body.u16(op.data.length);
    }
    set(owner, stream.tag, updated);
}
module.exports = { data, writable, set, value, execute };
