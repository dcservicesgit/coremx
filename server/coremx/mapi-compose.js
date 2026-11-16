'use strict';
const crypto = require('node:crypto');
const { Reader,validServerId } = require('./mapi-binary');
const { compose, attachments } = require('./mime');
const { address } = require('./mail');
const ERROR = 0x80040102;
const messageProperties=require('./mapi-message-properties');
const SENSITIVITY=['Normal','Personal','Private','Company-Confidential'];
function sensitivity(mime) {
    return Math.max(0,SENSITIVITY.findIndex(value=>value.toLowerCase()===String(mime.headers?.get('sensitivity')||'').trim().toLowerCase()));
}
function unsupported(valueType,details={}) {
    throw Object.assign(new Error('Unsupported MAPI message value'), { mapiCode: ERROR, mapiValueType:valueType,...details });
}
function value(r, type) {
    if ([0x1002,0x1003,0x1014,0x101e,0x101f,0x1040,0x1048,0x1102].includes(type)) {
        const count=r.u32();
        if (count>256) throw new Error('MAPI multivalue limit');
        return Array.from({length:count},()=>value(r,type&0xfff));
    }
    switch (type) {
        case 2:
            return r.u16();
        case 3:
        case 10:
            return r.u32();
        case 5: {
            const n=r.f64();
            if(!Number.isFinite(n))throw Object.assign(new Error('Invalid MAPI floating-point property'),{mapiCode:0x80070057});
            return n;
        }
        case 11:
            return !!r.u8();
        case 20:
        case 64:
            return r.u64();
        case 30:
            return r.string(false, 65536);
        case 31:
            return r.string(true, 65536);
        case 251: {
            const bytes=Buffer.from(r.take(r.u16()));
            if(!validServerId(bytes))throw Object.assign(new Error('Invalid MAPI server identifier'),{mapiCode:0x80070057,mapiValueType:type});
            return bytes;
        }
        case 258:
            return Buffer.from(r.take(r.u16()));
        case 72:
            return Buffer.from(r.take(16));
        default:
            unsupported(type);
    }
}
function properties(r) {
    const input = new Reader(r.take(r.u16())),
        count = input.u16();
    if (count > 256) throw new Error('MAPI property limit');
    const result = [];
    for (let i = 0; i < count; i++) {
        const tag = input.u32();
        result.push({ tag, value: value(input, tag & 0xffff) });
    }
    input.end();
    return result;
}
function recipients(r, columns) {
    const count = r.u16();
    if (count > 100) throw new Error('MAPI recipient limit');
    const result = [];
    for (let i = 0; i < count; i++) {
        const id = r.u32(),
            type = r.u8(),
            size = r.u16();
        if (!size) {
            result.push({ id, remove: true });
            continue;
        }
        if (![1, 2, 3].includes(type)) unsupported(undefined,{mapiRecipientPhase:'type',mapiRecipientType:type});
        const row = new Reader(r.take(size)),
            flags = row.u16(),
            unicode = !!(flags & 0x200),
            addressType = flags & 7;
        const reject=phase=>unsupported(undefined,{mapiRecipientPhase:phase,mapiRecipientType:type,mapiRecipientFlags:flags});
        if (![0, 1, 3].includes(addressType) || flags & 0x7880) reject('flags');
        let email, legacyDN,name,customKind;
        if (addressType === 1) {
            // Prefix compression applies to bulk transfer buffers. Ordinary
            // RecipientRow ROPs still contain the complete ASCII X500 DN.
            row.u8();
            row.u8();
            legacyDN = row.string();
        }
        if (!addressType && flags & 0x8000) {
            // AddressType stays ASCII even when the other fields are Unicode.
            const kind=row.string().toUpperCase();
            if(!['SMTP','EX'].includes(kind))reject('address-kind');
            customKind={kind};
        }
        if (flags & 8) email = row.string(unicode);
        if(customKind?.kind==='EX'){legacyDN=email;email=undefined;}
        if (flags & 0x10) name=row.string(unicode);
        if (flags & 0x400) row.string(unicode);
        if (flags & 0x20) row.string(unicode);
        const n = row.u16();
        if (n > columns.length) throw new Error('Invalid recipient column count');
        const flagged = row.u8();
        if (flagged > 1) throw new Error('Invalid recipient row');
        for (let j = 0; j < n; j++) {
            const flag = flagged ? row.u8() : 0;
            if (flag === 1) continue;
            if (flag === 10) {
                row.u32();
                continue;
            }
            if (flag !== 0) throw new Error('Invalid recipient property flag');
            const parsed = value(row, columns[j] & 0xffff);
            if (columns[j] >>> 16 === 0x39fe && typeof parsed === 'string') email = parsed;
            if (columns[j] >>> 16 === 0x3001 && typeof parsed === 'string') name = parsed;
        }
        row.end();
        result.push({ id, type, email, legacyDN,name });
    }
    return result;
}
async function prepare(mail, auth, object,metadataOnly=false) {
    if (object.writable !== true || object.submitted) unsupported();
    if (object.values) {if(object.receivedOnly&&!metadataOnly)unsupported();return;}
    const item = mail.store.forMailbox(auth.mailbox.id).get('messages', object.id);
    if(require('./mapi-contacts').prepare(mail.store.forMailbox(auth.mailbox.id),object,item))return;
    if (!item?.blob || item.queued || (!item.draft&&!metadataOnly)) unsupported();
    if (object.revision !== undefined && object.revision !== item.revision)
        throw Object.assign(new Error('Draft changed'), { mapiCode: 0x80040109 });
    const parsed = await mail.parse(await mail.store.getBlob(item.blob));
    object.revision = item.revision;
    object.values = new Map();
    object.receivedOnly=!item.draft;
    messageProperties.prepare(object,item);
    object.recipients = new Map();
    let index = 0;
    for (const [type, recipients] of [
        [1, parsed.to],
        [2, parsed.cc],
        [3, parsed.bcc]
    ])
        for (const recipient of require('./mapi-message-addresses').list(recipients))
            object.recipients.set(index++, { type, email: address(recipient.email),name:recipient.name });
}
async function updateRecipients(mail, auth, object, rows) {
    await prepare(mail, auth, object);
    const next = new Map(object.recipients),
        directory = mail.store.list('mailboxes', (box) => box.enabled);
    for (const row of rows) {
        if (row.remove) {
            next.delete(row.id);
            continue;
        }
        const email =
            row.email ||
            directory.find(
                (box) => require('./mapi-rops').dn(box).toLowerCase() === row.legacyDN?.toLowerCase()
            )?.email;
        if (!email) unsupported();
        next.set(row.id, { type: row.type, email: address(email),name:row.name||email });
    }
    if (next.size > 100) unsupported();
    object.recipients = next;
    object.dirty = true;
}
async function save(mail, auth, object,force=false) {
    // A rejected item class must not fall back to the default transport class.
    // Other accepted properties remain staged until a supported class is set.
    if(object.classRejected)unsupported();
    if(object.failedStreamTags?.size||object.failedAttachments?.size)
        throw Object.assign(new Error('Message has an incomplete stream'),{mapiCode:0x80040109});
    if(object.revision!==undefined&&!mail.store.forMailbox(auth.mailbox.id).get('messages',object.id))
        throw Object.assign(new Error('Message was deleted'),{mapiCode:0x80040109});
    if(require('./mapi-contacts').active(mail.store.forMailbox(auth.mailbox.id),object)) {
        await prepare(mail,auth,object,true);
        return require('./mapi-contacts').save(mail.store.forMailbox(auth.mailbox.id),object,force);
    }
    if(force&&!object.values)object.revision=mail.store.forMailbox(auth.mailbox.id).get('messages',object.id)?.revision;
    await prepare(mail, auth, object,true);
    const scope = mail.store.forMailbox(auth.mailbox.id),
        previous = scope.get('messages', object.id);
    if(object.receivedOnly) {
        await scope.transaction('mapi-received-metadata:'+crypto.randomUUID(),store=>{
            const current=store.get('messages',object.id);
            if(!current?.blob||current.draft||current.queued||(!force&&current.revision!==object.revision))
                throw Object.assign(new Error('Message changed'),{mapiCode:0x80040109});
            messageProperties.retainSearchKey(scope,object);
            const metadata=messageProperties.serialize(object);messageProperties.check(store,object.id,metadata);
            return [{collection:'messages',id:object.id,value:{...current,mapiProperties:metadata,...require('./mapi-message-labels').changes(store,object)}}];
        });
        object.revision=scope.get('messages',object.id).revision;object.changedMetadata=new Set();object.dirty=false;return;
    }
    if ((!force && previous?.revision !== object.revision) || (previous && (!previous.draft || previous.queued)))
        throw Object.assign(new Error('Draft changed'), { mapiCode: 0x80040109 });
    const parsed = previous ? await mail.parse(await mail.store.getBlob(previous.blob)) : {};
    const field = (id, fallback) => {
        const streamed = require('./mapi-streams').value(object, id * 65536);
        return streamed !== undefined ? streamed : object.values.has(id) ? object.values.get(id) : fallback;
    };
    const recipients = (type) =>
        [...object.recipients.values()].filter((r) => r.type === type).map((r) => ({address:r.email,name:r.name||''}));
    const hasText =
        object.values.has(0x1000) ||
        [...(object.streamValues?.keys() || [])].some((tag) => tag >>> 16 === 0x1000);
    const html = field(0x1013, hasText ? undefined : parsed.html);
    let htmlText;
    if(html) {
        const codepage=field(0x3fde,65001),encoding={1252:'windows-1252',1200:'utf-16le',65001:'utf-8'}[codepage];
        if(!encoding)throw Object.assign(new Error('Unsupported HTML codepage'),{mapiCode:0x8004011e});
        htmlText=typeof html==='string'?html:new TextDecoder(encoding,{fatal:true,ignoreBOM:true}).decode(html);
    }
    const headerField=(id,fallback)=>object.removedMetadata?.has(id)?undefined:field(id,fallback);
    const threadIndex=headerField(0x0071,undefined),threadTopic=headerField(0x0070,parsed.headers?.get('thread-topic'));
    const headers={};
    const sensitivityValue=field(0x0036,sensitivity(parsed));if(sensitivityValue)headers.Sensitivity=SENSITIVITY[sensitivityValue];
    if(threadIndex)headers['Thread-Index']=Buffer.from(threadIndex).toString('base64');else if(!object.removedMetadata?.has(0x0071)&&parsed.headers?.get('thread-index'))headers['Thread-Index']=parsed.headers.get('thread-index');
    if(threadTopic)headers['Thread-Topic']=String(threadTopic).replace(/[\r\n]/g,' ');
    const addresses=require('./mapi-message-addresses');
    const identity=(emailId,smtpId,nameId,typeId,fallback)=>{
        const smtp=headerField(smtpId,undefined),email=smtp||headerField(emailId,undefined);
        if(!email)return fallback;
        const kind=smtp?'SMTP':headerField(typeId,'SMTP');
        const resolved=kind==='SMTP'?email:kind==='EX'?mail.store.list('mailboxes',box=>box.enabled&&require('./mapi-rops').dn(box).toLowerCase()===String(email).toLowerCase())[0]?.email:undefined;
        if(!resolved)unsupported();
        return {address:address(resolved),name:String(headerField(nameId,fallback?.name||'')).replace(/[\r\n]/g,' ')};
    };
    const originalFrom=addresses.list(parsed.from)[0],originalSender=addresses.list(parsed.sender||parsed.headers?.get('sender'))[0];
    const from=identity(0x0065,0x5d02,0x0042,0x0064,originalFrom?{address:originalFrom.email,name:originalFrom.name}:{address:auth.mailbox.email});
    const sender=identity(0x0c1f,0x5d01,0x0c1a,0x0c1e,originalSender?{address:originalSender.email,name:originalSender.name}:undefined);
    const files = object.attachments
        ? await require('./mapi-attachments').files(mail, object,auth)
        : attachments(parsed);
    const source=object.contentCopy?.signature===require('./mapi-message-content').signature(object)?object.contentCopy.item:undefined;
    const bytes = source ? await mail.store.getBlob(source.blob) : await compose({
        from,sender,
        to: recipients(1),
        cc: recipients(2),
        bcc: recipients(3),
        subject: field(0x0037,object.values.has(0x0e1d) || object.values.has(0x003d)
            ? field(0x003d,previous?.subjectPrefix||'')+field(0x0e1d,previous?.normalizedSubject||parsed.subject||'') : parsed.subject || ''),
        text: field(0x1000, parsed.text || ''),
        html: htmlText,
        attachments: files,
        messageId: headerField(0x1035,parsed.messageId),
        inReplyTo:headerField(0x1042,parsed.inReplyTo),references:headerField(0x1039,parsed.references),
        headers,
        priority: { 0: 'low', 1: 'normal', 2: 'high' }[field(0x0017, 1)]
    });
    const blob = source?.blob || await mail.store.putBlob(bytes),
        result = await mail.parse(bytes);
    // MIME is canonical UTF-8; property bytes and their reported codepage must
    // agree on subsequent reads, including after restart.
    if(object.propertyTypes?.has(0x3fde))object.values.set(0x3fde,65001);
    if(html!==undefined) {
        object.values.set(0x1013,Buffer.from(result.html||''));object.streamValues?.delete(0x10130102);
    }
    if(object.propertyTypes?.has(0x1016))object.values.set(0x1016,result.html?3:1);
    // MIME groups inline parts separately. Match the encoded part order rather
    // than assuming it is the same as the MAPI attachment table order.
    let attachmentMetadata;
    if (object.attachments) {
        const entries = [...object.attachments.values()];
        const signature = (file) =>
            crypto
                .createHash('sha256')
                .update(file.content)
                .update(
                    '\0' +
                        String(file.filename || 'attachment')
                            .replace(/[\r\n]/g, '')
                            .slice(0, 255)
                )
                .update('\0' + String(file.cid || '').replace(/^<|>$/g, ''))
                .digest('hex');
        const buckets = new Map();
        for (const [index, file] of files.entries()) {
            const key = signature(file);
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(entries[index]);
        }
        attachmentMetadata = result.attachments.map((file) => buckets.get(signature(file))?.shift());
        if (attachmentMetadata.some((item) => !item)) throw new Error('Attachment identity mismatch');
    }
    await scope.transaction('mapi-save:' + crypto.randomUUID(), (store) => {
        const current = store.get('messages', object.id),
            box = store.get('mailboxes', auth.mailbox.id);
        if (!force && current?.revision !== previous?.revision)
            throw Object.assign(new Error('Draft changed'), { mapiCode: 0x80040109 });
        const usedBytes = box.usedBytes - (current?.size || 0) + bytes.length;
        const folderId=object.folder||current?.folder,folder=store.get('folders',folderId);
        if((!folder&&!require('./mapi-identifiers').virtualFolders.has(folderId))||folder?.searchFolder)
            throw Object.assign(new Error('Draft folder unavailable'),{mapiCode:0x8004010f});
        require('./quota').check(store, { ...box, usedBytes });
        messageProperties.retainSearchKey(scope,object);
        const metadata=messageProperties.serialize(object);messageProperties.check(store,object.id,metadata);
        return [
            {
                collection: 'messages',
                id: object.id,
                value: {
                    ...current,
                    folder: folderId,
                    mapiCreatedAt:require('./mapi-change-tracking').createdAt(current)||object.createdAt,
                    draft: previous?.draft ?? (object.values.has(0x0e07)?!!(object.values.get(0x0e07)&8):true),
                    read: object.values.has(0x0e07) ? !!(object.values.get(0x0e07)&1) : current?.read ?? true,
                    blob,
                    size: bytes.length,
                    subject: result.subject || '',
                    ...(object.values.has(0x003d) ? {subjectPrefix:object.values.get(0x003d)} : {}),
                    ...(object.values.has(0x0e1d) ? {normalizedSubject:object.values.get(0x0e1d)} : {}),
                    from: result.from?.text||auth.mailbox.email,
                    to: result.to?.text || '',
                    date: source?.date || new Date().toISOString(),
                    ...(source?.receivedAt?{receivedAt:source.receivedAt}:{}),
                    ...(source?.messageId?{messageId:source.messageId}:{}),
                    preview: String(result.text || '').slice(0, 240),
                    hasAttachments: result.attachments.length > 0,
                    mapiProperties:metadata,
                    ...require('./mapi-message-labels').changes(store,object),
                    ...(attachmentMetadata
                        ? {
                              attachmentIds: attachmentMetadata.map((file) => file.identity),
                              mapiAttachmentNumbers: attachmentMetadata.map((file) => file.number),
                              mapiNextAttachment: object.nextAttachment,
                              mapiAttachmentProperties: attachmentMetadata.map((file) => ({
                                  identity: file.identity,
                                  createdAt: file.createdAt,
                                  values: Object.fromEntries([...file.values].filter(([id]) => id !== 0x3701))
                              }))
                          }
                        : {})
                }
            },
            { collection: 'mailboxes', id: box.id, value: { ...box, usedBytes } }
        ];
    });
    object.revision = scope.get('messages', object.id).revision;
    object.changedMetadata=new Set();
    object.receivedOnly=!scope.get('messages',object.id).draft;
    object.dirty = false;
    object.values.delete(0x0e07);
    delete object.contentCopy;
}
async function submit(mail, auth, object) {
    if(object.classRejected)unsupported();
    if (!object.writable || object.submitted) unsupported();
    if(object.failedStreamTags?.size||object.failedAttachments?.size)
        throw Object.assign(new Error('Message has an incomplete stream'),{mapiCode:0x80040109});
    if(object.dirty)await save(mail,auth,object);
    const scope = mail.store.forMailbox(auth.mailbox.id),
        item = scope.get('messages', object.id);
    if (!item?.draft || item.queued || item.revision !== object.revision) unsupported();
    const bytes = await mail.store.getBlob(item.blob);
    const parsed=await mail.parse(bytes),sender=require('./mapi-message-addresses').list(parsed.sender||parsed.headers?.get('sender'));
    if(sender.some(identity=>address(identity.email)!==auth.mailbox.email))unsupported();
    await mail.submit(auth, bytes, 'mapi:' + item.id + ':' + item.revision, true, (store) => {
        if (store.get('messages', item.id)?.revision !== item.revision) throw new Error('Draft changed');
        const box = store.get('mailboxes', auth.mailbox.id);
        return [
            { collection: 'messages', id: item.id, value: null },
            {
                collection: 'mailboxes',
                id: box.id,
                value: { ...box, usedBytes: Math.max(0, box.usedBytes - item.size) }
            }
        ];
    },messageProperties.retained(item));
    object.submitted = true;
}
module.exports = { value, properties, recipients, prepare, updateRecipients, save, submit,sensitivity };
