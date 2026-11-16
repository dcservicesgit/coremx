'use strict';
const { ansi } = require('./mapi-binary');
const { LIMIT } = require('./mapi-state');
const composition = require('./mapi-compose');
const attachment = require('./mapi-attachments');
const spool=require('./mapi-spool');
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
    if(object.associated||object.embedded) {
        require('./mapi-associated').streamWritable(mail.store.forMailbox(auth.mailbox.id),object,tag);
    } else if (object.type === 'attachment') {
        if (tag !== 0x37010102) fail(0x80040102);
        await attachment.writable(mail, auth, object, objects);
    } else if (object.type === 'message') {
        // Outlook maintains its delegate appointment tombstones as an opaque
        // binary property. SetProperties already permits this metadata; the
        // equivalent stream write must not be mistaken for a MIME body edit.
        const metadata=tag===0x686a0102;
        if (!metadata&&![0x1000001f, 0x1000001e, 0x10130102].includes(tag)&&
            !(tag===0x10090102&&require('./mapi-pim').active(mail.store.forMailbox(auth.mailbox.id),object))) fail(0x80040102);
        await composition.prepare(mail, auth, object,metadata);
    } else fail(0x80040102);
}
function set(object, tag, bytes) {
    if(object.type==='message'&&!object.associated&&tag===0x686a0102) {
        // Keep one typed value, exactly as SetProperties does. Read, delete,
        // save and object-size validation then use the existing metadata path.
        object.values.set(0x686a,bytes);object.propertyTypes ||= new Map();object.propertyTypes.set(0x686a,258);
        object.changedMetadata=new Set(object.changedMetadata);object.changedMetadata.add(0x686a);
        object.removedMetadata=new Set(object.removedMetadata);object.removedMetadata.delete(0x686a);
        for(const existing of object.streamValues?.keys()||[])if(existing>>>16===0x686a)object.streamValues.delete(existing);
        object.dirty=true;return;
    }
    if (!object.streamValues) object.streamValues = new Map();
    // ANSI and Unicode represent the same property; a later write supersedes both.
    for (const existing of object.streamValues.keys())
        if (existing >>> 16 === tag >>> 16) object.streamValues.delete(existing);
    object.values.delete(tag >>> 16);
    if(object.associated||object.embedded) {
        object.propertyTypes.set(tag>>>16,tag&0xffff);
        object.deletedProperties=new Set(object.deletedProperties);object.deletedProperties.delete(tag>>>16);
    }
    object.streamValues.set(tag, bytes);
    object.dirty = true;
}
function resetFailure(object,tag,objects) {
    object.failedStreamTags=new Set(object.failedStreamTags);object.failedStreamTags.delete(tag);
    if(object.type==='attachment'&&!object.failedStreamTags.size) {
        const parent=objects.get(object.parent);
        if(parent?.logon===object.logon){parent.failedAttachments=new Set(parent.failedAttachments);parent.failedAttachments.delete(object.number);}
    }
}
function failed(stream,objects) {
    if(stream?.type!=='stream'||!stream.writable)return;
    const owner=objects.get(stream.parent);if(owner?.logon!==stream.logon)return;
    owner.failedStreamTags=new Set(owner.failedStreamTags);owner.failedStreamTags.add(stream.tag);owner.dirty=true;
    require('./mapi-embedded').failed(objects,owner);
    if(owner.type==='attachment') {
        const parent=objects.get(owner.parent);
        if(parent?.logon===owner.logon){parent.failedAttachments=new Set(parent.failedAttachments);parent.failedAttachments.add(owner.number);parent.dirty=true;}
    }
}
async function execute(mail, auth, op, stream, objects, property, body) {
    if (stream.type !== 'stream') fail(0x80040102);
    const owner = objects.get(stream.parent);
    if (!owner || owner.logon !== stream.logon) fail(0x8004010f);
    const bytes = stream.snapshot || await data(mail, auth, owner, stream.tag, property);
    if (op.id === 0x2c) {
        const chunk = await spool.range(mail,auth,bytes,stream.position,Math.min(op.count,32768));
        stream.position += chunk.length;
        body.u16(chunk.length).bytes(chunk);
        return;
    }
    if (op.id === 0x5e) {
        body.u32(spool.length(bytes));
        return;
    }
    if (op.id === 0x2e) {
        if (op.origin > 2) fail(0x80030057);
        const position =
            BigInt(op.origin === 0 ? 0 : op.origin === 1 ? stream.position : spool.length(bytes)) +
            BigInt.asIntN(64, op.offset);
        if (position < 0n || position > 0x7fffffffn) fail(0x80030019);
        if (position > BigInt(spool.length(bytes))) {
            if (!stream.writable) fail(0x80030005);
            await writable(mail, auth, owner, objects, stream.tag);
            const large=owner.type==='attachment'&&stream.tag===0x37010102;
            if (position > BigInt(large?spool.LIMIT:LIMIT)) fail(0x80040305);
            const resized=spool.is(bytes)||(large&&position>spool.THRESHOLD)
                ?await spool.write(mail,auth,bytes,Number(position)):Buffer.alloc(Number(position));
            if(Buffer.isBuffer(resized))bytes.copy(resized);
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
        op.id === 0x2f ? op.size : BigInt(Math.max(spool.length(bytes), stream.position + op.data.length));
    const large=owner.type==='attachment'&&stream.tag===0x37010102;
    if (length > BigInt(large?spool.LIMIT:LIMIT)) fail(0x80040305);
    const updated=spool.is(bytes)||(large&&length>spool.THRESHOLD)
        ?await spool.write(mail,auth,bytes,Number(length),op.id===0x2d?{position:stream.position,data:op.data}:undefined):Buffer.alloc(Number(length));
    if(Buffer.isBuffer(updated))bytes.copy(updated);
    if (op.id === 0x2d) {
        if(Buffer.isBuffer(updated))op.data.copy(updated, stream.position);
        stream.position += op.data.length;
        body.u16(op.data.length);
    }
    set(owner, stream.tag, updated);
    if(op.id===0x2f&&length===0n)resetFailure(owner,stream.tag,objects);
}
module.exports = { data, writable, set, value, execute,failed,resetFailure };
