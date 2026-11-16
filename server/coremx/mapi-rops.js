'use strict';
const crypto = require('node:crypto');
const { Reader, Writer, pack, unpack, guid } = require('./mapi-binary');
const composition = require('./mapi-compose');
const attachment = require('./mapi-attachments');
const streams = require('./mapi-streams');
const state = require('./mapi-state');
const named = require('./mapi-names');
const objectProperties = require('./mapi-object-properties');
const replicas = require('./mapi-replicas');
const tables = require('./mapi-table');
const identities = require('./mapi-object-identity');
const { dn,fid } = require('./mapi-identifiers');
const notifications = require('./mapi-notifications');
const restrictions = require('./mapi-restrictions');
const searchFolders = require('./mapi-search-folders');
const permissions = require('./mapi-permissions');
const associated = require('./mapi-associated');
const categories=require('./mapi-categories');
const bookmarks=require('./mapi-bookmarks');
const messageAddresses=require('./mapi-message-addresses');
const messageProperties=require('./mapi-message-properties');
const contacts=require('./mapi-contacts'),pim=require('./mapi-pim');
const transferUpload=require('./mapi-fast-transfer-upload');
const propertyCopy=require('./mapi-copy-properties');
const messageMoveCopy=require('./mapi-move-copy');
const messageRecord=require('./mapi-message-record'),messageDelete=require('./mapi-delete-messages');
const fastTransfer=require('./mapi-fast-transfer');
const synchronization=require('./mapi-ics');
const NOT_FOUND = 0x8004010f,
    NOT_SUPPORTED = 0x80040102;
function restrictionShape(node) {
    return {type:node.type,...node.tag?{tag:node.tag.toString(16)}:{},
        ...node.relop!==undefined?{relop:node.relop}:{},...node.mask!==undefined?{mask:node.mask}:{},
        ...node.fuzzy!==undefined?{fuzzy:node.fuzzy}:{},
        ...(node.tag>>>16)===0x001a?{contactClass:node.value==='IPM.Contact',noteClass:node.value==='IPM.Note'}:{},
        ...node.children?{children:node.children.map(restrictionShape)}:{},...node.child?{child:restrictionShape(node.child)}:{}};
}
const fail = (code = NOT_SUPPORTED) => {
    throw Object.assign(new Error('MAPI operation failed'), { mapiCode: code });
};
const virtual = [
    ['root', 'Mailbox root', null],
    ['deferred', 'Deferred Action', 'root'],
    ['spooler', 'Spooler Queue', 'root'],
    ['ipm', 'Mailbox', 'root'],
    ['common', 'Common Views', 'root'],
    ['schedule', 'Schedule', 'root'],
    ['search', 'Search', 'root'],
    ['views', 'Views', 'root'],
    ['shortcuts', 'Shortcuts', 'root']
].map(([id, name, parent]) => ({
    id: 'mapi_' + id,
    name,
    parent: parent ? 'mapi_' + parent : null,
    virtual: true,
    type: 12
}));
function folders(scope) {
    return [
        ...virtual,
        ...scope.list('folders').map((f) => ({ ...f, parent: f.parent === '0' ? 'mapi_ipm' : f.parent }))
    ].map(folder=>require('./mapi-change-tracking').folder(scope,folder));
}
function lookup(items, box, id) {
    const matches = items.filter((item) => fid(box, item.id) === id);
    if (matches.length !== 1) fail(NOT_FOUND);
    return matches[0];
}
function tags(r,limit=256) {
    const count = r.u16();
    if (count > limit) throw Object.assign(new Error('MAPI property-tag limit'),{mapiCount:count});
    return Array.from({ length: count }, () => r.u32());
}
function synchronizationProperties(r) {
    const count=r.u16();if(count>256)throw new Error('MAPI synchronization property limit');
    return Array.from({length:count},()=>{const tag=r.u32();return {tag,value:composition.value(r,tag&0xffff)};});
}
function decode(bytes) {
    if (!bytes.length) return {handles:[],ops:[],ropBytes:Buffer.alloc(0)};
    const all = new Reader(unpack(bytes)),
        size = all.u16();
    if (size < 2) throw new Error('Invalid ROP size');
    const r = new Reader(all.take(size - 2)),
        handles = [];
    while (all.offset < all.bytes.length) handles.push(all.u32());
    if (handles.length > 256) throw new Error('MAPI handle limit');
    const ops = [];
    while (r.offset < r.bytes.length) {
        if (ops.length >= 256) throw new Error('MAPI operation limit');
        const op = { start:r.offset,id: r.u8(), logon: r.u8(), input: r.u8() };
        try {
        switch (op.id) {
            case 0x72:
                op.output=r.u8();op.importFlags=r.u8();op.importProperties=synchronizationProperties(r);break;
            case 0x73:
                op.hierarchyProperties=synchronizationProperties(r);op.importProperties=synchronizationProperties(r);break;
            case 0x74:
                op.importFlags=r.u8();op.importProperties=synchronizationProperties(r);break;
            case 0x78:
                op.moveParts=Array.from({length:5},()=>Buffer.from(r.sized(65536)));break;
            case 0x80:
                op.readStateData=Buffer.from(r.take(r.u16()));break;
            case 0x70:
                op.output=r.u8();op.synchronizationType=r.u8();op.sendOptions=r.u8();op.synchronizationFlags=r.u16();
                op.synchronizationRestriction=Buffer.from(r.take(r.u16()));op.synchronizationExtraFlags=r.u32();op.tags=tags(r,4096);break;
            case 0x75:
                op.stateProperty=r.u32();op.stateSize=r.u32();break;
            case 0x76:
                op.stateData=Buffer.from(r.take(r.u32()));break;
            case 0x77:
                break;
            case 0x82:
                op.output=r.u8();break;
            case 0x7e:
                op.output=r.u8();op.contentsCollector=r.u8();break;
            case 0x1f:
                op.message=r.u64();break;
            case 0x33:
                op.destination=r.u8();{const count=r.u16();if(count>messageMoveCopy.MAX_MESSAGES)throw Object.assign(new Error('MAPI move/copy limit'),{mapiCode:0x8007000e,mapiCount:count});op.messages=Array.from({length:count},()=>r.u64());}op.asynchronous=r.u8();op.copy=r.u8();break;
            case 0x1e:
            case 0x91:
                op.asynchronous=r.u8();op.notify=r.u8();{const count=r.u16();if(count>1000)throw new Error('MAPI message deletion limit');op.messages=Array.from({length:count},()=>r.u64());}break;
            case 0x4d:
            case 0x69:
                op.output=r.u8();op.level=r.u8();op.flags=op.id===0x4d?r.u32():r.u8();op.sendOptions=r.u8();op.tags=tags(r,4096);break;
            case 0x4e:
                op.bufferSize=r.u16();if(op.bufferSize===0xbabe)op.bufferSize=r.u16();break;
            case 0x86:
                op.version=Array.from({length:3},()=>r.u16());break;
            case 0x53:
                op.output=r.u8();op.sourceOperation=r.u8();op.flags=r.u8();break;
            case 0x54:
            case 0x9d:
                op.transferData=Buffer.from(r.take(r.u16()));break;
            case 0x39:
            case 0x67:
                op.destination=r.u8();op.asynchronous=r.u8();op.subobjects=op.id===0x39?r.u8():1;op.flags=r.u8();op.tags=tags(r,4096);break;
            case 0x43: op.objectId=r.u64();break;
            case 0x44: op.longTermId=Buffer.from(r.take(24));break;
            case 0x7f:
                op.idCount = r.u32();
                break;
            case 0x56:
                op.flags = r.u8();
                {
                    const count = r.u16();
                    if (count > 4096) throw Object.assign(new Error('MAPI named-property limit'),{mapiCount:count});
                    op.names = Array.from({ length: count }, () => named.decode(r));
                }
                break;
            case 0x55:
                {
                    const count = r.u16();
                    if (count > 4096) throw Object.assign(new Error('MAPI named-property limit'),{mapiCount:count});
                    op.ids = Array.from({ length: count }, () => r.u16());
                }
                break;
            case 0x01:
            case 0x7b:
            case 0x17:
            case 0x16:
            case 0x38:
            case 0x5d:
            case 0x5e:
            case 0x49:
            case 0x1b:
            case 0x81:
                break; // Operations with no additional request fields.
            case 0xfe:
                op.output = op.input;
                op.flags = r.u8();
                op.openFlags = r.u32();
                r.u32();
                {
                    const s = new Reader(r.take(r.u16()));
                    op.dn = s.string();
                    s.end();
                }
                break;
            case 0x02:
                op.output = r.u8();
                op.folder = r.u64();
                op.flags = r.u8();
                break;
            case 0x03:
                op.output = r.u8();
                op.codepage = r.u16();
                op.folder = r.u64();
                op.flags = r.u8();
                op.message = r.u64();
                break;
            case 0x46:
                op.output=r.u8();op.codepage=r.u16();op.flags=r.u8();break;
            case 0x06:
                op.output = r.u8();
                op.codepage = r.u16();
                op.folder = r.u64();
                op.associated = r.u8();
                break;
            case 0x0f:
                op.rowId=r.u32();op.reserved=r.u16();break;
            case 0x10:
                op.reserved=r.u16();break;
            case 0x0d:
                r.u32();break; // Reserved, ignored by MS-OXCROPS.
            case 0x0a:
                op.properties = composition.properties(r);
                break;
            case 0x0b:
            case 0x7a:
                op.tags=tags(r);break;
            case 0x3e:
            case 0x3f:
                op.output=r.u8();op.flags=r.u8();break;
            case 0x0c:
            case 0x25:
                op.response = op.input;
                op.input = r.u8();
                op.flags = r.u8();
                break;
            case 0x21:
                op.output = r.u8();
                op.flags = r.u8();
                break;
            case 0x22:
                op.output = r.u8();
                op.flags = r.u8();
                op.attachment = r.u32();
                break;
            case 0x23:
                op.output = r.u8();
                break;
            case 0x24:
                op.attachment = r.u32();
                break;
            case 0x2d:
                op.data = Buffer.from(r.take(r.u16()));
                break;
            case 0x2e:
                op.origin = r.u8();
                op.offset = r.u64();
                break;
            case 0x2f:
                op.size = r.u64();
                break;
            case 0x0e:
                op.tags = tags(r);
                op.recipients = composition.recipients(r, op.tags);
                break;
            case 0x32:
                op.flags = r.u8();
                break;
            case 0x04:
            case 0x05:
                op.output = r.u8();
                op.flags = r.u8();
                break;
            case 0x07:
                op.limit = r.u16();
                op.unicode = r.u16();
                op.tags = tags(r,4096);
                break;
            case 0x12:
                op.flags = r.u8();
                op.tags = tags(r);
                break;
            case 0x13: {
                op.flags = r.u8();
                const count = r.u16();
                if (count > 16) throw new Error('MAPI sort key limit');
                op.categories = r.u16(); op.expanded = r.u16();
                op.orders = Array.from({length:count},() => ({tag:r.u32(),direction:r.u8()}));
                break;
            }
            case 0x29:
                op.output = r.u8();
                op.notificationTypes = r.u16();
                if (op.notificationTypes & 0x400) op.reserved = r.u8();
                op.wholeStore = r.u8();
                if (!op.wholeStore) { op.folder = r.u64(); op.message = r.u64(); }
                break;
            case 0x1c:
                op.output=r.u8();op.folderType=r.u8();op.unicode=r.u8();op.openExisting=r.u8();op.reserved=r.u8();
                op.displayName=r.string(!!op.unicode);op.comment=r.string(!!op.unicode);
                break;
            case 0x1d:
                op.flags=r.u8();op.folder=r.u64();break;
            case 0x14:
                op.flags=r.u8();op.restriction=restrictions.parse(r.take(r.u16()));break;
            case 0x4f:
                op.flags=r.u8();op.restriction=restrictions.parse(r.take(r.u16()));
                op.origin=r.u8();op.bookmark=Buffer.from(r.take(r.u16()));break;
            case 0x30: {
                op.restrictionBytes=Buffer.from(r.take(r.u16()));
                restrictions.parse(op.restrictionBytes);
                const count=r.u16();if(count>256)throw new Error('MAPI search scope limit');
                op.searchFolders=Array.from({length:count},()=>r.u64());op.flags=r.u32();break;
            }
            case 0x31:
                op.unicode=r.u8();op.includeRestriction=r.u8();op.includeFolders=r.u8();break;
            case 0x15:
                op.flags = r.u8();
                op.forward = r.u8();
                op.count = r.u16();
                break;
            case 0x18:
                op.origin = r.u8();
                op.count = r.i32();
                op.wantCount = r.u8();
                break;
            case 0x19:
                op.bookmark=Buffer.from(r.take(r.u16()));op.count=r.i32();op.wantCount=r.u8();break;
            case 0x1a:
                op.numerator=r.u32();op.denominator=r.u32();break;
            case 0x89:
                op.bookmark=Buffer.from(r.take(r.u16()));break;
            case 0x59:
                op.count=r.u16();op.categoryId=r.u64();break;
            case 0x5a:
                op.categoryId=r.u64();break;
            case 0x6b:
                op.rowId=r.u64();op.instanceNumber=r.u32();break;
            case 0x6c:
                op.collapseState=Buffer.from(r.take(r.u16()));break;
            case 0x27:
                op.messageClass = r.string();
                break;
            case 0x2b:
                op.output = r.u8();
                op.tag = r.u32();
                op.flags = r.u8();
                break;
            case 0x2c:
                op.count = r.u16();
                if (op.count === 0xbabe) op.count = r.u32();
                break;
            case 0x11:
                op.response = op.input;
                op.input = r.u8();
                op.flags = r.u8();
                break;
            default:
                throw Object.assign(new Error('Unsupported ROP: ' + op.id.toString(16)), {
                    mapiCode: NOT_SUPPORTED
                });
        }
        for (const index of (op.id===1?[]:[op.input, op.output, op.response]).filter((i) => i !== undefined))
            if (index >= handles.length) throw new Error('Invalid MAPI handle index');
        } catch(error) {error.mapiRop=op.id;error.mapiOffset=r.offset;throw error;}
        ops.push(op);
    }
    return { handles, ops,ropBytes:r.bytes };
}
async function property(mail, box, object, tag, cache = {}) {
    if(object.embedded) {
        const result=require('./mapi-embedded').property(mail.store.forMailbox(box.id),box,object,tag);
        return result?result.value:object.values.get(0x001a)===require('./mapi-embedded').CLASS?property(mail,box,object.inherited,tag,cache):undefined;
    }
    if(object.type==='category')return categories.property(box,object,tag);
    if(tag===0x0ff50003&&object.tableRow)return 1;
    if(object.mvInstance) {
        if((tag>>>16)===(object.mvInstance.tag>>>16)&&(tag&0x3000)===0x3000) {
            const type=tag&0xfff,storedType=object.mvInstance.tag&0xfff;
            return type===storedType || ([30,31].includes(type)&&[30,31].includes(storedType)) ? object.mvInstance.value : undefined;
        }
        if(tag===0x674e0003)return object.mvInstance.number;
        if(tag===0x0ff60102)return new Writer().u64(fid(box,object.id)).u16(object.mvInstance.tag>>>16).u32(object.mvInstance.number).finish();
    }
    if(object.type==='permission')return permissions.property(object,tag);
    if (object.type === 'attachment') return attachment.property(mail, object, tag, cache, box);
    const scope = mail.store.forMailbox(box.id),
        id = tag >>> 16;
    // PidTagParentDisplay exists only on search-results contents rows. Resolve
    // the actual source folder rather than accepting saved client metadata.
    if(id===0x0e05)return object.type==='message'&&object.searchResult&&object.tableRow&&[30,31].includes(tag&0xffff)
        ?folders(scope).find(folder=>folder.id===messageRecord.get(scope,object)?.folder)?.name:undefined;
    if(object.type==='message'&&object.associated)return associated.property(scope,box,object,tag,cache);
    if (object.type === 'folder' && !folders(scope).some(folder => folder.id === object.id)) return undefined;
    const clientValue = objectProperties.read(scope, object, tag);
    if(clientValue===objectProperties.DELETED)return undefined;
    if (clientValue !== undefined) return clientValue;
    const identityItem = object.type === 'folder' ? folders(scope).find(f => f.id === object.id)
        : object.type === 'message' ? messageRecord.get(scope,object) : box;
    if((id===0x3007||id===0x3008&&identityItem?.virtual)&&['message','folder'].includes(object.type)) {
        // Virtual folders originate with the mailbox's immutable default
        // folders; mailbox.recordedAt changes whenever quota/usage changes.
        const origin=identityItem?.virtual?scope.list('folders',folder=>folder.type===2)[0]:identityItem;
        const at=id===0x3008&&identityItem?.mapiModifiedAt?identityItem.mapiModifiedAt:require('./mapi-change-tracking').createdAt(origin)||object.createdAt;
        return (tag&0xffff)===64&&at?(BigInt(Date.parse(at))+11644473600000n)*10000n:undefined;
    }
    if(id===0x3008&&object.type==='message'&&!identityItem&&object.createdAt)
        return (tag&0xffff)===64?(BigInt(Date.parse(object.createdAt))+11644473600000n)*10000n:undefined;
    if(object.type!=='logon'&&require('./mapi-change-tracking').PROVIDER.has(id))
        return identityItem?require('./mapi-change-tracking').property(box,{...identityItem,kind:object.type==='folder'?'folders':'messages'},tag):undefined;
    if (identityItem) {
        const value = identities.property(scope,box,object,identityItem,tag);
        if (value !== undefined) return value;
    }
    if(object.type==='message') {
        const contact=pim.read(scope,object,tag);
        if(contact)return contact.value;
        if([0x1016,0x3fde,0x0e1f].includes(id)) {
            if((tag&0xffff)!==(id===0x0e1f?11:3))return undefined;
            if(id===0x0e1f)return false; // No synchronized compressed RTF body is advertised.
            if(id===0x3fde)return object.dirty&&object.values?.has(id)?object.values.get(id):65001;
            const html=streams.value(object,0x10130102)??object.values?.get(0x1013);
            if(html?.length)return 3;
            if(object.values?.has(0x1000)||streams.value(object,0x1000001f)!==undefined)return 1;
            const item=messageRecord.get(scope,object);
            const parsed=cache.parsed||(item?.blob?(cache.parsed=await mail.parse(await mail.store.getBlob(item.blob))):{});
            return parsed.html?3:1;
        }
        const metadata=messageProperties.read(scope,object,tag,cache);
        if(metadata===messageProperties.ABSENT)return undefined;
        if(metadata!==undefined)return metadata;
        const value=await messageAddresses.property(mail,box,object,tag,cache);
        if(value!==undefined)return value;
    }
    const types = [
        0x3001, 0x3004, 0x3613, 0x0037,0x003d, 0x0e1d, 0x001a, 0x0e04, 0x0c1a, 0x1035, 0x1000, 0x0c1f, 0x0e03
    ].includes(id)
        ? [30, 31]
          : [0x6748, 0x6749, 0x674a,0x674d].includes(id)
          ? [20]
          : [0x3008,0x0e06,0x0039].includes(id)
            ? [64]
            : [0x0ff9, 0x1013].includes(id)
              ? [258]
              : [0x360a, 0x0e1b,0x10f4].includes(id)
                ? [11]
                : [3];
    if (!types.includes(tag & 0xffff)) return undefined;
    const streamed = streams.value(object, tag);
    if (streamed !== undefined) return streamed;
    if (object.type === 'message' && id === 0x0e1b && object.attachments) return object.attachments.size > 0;
    if (object.values?.has(id)) return object.values.get(id);
    const item =
        object.type === 'folder'
            ? folders(scope).find((f) => f.id === object.id)
            : object.type === 'message'
              ? messageRecord.get(scope,object)
              : box;
    if (!item) return undefined;
    const parent = object.type === 'message' ? item.folder : item.parent;
    const base = {
        0x3001: item.name || item.subject || box.email,
        0x3005: object.depthLevel || 0,
        0x6748: fid(box, object.type === 'message' ? item.folder : item.id),
        0x6749: parent ? fid(box, parent) : 0n,
        0x674a: object.type === 'message' ? fid(box, item.id) : undefined,
        0x674d: fid(box,item.id),
        0x674e: 0,
        0x0ffe: object.type === 'message' ? 5 : object.type === 'folder' ? 3 : 1,
        0x0ff4: object.softDeleted?6:63,
        0x0ff7: object.softDeleted?0:1,
        0x0ff9: object.type==='logon' ? guid(box.id) : crypto.createHash('sha256').update(box.id+':'+object.type+':'+item.id).digest().subarray(0,16),
        0x3008:
            (BigInt(Date.parse(item.mapiModifiedAt || item.recordedAt || item.date || '2026-01-01T00:00:00Z')) + 11644473600000n) *
            10000n
    };
    if (Object.hasOwn(base, id)) return base[id];
    if (object.type === 'folder') {
        const messages = item.searchFolder ? (cache.searchItems ||= await searchFolders.select(scope,item,folders(scope),(m,tag,cache)=>property(mail,box,{type:'message',id:m.id},tag,cache)))
            : scope.list('messages', (m) => m.folder === item.id);
        return {
            0x3004: item.comment || '',
            0x10f4: !!item.hidden,
            0x6639: permissions.OWNER_RIGHTS,
            0x3601: item.searchFolder ? 2 : item.id==='mapi_root' ? 0 : 1,
            0x3602: messages.length,
            0x3603: messages.filter((m) => !m.read).length,
            0x3617: scope.list('mapiAssociatedMessages',m=>m.folder===item.id).length,
            0x360a: folders(scope).some((f) => f.parent === item.id),
            0x3613: item.containerClass ||
                { 7: 'IPF.Task', 8: 'IPF.Appointment', 9: 'IPF.Contact', 10: 'IPF.StickyNote' }[item.type] ||
                'IPF.Note'
        }[id];
    }
    if (object.type === 'message') {
        const values = {
            0x0037: item.subject || '',
            0x0e1d: item.normalizedSubject ?? item.subject ?? '',
            0x003d: item.subjectPrefix || '',
            0x001a: 'IPM.Note',
            0x0e07: (item.read ? 1 : 0) | (item.draft ? 8 : 0) | (item.hasAttachments ? 16 : 0),
            0x0e17: 0,
            0x0e08: item.size || 0,
            0x0e1b: !!item.hasAttachments,
            0x0e04: item.to || '',
            0x0c1a: item.from || '',
            0x1035: item.messageId || '',
            0x0017: item.importance ?? 1,
            0x0e06: (BigInt(Date.parse(item.receivedAt || item.date || item.recordedAt)) + 11644473600000n) * 10000n,
            0x0039: (BigInt(Date.parse(item.date || item.recordedAt)) + 11644473600000n) * 10000n
        };
        if (Object.hasOwn(values, id)) return values[id];
        if ([0x1000, 0x1013, 0x0c1f, 0x0e03,0x0036].includes(id)) {
            const parsed =
                cache.parsed || (cache.parsed = await mail.parse(await mail.store.getBlob(item.blob)));
            return {
                0x1000: parsed.text || '',
                0x1013: parsed.html?Buffer.from(parsed.html):undefined,
                0x0c1f: parsed.from?.value?.[0]?.address || '',
                0x0e03: parsed.cc?.text || '',
                0x0036:composition.sensitivity(parsed)
            }[id];
        }
    }
    return undefined;
}
function encodeValue(tag, value) {
    const w = new Writer();
    const type=tag&0xffff;
    if((type&0x3000)===0x3000)return encodeValue((tag&~0x3000)>>>0,value);
    if ([0x1002,0x1003,0x1014,0x101e,0x101f,0x1040,0x1048,0x1102].includes(type)) {
        if (!Array.isArray(value) || value.length>256) return null;
        w.u32(value.length);
        let length=4;
        for(const item of value) {
            const bytes=encodeValue(type&0xfff,item);
            if (!bytes || (length+=bytes.length)>65535) return null;
            w.bytes(bytes);
        }
        return w.finish();
    }
    switch (tag & 0xffff) {
        case 2:
            return w.u16(Number(value)).finish();
        case 3:
            return w.u32(Number(value)).finish();
        case 5:
            return typeof value==='number'&&Number.isFinite(value)?w.f64(value).finish():null;
        case 11:
            return w.u8(value ? 1 : 0).finish();
        case 20:
        case 64:
            return w.u64(value).finish();
        case 30:
        case 31:
            return w.string(value, (tag & 0xffff) === 31).finish();
        case 251:
        case 258: {
            const b = Buffer.from(value);
            if((tag&0xffff)===251&&!require('./mapi-binary').validServerId(b))return null;
            if (b.length > 65535) return null;
            return w.u16(b.length).bytes(b).finish();
        }
        case 72:
            return w.bytes(value).finish();
        default:
            return null;
    }
}
async function row(mail, box, object, columns, limit = 32768,cache = {},diagnostic,unicode=true) {
    const values = [],
        properties = new Map();
    let used = 1;
    for (const tag of columns) {
        const unspecified=(tag&0xffff)===0;
        if (!properties.has(tag)) {
            let actual=tag,value;
            if(unspecified) {
                const strings=unicode?[31,30]:[30,31],multipleStrings=unicode?[0x101f,0x101e]:[0x101e,0x101f],types=[...strings,258,3,5,11,20,64,72,2,...multipleStrings,0x1003,0x1002,0x1014,0x1040,0x1048,0x1102,251];
                for(const type of types){const candidate=((tag&0xffff0000)|type)>>>0;value=await property(mail,box,object,candidate,cache);if(value!==undefined){actual=candidate;break;}}
            } else value=await property(mail,box,object,tag,cache);
            properties.set(tag,{actual,value});
        }
        const {actual,value}=properties.get(tag),prefix=unspecified?2:0;
        const size = Buffer.isBuffer(value)
            ? value.length + 2
            : typeof value === 'string'
              ? (value.length + 1) * ((actual & 0xffff) === 31 ? 2 : 1)
              : 16;
        const candidate =
            value === undefined || size > (limit || 32768) || used + size > 48000
                ? null
                : encodeValue(actual, value);
        const encoded=candidate && candidate.length <= (limit || 32768) && used+candidate.length+prefix+1<=48000 ? candidate : null;
        used += prefix+(encoded ? encoded.length + 1 : 5);
        values.push(
            encoded && encoded.length <= (limit || 32768)
                ? (unspecified?new Writer().u16(actual&0xffff):new Writer()).u8(0).bytes(encoded).finish()
                : new Writer()
                      .bytes(unspecified?new Writer().u16(10).finish():Buffer.alloc(0)).u8(10)
                      .u32(value === undefined ? NOT_FOUND : 0x8007000e)
                      .finish()
        );
    }
    if(diagnostic && object.type==='attachment')diagnostic('attachment-row-properties',{
        attachmentNumber:object.number,columnCount:columns.length,
        missingTags:columns.filter(tag=>properties.get(tag).value===undefined).map(tag=>tag.toString(16))
    });
    return new Writer().u8(1).bytes(Buffer.concat(values)).finish();
}
async function tableModel(scope, object, objects, mail, box) {
    if (object.type !== 'table') fail();
    let items;
    if(object.rules) {
        if(!folders(scope).some(f=>f.id===object.folder))fail(NOT_FOUND);
        // No Exchange rules can yet be authored. Approval-policy rules are a different service.
        items=[];
    } else if(object.permissions) {
        const folder=folders(scope).find(f=>f.id===object.folder);
        if(!folder)fail(NOT_FOUND);
        items=permissions.rows(box,folder,object.flags);
    } else if(object.softDeletes) {
        items=scope.list('mapiDeletedMessages',m=>m.folder===object.folder&&!!m.associated===!!object.associated).map(m=>({type:'message',id:m.id,folder:m.folder,associated:!!m.associated,softDeleted:true}));
    } else if(object.associated) {
        items=scope.list('mapiAssociatedMessages',m=>m.folder===object.folder).map(m=>({type:'message',id:m.id,folder:m.folder,associated:true}));
    } else if (object.attachmentTable) {
        const parent = objects.get(object.parent);
        if (!parent) fail(NOT_FOUND);
        items = [...parent.attachments.values()].map((file) => ({ ...file, type: 'attachment' }));
    } else if (!object.hierarchy && scope.get('folders',object.folder)?.searchFolder) {
        items=(await searchFolders.select(scope,scope.get('folders',object.folder),folders(scope),(m,tag,cache)=>property(mail,box,{type:'message',id:m.id},tag,cache)))
            .map(m=>({type:'message',id:m.id,searchResult:true}));
    } else if(object.hierarchy) {
        const all=folders(scope),seen=new Set([object.folder]);
        const children=(parent,depth)=>all.filter(f=>f.parent===parent).map(f=>({type:'folder',id:f.id,depthLevel:depth}));
        const pending=children(object.folder,0).reverse();items=[];
        while(pending.length&&items.length<512) {
            const next=pending.pop();if(seen.has(next.id))continue;
            seen.add(next.id);items.push(next);
            if(object.depth)pending.push(...children(next.id,next.depthLevel+1).reverse());
        }
    } else items = scope
              .list('messages', (m) => m.folder === object.folder && (m.blob||pim.record(scope,m)))
              .map((m) => ({ type: 'message', id: m.id }));
    const expanded=await tables.expand(items,tables.instanceTag(object.columns,object.orders),(item,tag)=>property(mail,box,item,tag));
    const selected=await restrictions.select(object.restriction,expanded.map(source=>({...source,tableRow:true})),
        (item,tag,cache)=>property(mail,box,item,tag,cache));
    return categories.model(box,object,selected,(item,tag) => property(mail,box,item,tag));
}
async function tableRows(...args) {return (await tableModel(...args)).rows;}
async function contactNotification(mail,box,table,id){
    const scope=mail.store.forMailbox(box.id),item=scope.get('messages',id);
    if(!contacts.record(scope,item)||item.folder!==table.folder)return null;
    const before=scope.list('messages',message=>message.folder===table.folder).map(message=>[message.id,message.revision]);
    const items=await tableRows(scope,table,new Map(),mail,box),index=items.findIndex(row=>row.id===id);
    if(index<0)return null;
    const data=await row(mail,box,items[index],table.columns,4096),prior=index?scope.get('messages',items[index-1].id):null;
    if(JSON.stringify(before)!==JSON.stringify(scope.list('messages',message=>message.folder===table.folder).map(message=>[message.id,message.revision])))
        throw new Error('Contact view changed during notification rendering');
    // MS-OXCNOTIF TableRowModified: current row, insertion predecessor and the
    // exact PropertyRow layout selected by this table's own RopSetColumns.
    return new Writer().u16(0x8100).u16(5).u64(fid(box,item.folder)).u64(fid(box,item.id)).u32(0)
        .u64(prior?fid(box,prior.folder):0n).u64(prior?fid(box,prior.id):0n).u32(0).u16(data.length).bytes(data).finish();
}
async function execute(mail, auth, session, bytes, maxOut, diagnostic = () => {}) {
    const { handles, ops,ropBytes } = decode(bytes),
        box = auth.mailbox,
        scope = mail.store.forMailbox(box.id);
    const frame=10+handles.length*4,capacity=Math.min(maxOut,65543)-frame;
    if(capacity<3)fail(0x8007007a);
    // Reserve bounded durable replies individually; reads consume their actual sizes.
    // The client resumes an unexecuted tail through MS-OXCROPS RopBufferTooSmall.
    const reservation=op=>op.id===0x0a ? 8+op.properties.length*10
        : [0x0b,0x7a].includes(op.id) ? 8+op.tags.length*10
        : op.id===0x33 ? 11 : [0x1e,0x91].includes(op.id) ? 7 : [0x39,0x67].includes(op.id) ? 10 : op.id===0x0c ? 15 : op.id===0x54 ? 15 : op.id===0x9d ? 19 : op.id===0x53 ? 6 : op.id===0x32 || op.id===0x30 ? 6
        : op.id===0x11 || op.id===0x1d ? 7 : op.id===0x1c ? 17
        : op.id===0x7f ? 28 : op.id===0x56 && op.flags===2 && op.names.length ? 8+op.names.length*2 : 0;
    let objects = state.clone(session.objects);
    // Keep at most one parsed MIME snapshot across adjacent OpenMessage and
    // GetProperties reads. Never retain message bodies in the session state.
    let parsedSnapshot;
    const readCache=object=>{
        if(object.type!=='message'||object.associated)return {};
        const blob=messageRecord.get(scope,object)?.blob;
        const key=object.id+':'+blob;
        if(parsedSnapshot?.key!==key)parsedSnapshot={key,cache:{}};
        return parsedSnapshot.cache;
    };
    const messageInfo=async(object,available)=>{
        const cache=readCache(object),recipients=await messageAddresses.recipients(mail,box,object,cache);
        const prefix=await property(mail,box,object,0x003d001f,cache),subject=await property(mail,box,object,0x0e1d001f,cache)
            ?? await property(mail,box,object,0x0037001f,cache) ?? '';
        const candidates=object.associated?[...(object.propertyTypes||[])].map(([id,type])=>id*65536+type):messageProperties.tags(scope,object);
        let hasNamed=false;
        for(const tag of candidates)if(tag>>>16>=0x8000&&await property(mail,box,object,tag,cache)!==undefined){hasNamed=true;break;}
        const body=new Writer().u8(hasNamed?1:0);
        if(prefix)body.u8(4).string(prefix,true);else body.u8(1);
        body.u8(4).string(subject,true).u16(recipients.length).u16(0);
        return body.bytes(messageAddresses.page(recipients,0,available-6-body.finish().length)).finish();
    };
    let nextHandle = session.nextHandle;
    const out = [];
    let used=0,continued=false;
    const retry=(op,needed)=>{
        const available=capacity-used;
        if(available<3)fail(0x8007007a);
        continued=true;
        diagnostic('buffer-retry',{rop:op.id.toString(16),needed:frame+needed,available:Math.min(maxOut,65543)});
        out.push(new Writer().u8(0xff).u16(Math.min(65535,frame+needed))
            .bytes(ropBytes.subarray(op.start,op.start+available-3)).finish());
    };
    const get = (op) => {
        const object = objects.get(handles[op.input]);
        if (!object || object.logon !== op.logon) fail(NOT_FOUND);
        return object;
    };
    const put = (op, object) => {
        if (objects.size >= 256) fail(0x8007000e);
        const handle = ++nextHandle;
        if (handle >= 0xffffffff) fail(0x8007000e);
        objects.set(handle, { ...object, logon: op.logon });
        handles[op.output] = handle;
    };
    for (const [opIndex,op] of ops.entries()) {
        const available=capacity-used-(opIndex+1<ops.length ? 3 : 0),reserved=reservation(op);
        if(reserved && reserved>available){retry(op,reserved+(opIndex+1<ops.length ? 3 : 0));break;}
        const hashId=value=>crypto.createHash('sha256').update(String(value)).digest('hex').slice(0,12);
        const describe=handle=>{
            const object=objects.get(handle);
            return {handle:handle??null,type:object?.type??null,logon:object?.logon??null,
                record:object?.type==='message'?hashId(object.id):null,revision:object?.revision??null};
        };
        const inputInstance=mail.configuration?.mapiDiagnostics===true?describe(handles[op.input]):undefined;
        const trace = code => diagnostic('rop-result', {
            rop: op.id.toString(16), code, flags: op.flags ?? null,
            failedPropertyTag:code&&op.failedPropertyTag?op.failedPropertyTag.toString(16):null,
            classPreflightAccepted:op.classPreflightAccepted??null,
            calendarSaveState:op.calendarSaveState??null,
            calendarBinaryShapes:mail.configuration?.mapiDiagnostics===true&&op.classPreflightAccepted===true?op.properties?.filter(p=>(p.tag&0xffff)===258).flatMap(p=>{
                const name=named.names(scope,[p.tag>>>16])[0];
                if(name?.nameKind!==0||!['90dad86e0b451b1098da00aa003f1305','0220060000000000c000000000000046','0820060000000000c000000000000046'].includes(name.guid))return [];
                const b=p.value;
                const tz=name.guid==='0220060000000000c000000000000046'&&[0x825e,0x825f].includes(name.lid)&&b.length>=10;
                const offset=tz?10+2*b.readUInt16LE(6):0;
                const rule=tz&&b.length>=offset+66?b.subarray(offset,offset+66):null;
                return [{timezone:tz?{version:b[0],minor:b[1],header:b.readUInt16LE(2),reserved:b.readUInt16LE(4),chars:b.readUInt16LE(6),
                    rules:offset<=b.length?b.readUInt16LE(offset-2):null,keyHasNull:offset<=b.length?Array.from({length:b.readUInt16LE(6)},(_,i)=>b.readUInt16LE(8+i*2)).includes(0):null,
                    rule:rule?{version:rule[0],minor:rule[1],reserved:rule.readUInt16LE(2),flags:rule.readUInt16LE(4),year:rule.readUInt16LE(6),xNonzero:rule.subarray(8,22).some(Boolean),
                        biases:[22,26,30].map(i=>rule.readInt32LE(i)),standard:Array.from({length:8},(_,i)=>rule.readUInt16LE(34+i*2)),daylight:Array.from({length:8},(_,i)=>rule.readUInt16LE(50+i*2))}:null}:null,tag:p.tag.toString(16),guid:name.guid,lid:name.lid,size:b.length,header:b.length>=16&&b.subarray(0,16).equals(Buffer.from('040000008200e00074c5b7101a82e008','hex')),
                    exception:b.length>=20&&b.subarray(16,20).some(Boolean),reserved:b.length>=36&&b.subarray(28,36).some(Boolean),dataSize:b.length>=40?b.readUInt32LE(36):null}];
            }):null,
            propertyTags: (op.tags || op.properties?.map(p => p.tag))?.map(tag => tag.toString(16)) || null,
            searchFolder:op.searchFolderId&&mail.configuration?.mapiDiagnostics===true
                ?crypto.createHash('sha256').update(box.id+':'+op.searchFolderId).digest('hex').slice(0,12):null,
            resultRowCount:op.resultRowCount??null,
            tableFolderType:objects.get(handles[op.input])?.type==='table'?scope.get('folders',objects.get(handles[op.input]).folder)?.type??null:null,
            restrictionShape:mail.configuration?.mapiDiagnostics===true&&op.restriction?restrictionShape(op.restriction):null,
            propertyProblemTags:op.propertyProblemTags??null,
            contactReadState:op.contactReadState??null,
            inputInstance,
            outputInstance:mail.configuration?.mapiDiagnostics===true&&op.output!==undefined?describe(handles[op.output]):undefined,
            targetMessage:mail.configuration?.mapiDiagnostics===true&&op.message?hashId(op.message):undefined,
            releaseIgnored:op.releaseIgnored??null,
            objectType: objects.get(handles[op.input])?.type || null,
            rangeSize: op.idCount ?? null,
            folderType: op.folderType ?? null,
            associated: op.associated ?? null,
            messageClassFamily:op.properties?.some(p=>p.tag>>>16===0x001a) ?
                ['^IPM\\.Note$','^IPM\\.Configuration\\.','^IPM\\.Microsoft\\.FolderDesign\\.','^IPM\\.(?:ExtendedRule|Rule)\\.',
                    '^IPM\\.Contact','^IPM\\.Appointment','^IPM\\.Task','^IPM\\.StickyNote','^IPM\\.Activity','^IPM\\.Post',
                    '^IPM\\.Microsoft\\.ScheduleData\\.FreeBusy$']
                    .findIndex(pattern=>new RegExp(pattern,'i').test(op.properties.find(p=>p.tag>>>16===0x001a).value))+1 : null,
            codepage: op.codepage ?? null,
            internetCodepage:op.properties?.find(p=>p.tag===0x3fde0003)?.value??null,
            targetFolderType:op.folder ? folders(scope).find(f=>fid(box,f.id)===op.folder)?.type ?? null : null,
            sortOrders: op.orders?.map(order=>({tag:order.tag.toString(16),direction:order.direction})) ?? null,
            categories: op.categories ?? null,
            expandedCategories:op.expanded ?? null,
            propertyTag: op.tag?.toString(16) ?? null,
            transferPropertyTag:op.transferPropertyTag?.toString(16)??null,
            propertyProblems: op.propertyProblems ?? null,
            notificationTypes:op.notificationTypes??null,wholeStore:op.wholeStore??null,messageScoped:op.id===0x29?!!op.message:null,
            nameCount: op.names?.length ?? null, unresolvedNames: op.unresolvedNames ?? null,
            level:op.level??null,sendOptions:op.sendOptions??null,sourceOperation:op.sourceOperation??null,transferBufferSize:op.bufferSize??null,
            synchronizationType:op.synchronizationType??null,synchronizationFlags:op.synchronizationFlags??null,
            synchronizationExtraFlags:op.synchronizationExtraFlags??null,synchronizationRestrictionBytes:op.synchronizationRestriction?.length??null,
            stateProperty:op.stateProperty??null,stateSize:op.stateSize??op.stateData?.length??null,
            synchronizationStatistics:op.synchronizationStatistics??null,synchronizationComplete:op.synchronizationComplete??null,
            importFlags:op.importFlags??null,importPropertyCount:op.importProperties?.length??null,
            importHierarchyCount:op.hierarchyProperties?.length??null,importReadStateBytes:op.readStateData?.length??null
        });
        // MS-OXCROPS 2.2.6.9.2 uses the SetMessageStatus response ID for Get too.
        const responseId=op.id===0x1f?0x20:op.id;
        const response = new Writer().u8(responseId).u8(op.response ?? op.output ?? op.input);
        const before = state.clone(objects),
            beforeHandles = [...handles],
            beforeNext = nextHandle;
        try {
            if(reserved && state.size(objects)>state.LIMIT-4096)fail(0x8007000e);
            let body = new Writer();
            if(op.id===1) {
                // MS-OXCROPS 3.2.5.3: Release has no response, even on error.
                const target=objects.get(handles[op.input]);
                op.releaseIgnored=!target||target.logon!==op.logon;
                if(target?.logon===op.logon) {
                    if(target.type==='logon') {
                        const removed=new Set();
                        for(const [handle,owned]of objects)if(owned.logon===op.logon){objects.delete(handle);removed.add(handle);}
                        for(let index=0;index<handles.length;index++)if(removed.has(handles[index]))handles[index]=0xffffffff;
                    } else {state.release(objects,handles[op.input]);handles[op.input]=0xffffffff;}
                } else if(!target&&op.input<handles.length)handles[op.input]=0xffffffff;
                trace(0);continue;
            }
            if (op.id === 0xfe) {
                if (!(op.flags & 1) || op.openFlags & 3 || op.dn.toLowerCase() !== dn(box).toLowerCase())
                    fail(0x80070005);
                for (const [handle, object] of objects) if (object.logon === op.logon) objects.delete(handle);
                put(op, { type: 'logon', id: box.id });
                const folderIds = [
                    'mapi_root',
                    'mapi_deferred',
                    'mapi_spooler',
                    'mapi_ipm',
                    ...[2, 6, 5, 4].map((type) => scope.list('folders', (f) => f.type === type)[0]?.id),
                    'mapi_common',
                    'mapi_schedule',
                    'mapi_search',
                    'mapi_views',
                    'mapi_shortcuts'
                ];
                body.u8(op.flags & 7);
                for (const id of folderIds) body.u64(fid(box, id));
                const now = new Date();
                body.u8(7)
                    .bytes(guid(box.id))
                    .u16(1)
                    .bytes(guid(box.id))
                    .u8(now.getUTCSeconds())
                    .u8(now.getUTCMinutes())
                    .u8(now.getUTCHours())
                    .u8(now.getUTCDay())
                    .u8(now.getUTCDate())
                    .u8(now.getUTCMonth() + 1)
                    .u16(now.getUTCFullYear())
                    .u64(0)
                    .u32(0);
            } else {
                const object = get(op);
                switch (op.id) {
                    case 0x70:
                        put(op,synchronization.configure(object,op));break;
                    case 0x75:
                        synchronization.begin(object,op.stateProperty,op.stateSize);break;
                    case 0x76:
                        synchronization.append(object,op.stateData);break;
                    case 0x77:
                        synchronization.end(object);break;
                    case 0x82:
                        put(op,await synchronization.getState(mail,auth,object));break;
                    case 0x7e:
                        if(object.type==='folder'&&!folders(scope).some(f=>f.id===object.id))fail(NOT_FOUND);
                        put(op,synchronization.collector(object,op.contentsCollector));break;
                    case 0x72:
                    case 0x73:
                    case 0x74:
                    case 0x78:
                    case 0x80:
                        // Collector/state setup does not authorize an import
                        // acknowledgement before durable lineage/conflict and
                        // content mapping are implemented.
                        fail();break;
                    case 0x1f: {
                        if(object.type!=='folder')fail(0x4b9);
                        const folder=folders(scope).find(folder=>folder.id===object.id);
                        if(!folder)fail(NOT_FOUND);
                        const ordinary=folder.searchFolder
                            ?await searchFolders.select(scope,folder,folders(scope),(item,tag,cache)=>property(mail,box,{type:'message',id:item.id},tag,cache))
                            :scope.list('messages',item=>item.folder===folder.id);
                        const items=[...ordinary,...scope.list('mapiAssociatedMessages',item=>item.folder===folder.id)];
                        const item=lookup(items,box,op.message);
                        body.u32(await property(mail,box,{type:'message',id:item.id,associated:!!item.associated},0x0e170003)??0);
                        break;
                    }
                    case 0x1e:
                    case 0x91:
                        body.u8(await messageDelete.remove(mail,auth,object,op)?1:0);break;
                    case 0x33:
                        body.u8(await messageMoveCopy.moveCopy(mail,auth,object,objects.get(handles[op.destination]),op,folders,
                            (current,target,all)=>searchFolders.select(current,target,all,(item,tag,cache)=>property(mail,box,{type:'message',id:item.id},tag,cache)))?1:0);
                        break;
                    case 0x39:
                    case 0x67:
                        await propertyCopy.copy(mail,auth,object,objects.get(handles[op.destination]),op,objects,handles[op.destination],(target,tag,cache)=>property(mail,box,target,tag,cache));
                        op.propertyProblems=0;body.u16(0);break;
                    case 0x4d:
                    case 0x69:
                        put(op,await fastTransfer.source(mail,auth,object,op,(target,tag,cache)=>property(mail,box,target,tag,cache)));break;
                    case 0x4e:
                        body.bytes(object.type==='icsdownload'
                            ?await synchronization.read(mail,auth,object,op.bufferSize,available-15,()=>folders(scope),(target,tag,cache)=>property(mail,box,target,tag,cache))
                            :await fastTransfer.read(object,op.bufferSize,available-15,mail,auth));
                        if(object.type==='icsdownload'){op.synchronizationStatistics=object.statistics;op.synchronizationComplete=object.complete;}
                        break;
                    case 0x86:
                        if(!['ftdownload','ftupload','icsdownload'].includes(object.type))fail();
                        object.peerVersion=op.version;break;
                    case 0x53:
                        put(op,await transferUpload.configure(mail,auth,object,op,objects,handles[op.input]));break;
                    case 0x54:
                    case 0x9d:
                        body.bytes(await transferUpload.put(mail,auth,object,objects,op.transferData,op.id===0x9d));break;
                    case 0x43: {
                        if (object.type!=='logon') fail();
                        const bytes=new Writer().u64(op.objectId).finish(),replicaId=bytes.readUInt16LE();
                        const local=scope.get('mapiReplicaState','local');
                        const replica=replicaId===1 ? box.id : replicaId===2 ? local?.guid : replicaId===3?require('./mapi-change-tracking').namespace(box):undefined;
                        if (!replica) fail(NOT_FOUND);
                        body.bytes(guid(replica)).bytes(bytes.subarray(2)).u16(0);
                        break;
                    }
                    case 0x44: {
                        if (object.type!=='logon') fail();
                        if (op.longTermId.readUInt16LE(22)) fail(0x80070057);
                        const replica=op.longTermId.subarray(0,16),local=scope.get('mapiReplicaState','local');
                        const replicaId=replica.equals(guid(box.id)) ? 1 : local && replica.equals(guid(local.guid)) ? 2 : replica.equals(guid(require('./mapi-change-tracking').namespace(box)))?3:0;
                        if (!replicaId) fail(NOT_FOUND);
                        body.u16(replicaId).bytes(op.longTermId.subarray(16,22));
                        break;
                    }
                    case 0x7f: {
                        if (object.type !== 'logon') fail();
                        const range = await replicas.allocate(scope,op.idCount);
                        body.bytes(guid(range.guid)).bytes(range.globalCount);
                        break;
                    }
                    case 0x56: {
                        if (!['logon', 'folder', 'message', 'attachment'].includes(object.type) ||
                            ![0,2].includes(op.flags) || (!op.names.length && object.type !== 'logon')) fail(0x80070057);
                        const ids = await named.ids(scope, op.names, op.flags === 2);
                        op.unresolvedNames = ids.filter(id => !id).length;
                        body.u16(ids.length);
                        for (const id of ids) body.u16(id);
                        break;
                    }
                    case 0x55: {
                        if (!['logon', 'folder', 'message', 'attachment'].includes(object.type)) fail();
                        const names = named.names(scope, op.ids);
                        body.u16(names.length);
                        for (const name of names) body.bytes(named.encode(name));
                        break;
                    }
                    case 0x7b:
                        if (object.type !== 'logon') fail();
                        body.u32(scope.list('folders',f=>f.searchFolder&&f.searchCriteria).length ? 0x01000000 : 0);
                        break;
                    case 0x49: {
                        if (object.type !== 'logon') fail();
                        const types = Buffer.from('SMTP\0EX\0','ascii');
                        body.u16(2).u16(types.length).bytes(types);
                        break;
                    }
                    case 0x29:
                        if (object.type !== 'logon') fail();
                        if (op.notificationTypes & ~0x5fe || !(op.notificationTypes & 0x1fe) || ![0,1].includes(op.wholeStore)) fail(0x80070057);
                        if (!op.wholeStore) {
                            const folder=lookup(folders(scope),box,op.folder);
                            if(folder.searchFolder)op.searchFolderId=folder.id;
                            if (op.message) lookup([...scope.list('messages',m=>m.folder===folder.id),
                                ...scope.list('mapiAssociatedMessages',m=>m.folder===folder.id)],box,op.message);
                        }
                        put(op,{type:'subscription',notificationTypes:op.notificationTypes,wholeStore:!!op.wholeStore,folder:op.folder,message:op.message});
                        break;
                    case 0x27:
                        if (object.type !== 'logon') fail();
                        body.u64(fid(box, scope.list('folders', (f) => f.type === 2)[0].id)).string('');
                        break;
                    case 0x02: {
                        if (!['folder', 'logon'].includes(object.type)) fail();
                        const folder = lookup(folders(scope), box, op.folder);
                        put(op, { type: 'folder', id: folder.id });
                        body.u8(0).u8(0);
                        break;
                    }
                    case 0x1c: {
                        if (object.type!=='folder' || ![1,2].includes(op.folderType)) fail();
                        if (![0,1].includes(op.unicode) || ![0,1].includes(op.openExisting) || op.reserved ||
                            !op.displayName.trim() || op.displayName.length>255 || op.comment.length>1024) fail(0x80070057);
                        if (objects.size>=256 || nextHandle+1>=0xffffffff) fail(0x8007000e);
                        let folder,existing=false;
                        await scope.transaction('mapi-create-folder:'+crypto.randomUUID(),current => {
                            const all=folders(current);
                            if (!all.some(f=>f.id===object.id)) fail(NOT_FOUND);
                            folder=all.find(f=>f.parent===object.id && f.name.toLocaleLowerCase('en-US')===op.displayName.toLocaleLowerCase('en-US'));
                            if (folder) {
                                if (!op.openExisting || !!folder.searchFolder!==(op.folderType===2)) fail(0x80040604);
                                existing=true;return [];
                            }
                            if (all.length>=512) fail(0x8007000e);
                            let id;
                            do {id=crypto.randomUUID();} while(all.some(f=>fid(box,f.id)===fid(box,id)));
                            folder={id,parent:object.id==='mapi_ipm' ? '0' : object.id,type:12,name:op.displayName,comment:op.comment,searchFolder:op.folderType===2};
                            return [{collection:'folders',id,value:folder}];
                        });
                        put(op,{type:'folder',id:folder.id});
                        body.u64(fid(box,folder.id)).u8(existing ? 1 : 0);
                        if (existing) body.u8(0).u8(0);
                        break;
                    }
                    case 0x30:
                        if(object.type!=='folder')fail();
                        await searchFolders.set(scope,object.id,op,folders,(all,id)=>lookup(all,box,id));
                        op.searchFolderId=object.id;
                        session.searchRequests ||= new Map();
                        session.cancelSearches ||= new Set();
                        if(!(op.flags&1)) {
                            session.searchRequests.set(object.id,scope.get('folders',object.id).searchCriteria.generation);
                        } else {
                            session.searchRequests.delete(object.id);session.cancelSearches.add(object.id);
                            notifications.cancelSearchComplete(session,object.id);
                        }
                        break;
                    case 0x31: {
                        const folder=object.type==='folder' && scope.get('folders',object.id);
                        if(!folder?.searchFolder)fail();
                        if(![op.unicode,op.includeRestriction,op.includeFolders].every(value=>[0,1].includes(value)))fail(0x80070057);
                        if(!folder.searchCriteria)fail(0x80040605);
                        const criteria=folder.searchCriteria;
                        const bytes=op.includeRestriction ? restrictions.serialize(restrictions.parse(Buffer.from(criteria.restriction,'base64')),!!op.unicode,encodeValue) : Buffer.alloc(0);
                        if(bytes.length>32768)fail(0x80040305);
                        body.u16(bytes.length).bytes(bytes).u8(op.logon).u16(op.includeFolders ? criteria.folders.length : 0);
                        if(op.includeFolders)for(const id of criteria.folders)body.u64(fid(box,id));
                        body.u32(0x08001000 | (criteria.recursive ? 4 : 0));break;
                    }
                    case 0x1d: {
                        if (object.type!=='folder') fail();
                        if (op.flags&~0x15) fail(0x80070057);
                        let partial=false,target;
                        await scope.transaction('mapi-delete-folder:'+crypto.randomUUID(),current => {
                            target=lookup(folders(current),box,op.folder);
                            if (target.parent!==object.id) fail(NOT_FOUND);
                            if (target.virtual || target.type<12 || (target.name==='Junk' && target.parent==='mapi_ipm')) fail(0x80070005);
                            const messages=current.list('messages',m=>m.folder===target.id);
                            const configs=current.list('mapiAssociatedMessages',m=>m.folder===target.id);
                            if(current.list('mapiDeletedMessages',m=>m.folder===target.id).length)fail(NOT_SUPPORTED);
                            const children=current.list('folders',f=>f.parent===target.id);
                            if (((messages.length||configs.length) && !(op.flags&1)) || (children.length && !(op.flags&4))) {partial=true;return [];}
                            if (messages.length || children.length) fail(NOT_SUPPORTED); // Recursive/recoverable content deletion remains explicit work.
                            const changes=[{collection:'folders',id:target.id,value:null}];
                            if (!(op.flags&0x10)) {
                                if (current.list('mapiDeletedFolders').length>=512) fail(0x8007000e);
                                changes.push({collection:'mapiDeletedFolders',id:target.id,value:{...current.get('folders',target.id),deletedAt:new Date().toISOString()}});
                            } else if (current.get('mapiObjectProperties','folder_'+target.id))
                                changes.push({collection:'mapiObjectProperties',id:'folder_'+target.id,value:null});
                            if(op.flags&0x10)for(const config of configs)changes.push({collection:'mapiAssociatedMessages',id:config.id,value:null});
                            return changes;
                        });
                        if (!partial) for (const [handle,candidate] of objects) {
                            if ((candidate.type==='folder' && candidate.id===target.id) || candidate.folder===target.id) {
                                state.release(objects,handle);
                                for(let i=0;i<handles.length;i++)if(handles[i]===handle)handles[i]=0xffffffff;
                            }
                        }
                        body.u8(partial ? 1 : 0);
                        break;
                    }
                    case 0x03: {
                        if (!['folder', 'logon'].includes(object.type)) fail();
                        lookup(folders(scope),box,op.folder);
                        const message = lookup(
                            [...scope.list('messages', (m) => !!m.blob||pim.record(scope,m)),...scope.list('mapiAssociatedMessages'),...(op.flags&4?scope.list('mapiDeletedMessages').map(m=>({...m,softDeleted:true})):[])],
                            box,
                            op.message
                        );
                        if (fid(box, message.folder) !== op.folder || (op.flags&~4)!==0 && ![1,3].includes(op.flags&~4)) fail();
                        put(op, message.associated ? {...associated.open(message,!!(op.flags&3)&&!message.softDeleted),softDeleted:!!message.softDeleted} : {
                            type: 'message',
                            id: message.id,
                            recordSnapshot:message,
                            writable: !!(op.flags&3)&&!message.softDeleted,softDeleted:!!message.softDeleted,
                            revision: message.revision
                        });
                        body.bytes(await messageInfo(objects.get(handles[op.output]),available));
                        break;
                    }
                    case 0x46:
                        if(object.type!=='attachment')fail(0x4b9);
                        if(![1252,0xfff].includes(op.codepage))fail(0x3ef);
                        if(![0,1,2].includes(op.flags))fail(0x80070057);
                        {
                            if(op.flags)await attachment.writable(mail,auth,object,objects);
                            const child=require('./mapi-embedded').open(scope,object,objects,handles[op.input],op.flags);
                            put(op,child);body.u8(0).u64(fid(box,child.id)).bytes(await messageInfo(child,available-9));
                        }
                        break;
                    case 0x10:
                        if(object.type!=='message'||op.reserved)fail(0x80070057);
                        body.bytes(await messageInfo(object,available));break;
                    case 0x0f: {
                        if(object.type!=='message'||op.reserved)fail(0x80070057);
                        const recipients=await messageAddresses.recipients(mail,box,object,readCache(object));
                        body.bytes(messageAddresses.page(recipients,op.rowId,available-6,true));break;
                    }
                    case 0x06: {
                        if (!['logon', 'folder'].includes(object.type) || ![1252,0xfff].includes(op.codepage)) fail();
                        const folder = lookup(folders(scope), box, op.folder);
                        if (!op.associated && folder.searchFolder) fail(0x80040102);
                        put(op, op.associated ? associated.create(folder.id) : {
                            type: 'message',
                            id: crypto.randomUUID(),
                            folder: folder.id,
                            createdAt:new Date().toISOString(),
                            writable: true,
                            values: new Map([[0x001a, 'IPM.Note']]),
                            recipients: new Map(),
                            dirty: true
                        });
                        body.u8(0);
                        break;
                    }
                    case 0x0a: {
                        if(object.embedded) {
                            const problems=require('./mapi-embedded').set(scope,object,op.properties);
                            op.propertyProblems=problems.length;op.propertyProblemTags=problems.map(p=>p.tag.toString(16));body.u16(problems.length);
                            for(const p of problems)body.u16(p.index).u32(p.tag).u32(p.code);
                            break;
                        }
                        if(object.type==='message'&&object.associated) {
                            const problems=associated.set(scope,object,op.properties);
                            op.propertyProblems=problems.length;body.u16(problems.length);
                            for(const p of problems)body.u16(p.index).u32(p.tag).u32(p.code);
                            break;
                        }
                        if (['folder','logon'].includes(object.type)) {
                            const problems = await objectProperties.set(scope, object, op.properties, (current, candidate) =>
                                candidate.type === 'logon' ? candidate.id === box.id : candidate.type === 'folder' && folders(current).some(folder => folder.id === candidate.id));
                            op.propertyProblems = problems.length;
                            body.u16(problems.length);
                            for (const p of problems) body.u16(p.index).u32(p.tag).u32(p.code);
                            break;
                        }
                        if (object.type === 'attachment')
                            await attachment.writable(mail, auth, object, objects);
                        else if (object.type === 'message') await composition.prepare(mail, auth, object,true);
                        else fail();
                        // Property order does not determine the class of a new object.
                        if(object.type==='message') {
                            const itemClass=op.properties.find(p=>(p.tag>>>16)===0x001a);
                            if(itemClass) {
                                const accepted=pim.set(scope,object,itemClass);
                                object.classRejected=accepted===false||accepted===undefined&&(![30,31].includes(itemClass.tag&0xffff)||itemClass.value!=='IPM.Note');
                                op.classPreflightAccepted=!object.classRejected;
                            }
                        }
                        const problems = [];
                        for (const [index, p] of op.properties.entries()) {
                            op.failedPropertyTag=p.tag;
                            const id = p.tag >>> 16,
                                type = p.tag & 0xffff;
                            if (object.type === 'attachment') {
                                if (!attachment.set(object, p)) problems.push({ index, tag: p.tag });
                                else if(id===0x3701)streams.resetFailure(object,p.tag,objects);
                                continue;
                            }
                            const contact=pim.set(scope,object,p);
                            if(contact!==undefined) {
                                if(id===0x001a)object.classRejected=!contact;
                                if(!contact)problems.push({index,tag:p.tag});continue;
                            }
                            if(id===0x001a)object.classRejected=![30,31].includes(type)||p.value!=='IPM.Note';
                            if(object.receivedOnly) {
                                if(!messageProperties.set(scope,object,p))problems.push({index,tag:p.tag});
                                continue;
                            }
                            if(id===0x0e07 && type===3 && !scope.get('messages',object.id) && !(p.value&0x80)) {
                                object.values.set(id,p.value&9);object.dirty=true;continue;
                            }
                            if (
                                ([0x0037,0x003d,0x0e1d,0x1000].includes(id) && [30, 31].includes(type)) ||
                                (id===0x001a && [30,31].includes(type) && p.value==='IPM.Note') ||
                                (id === 0x1013 && type === 258) ||
                                (id === 0x0017 && type === 3 && [0, 1, 2].includes(p.value)) ||
                                (id === 0x0036 && type === 3 && [0,1,2,3].includes(p.value))
                            ) {
                                object.values.set(id, p.value);
                                for (const tag of object.streamValues?.keys() || [])
                                    if (tag >>> 16 === id) object.streamValues.delete(tag);
                                object.dirty = true;
                            } else if(!messageProperties.set(scope,object,p))problems.push({ index, tag: p.tag });
                        }
                        op.propertyProblems = problems.length;
                        op.propertyProblemTags=problems.map(p=>p.tag.toString(16));
                        body.u16(problems.length);
                        for (const p of problems) body.u16(p.index).u32(p.tag).u32(NOT_SUPPORTED);
                        break;
                    }
                    case 0x0b:
                    case 0x7a: {
                        if(object.embedded) {
                            const problems=associated.remove(object,op.tags);body.u16(problems.length);
                            for(const p of problems)body.u16(p.index).u32(p.tag).u32(p.code);
                            break;
                        }
                        if(object.type==='message'&&!object.associated) {
                            await composition.prepare(mail,auth,object,true);
                            const problems=[];
                            for(const [index,tag] of op.tags.entries()) {
                                const contact=pim.remove(scope,object,tag);
                                if(contact===false)problems.push({index,tag,code:NOT_SUPPORTED});
                                else if(contact===undefined)for(const p of messageProperties.remove(object,[tag]))problems.push({...p,index});
                            }
                            op.propertyProblems=problems.length;
                            body.u16(problems.length);for(const p of problems)body.u16(p.index).u32(p.tag).u32(p.code);break;
                        }
                        const valid=(current,candidate)=>candidate.type==='logon' ? candidate.id===box.id : candidate.type==='folder'&&folders(current).some(f=>f.id===candidate.id);
                        const present=async tag=>{
                            const cache={};
                            for(const type of new Set([tag&0xffff,2,3,5,11,20,30,31,64,72,258,0x101f,0x1102])) {
                                if(await property(mail,box,object,((tag>>>16)*65536)+type,cache)!==undefined)return true;
                            }
                            return false;
                        };
                        const problems=object.associated ? associated.remove(object,op.tags) : await objectProperties.remove(scope,object,op.tags,valid,present,op.id===0x7a);
                        op.propertyProblems=problems.length;body.u16(problems.length);
                        for(const p of problems)body.u16(p.index).u32(p.tag).u32(p.code);
                        break;
                    }
                    case 0x0e:
                        if (object.type !== 'message' || object.associated) fail();
                        await composition.updateRecipients(mail, auth, object, op.recipients);
                        break;
                    case 0x0d:
                        if(object.type!=='message'||object.associated)fail();
                        await composition.prepare(mail,auth,object);object.recipients=new Map();object.dirty=true;break;
                    case 0x0c: {
                        const mode=op.flags&7;
                        if (object.type !== 'message' || (mode&3)===3) fail();
                        await transferUpload.apply(mail,auth,object);
                        if(mail.configuration?.mapiDiagnostics===true&&require('./mapi-calendar').active(scope,object))op.calendarSaveState={
                            rejected:object.calendarRejected?.size||0,attachments:object.attachments?.size||0,recipients:object.recipients?.size||0,
                            ownerOnly:[...object.recipients?.values()||[]].every(row=>row.email===box.email&&row.type===1)};
                        if(object.embedded)await require('./mapi-embedded').save(mail,auth,object,objects,!!(mode&4));
                        else if(object.associated)await associated.save(scope,object,(current,id)=>folders(current).some(f=>f.id===id),!!(mode&4));
                        else await composition.save(mail, auth, object,!!(mode&4));
                        if(!object.associated&&!object.embedded)object.recordSnapshot=scope.get('messages',object.id);
                        if (!(mode&4) && (mode&3)===1) object.writable = false;
                        body.u8(op.input).u64(fid(box, object.id));
                        break;
                    }
                    case 0x32:
                        if (object.type !== 'message' || object.associated || object.embedded || op.flags) fail();
                        await transferUpload.apply(mail,auth,object);
                        await composition.submit(mail, auth, object);
                        break;
                    case 0x04:
                    case 0x05: {
                        if (object.type !== 'folder' || (op.id===4 ? !!(op.flags&~0x5c) : !!(op.flags&~0x7a))) fail();
                        const table = {
                            type: 'table',
                            folder: object.id,
                            hierarchy: op.id === 4,
                            depth:op.id===4 && !!(op.flags&4),
                            associated:op.id===5 && !!(op.flags&2),
                            softDeletes:op.id===5&&!!(op.flags&0x20),
                            noNotifications:!!(op.flags&16),
                            position: 0,
                            columns: []
                        };
                        const count=(await tableRows(scope, table, objects, mail, box)).length;
                        op.resultRowCount=count;
                        if(scope.get('folders',table.folder)?.searchFolder)op.searchFolderId=table.folder;
                        body.u32(count);
                        put(op, table);
                        break;
                    }
                    case 0x3e: {
                        if(object.type!=='folder')fail();
                        const folder=folders(scope).find(f=>f.id===object.id);
                        if(!folder)fail(NOT_FOUND);
                        if(op.flags&~2 || ((op.flags&2)&&folder.type!==8&&folder.containerClass!=='IPF.Appointment'))fail(0x80070057);
                        put(op,{type:'table',permissions:true,folder:object.id,flags:op.flags,position:0,columns:[]});break;
                    }
                    case 0x3f:
                        if(object.type!=='folder'||op.flags&~0x40)fail(0x80070057);
                        if(!folders(scope).some(f=>f.id===object.id))fail(NOT_FOUND);
                        put(op,{type:'table',rules:true,folder:object.id,position:0,columns:[]});break;
                    case 0x07:
                        if(mail.configuration?.mapiDiagnostics===true&&contacts.active(scope,object)) {
                            const current=scope.get(object.softDeleted?'mapiDeletedMessages':'messages',object.id),canonical={type:'message',id:object.id,softDeleted:object.softDeleted},cache=readCache(object);
                            const result={record:crypto.createHash('sha256').update(object.id).digest('hex').slice(0,12),
                                revision:current?.revision,openedRevision:object.revision,dirty:!!object.dirty};
                            for(const [tag,label]of [[0x3a16001f,'company'],[0x1000001f,'notes'],[0x10090102,'rtf']])if(op.tags.includes(tag)) {
                                const actual=await property(mail,box,object,tag,cache),expected=await property(mail,box,canonical,tag,{});
                                result[label+'Present']=actual!==undefined&&actual!=='';
                                result[label+'Current']=Buffer.isBuffer(actual)&&Buffer.isBuffer(expected)?actual.equals(expected):actual===expected;
                            }
                            op.contactReadState=result;
                        }
                        body.bytes(await row(mail, box, object, op.tags, op.limit,readCache(object),undefined,!!op.unicode));
                        break;
                    case 0x12:
                        if (object.type !== 'table' || op.flags & ~1) fail();
                        {
                            const before=tables.instanceTag(object.columns,object.orders),after=tables.instanceTag(op.tags,object.orders);
                            if(after!==undefined&&(object.hierarchy||object.permissions||object.rules))fail();
                            if(before!==after)object.position=0;
                            if(before!==after){object.categoryState=new Map();object.bookmarks=new Map();}
                        }
                        object.columns = op.tags;
                        body.u8(0);
                        break;
                    case 0x13:
                        if (object.type !== 'table' || object.hierarchy || object.attachmentTable || object.permissions || object.rules) fail();
                        tables.validate(op);
                        tables.instanceTag(object.columns,op.orders);
                        object.orders = op.orders;
                        object.categories=op.categories;object.expanded=op.expanded;
                        object.categoryState=new Map();object.bookmarks=new Map();
                        object.position = 0;
                        body.u8(0);
                        break;
                    case 0x14:
                        if(object.type!=='table' || op.flags&~1)fail();
                        object.restriction=op.restriction;object.position=0;object.bookmarks=new Map();object.categoryState=new Map();body.u8(0);break;
                    case 0x59:
                    case 0x5a: {
                        if(object.type!=='table'||!object.categories)fail();
                        const before=await tableModel(scope,object,objects,mail,box),group=before.headers.get(op.categoryId.toString()),expanding=op.id===0x59;
                        if(!group)fail(NOT_FOUND);
                        if(group.expanded===expanding)fail(expanding ? 0x4f8 : 0x4f7);
                        const mark=categories.token(box,before.rows[object.position],object.position);
                        object.categoryState ||= new Map();object.categoryState.set(op.categoryId.toString(),expanding);
                        const after=await tableModel(scope,object,objects,mail,box);
                        object.position=categories.locate(box,after,mark).position;
                        const view=expanding ? after : before,start=view.rows.findIndex(item=>item.type==='category'&&item.categoryId===op.categoryId),descendants=[];
                        for(let i=start+1;start>=0&&i<view.rows.length;i++) {
                            const item=view.rows[i],depth=item.type==='category' ? item.level : item.depthLevel||0;
                            if(depth<=group.level)break;descendants.push(item);
                        }
                        body.u32(descendants.length);
                        if(expanding) {
                            if(op.count&&!object.columns.length)fail();
                            const rows=[];let size=0;
                            for(const item of descendants.slice(0,Math.min(op.count,100))) {
                                const encoded=await row(mail,box,item,object.columns,4096);
                                if(rows.length&&size+encoded.length>Math.min(48000,available-12))break;
                                rows.push(encoded);size+=encoded.length;
                            }
                            body.u16(rows.length).bytes(Buffer.concat(rows));
                        }
                        break;
                    }
                    case 0x6b: {
                        if(object.type!=='table'||!object.categories)fail();
                        const view=await tableModel(scope,object,objects,mail,box),bytes=categories.exportState(box,view,op.rowId,op.instanceNumber);
                        body.u16(bytes.length).bytes(bytes);break;
                    }
                    case 0x6c: {
                        if(object.type!=='table'||!object.categories)fail();
                        const before=await tableModel(scope,object,objects,mail,box),restored=categories.importState(op.collapseState,before.signature);
                        object.categoryState=restored.overrides;
                        const view=await tableModel(scope,object,objects,mail,box);object.position=categories.locate(box,view,restored.mark).position;
                        const bookmark=bookmarks.create(box,object,view);body.u16(bookmark.length).bytes(bookmark);break;
                    }
                    case 0x1b: {
                        if(object.type!=='table')fail();
                        const bookmark=bookmarks.create(box,object,await tableModel(scope,object,objects,mail,box));body.u16(bookmark.length).bytes(bookmark);break;
                    }
                    case 0x89:
                        if(object.type!=='table')fail();bookmarks.remove(object,op.bookmark);break;
                    case 0x81:
                        if(object.type!=='table')fail();
                        Object.assign(object,{columns:[],orders:[],restriction:null,categories:0,expanded:0,categoryState:new Map(),bookmarks:new Map(),position:0});break;
                    case 0x4f: {
                        if(object.type!=='table' || !object.columns.length)fail();
                        if(op.flags&~1)fail(0x80070057);
                        if(op.origin>3 || (op.origin!==3&&op.bookmark.length))fail(0x80040405);
                        const view=await tableModel(scope,object,objects,mail,box),items=view.rows;
                        const custom=op.origin===3 ? bookmarks.resolve(box,object,view,op.bookmark) : null;
                        let position=custom ? custom.position : op.origin===0 ? 0 : op.origin===2 ? items.length : object.position;
                        if(op.flags&1)position--;
                        const matching=new Set(await restrictions.select(op.restriction,items,(item,tag,cache)=>property(mail,box,item,tag,cache)));
                        let found;
                        for(;position>=0 && position<items.length;position+=op.flags&1 ? -1 : 1) {
                            if(matching.has(items[position])) {found=items[position];break;}
                        }
                        if(!found)fail(NOT_FOUND);
                        object.position=position;
                        body.u8(custom?.missing ? 1 : 0).u8(1).bytes(await row(mail,box,found,object.columns,4096));break;
                    }
                    case 0x15: {
                        // EnablePackedBuffers permits packing; a single ordinary buffer is valid too.
                        if (op.flags & ~3 || ![0, 1].includes(op.forward)) fail();
                        const items = await tableRows(scope, object, objects, mail, box),
                            position = object.position;
                        const selected = op.forward
                            ? items.slice(position, position + Math.min(op.count, 100))
                            : items
                                  .slice(Math.max(0, position - Math.min(op.count, 100)), position)
                                  .reverse();
                        const rows = [];
                        op.resultRowCount=selected.length;
                        let used = 0;
                        for (const item of selected) {
                            const encoded = await row(mail, box, item, object.columns, 4096,{},object.attachmentTable&&rows.length<3?diagnostic:undefined);
                            if (rows.length && used + encoded.length > Math.min(48000, available-9)) break;
                            rows.push(encoded);
                            used += encoded.length;
                        }
                        const readPosition=Math.max(0,position+(op.forward ? rows.length : -rows.length));
                        if (!(op.flags & 1)) object.position=readPosition;
                        body.u8(op.forward ? readPosition>=items.length ? 2 : 1 : readPosition===0 ? 0 : 1)
                            .u16(rows.length)
                            .bytes(Buffer.concat(rows));
                        op.resultRowCount=rows.length;
                        if(!object.hierarchy&&!object.associated&&scope.get('folders',object.folder)?.searchFolder) {
                            op.searchFolderId=object.folder;
                        }
                        break;
                    }
                    case 0x17:
                        body.u32(object.position).u32((await tableRows(scope, object, objects, mail, box)).length);
                        break;
                    case 0x16:
                    case 0x38:
                        if (object.type !== 'table') fail();
                        body.u8(0);
                        break;
                    case 0x21: {
                        if (object.type !== 'message' || op.flags & ~0x40) fail();
                        await attachment.load(mail, auth, object);
                        put(op, {
                            type: 'table',
                            attachmentTable: true,
                            parent: handles[op.input],
                            position: 0,
                            columns: []
                        });
                        break;
                    }
                    case 0x22: {
                        if (object.type !== 'message' || ![0, 1, 3].includes(op.flags)) fail();
                        const files = await attachment.load(mail, auth, object),
                            file = files.get(op.attachment);
                        if (!file) fail(NOT_FOUND);
                        if (op.flags === 1) await composition.prepare(mail, auth, object);
                        const writable =
                            !!op.flags &&
                            object.writable &&
                            !object.submitted &&
                            (!scope.get('messages', object.id) || scope.get('messages', object.id)?.draft || pim.record(scope,scope.get('messages',object.id)));
                        put(op, {
                            ...file,
                            values: new Map(file.values),
                            streamValues: new Map(file.streamValues),
                            type: 'attachment',
                            parent: handles[op.input],
                            writable,
                            dirty: false
                        });
                        break;
                    }
                    case 0x23: {
                        if (object.type !== 'message' || object.associated || object.embedded) fail();
                        await composition.prepare(mail, auth, object);
                        const files = await attachment.load(mail, auth, object);
                        if (
                            files.size +
                                [...objects.values()].filter(
                                    (o) => o.parent === handles[op.input] && o.created
                                ).length >=
                            100
                        )
                            fail(0x4db);
                        const number = object.nextAttachment++;
                        if (number >= 0xffffffff) fail(0x4db);
                        put(op, {
                            type: 'attachment',
                            parent: handles[op.input],
                            number,
                            identity: crypto.randomUUID(),
                            messageId: object.id,
                            createdAt: new Date().toISOString(),
                            values: new Map([
                                [0x3705, 1],
                                [0x370b, 0xffffffff]
                            ]),
                            writable: true,
                            calendarException:!!messageRecord.get(scope,object)?.calendar?.rrule,
                            created: true,
                            dirty: true
                        });
                        body.u32(number);
                        break;
                    }
                    case 0x24: {
                        if (object.type !== 'message') fail();
                        await composition.prepare(mail, auth, object);
                        const files = await attachment.load(mail, auth, object);
                        const pending=[...objects.values()].some(child=>child.type==='attachment'&&child.parent===handles[op.input]&&child.number===op.attachment&&child.created);
                        if (!files.delete(op.attachment)&&!pending) fail(NOT_FOUND);
                        for (const [handle, child] of objects)
                            if (
                                child.type === 'attachment' &&
                                child.parent === handles[op.input] &&
                                child.number === op.attachment
                            )
                                state.release(objects, handle);
                        object.failedAttachments=new Set(object.failedAttachments);object.failedAttachments.delete(op.attachment);
                        object.dirty = true;
                        break;
                    }
                    case 0x25: {
                        const mode=op.flags&7;
                        if ((mode&3)===3) fail();
                        if(object.failedStreamTags?.size)fail(0x80040109);
                        const parent = await attachment.writable(mail, auth, object, objects);
                        await transferUpload.apply(mail,auth,object);
                        parent.attachments.set(object.number, {
                            number: object.number,
                            identity: object.identity,
                            messageId: parent.id,
                            createdAt: object.createdAt,
                            source: object.source,
                            size: object.size,
                            values: new Map(object.values),
                            streamValues: new Map(object.streamValues),
                            embeddedRecord:object.embeddedRecord,calendarException:object.calendarException
                        });
                        parent.dirty = true;
                        object.dirty = false;
                        object.created = false;
                        if (!(mode&4) && (mode&3)===1) object.writable = false;
                        break;
                    }
                    case 0x18: {
                        const items = await tableRows(scope, object, objects, mail, box),
                            before = object.position;
                        if (op.origin > 2) fail();
                        const start = op.origin === 0 ? 0 : op.origin === 2 ? items.length : before;
                        object.position = Math.max(0, Math.min(items.length, start + op.count));
                        body.u8(object.position - start !== op.count ? 1 : 0).u32(object.position - start);
                        break;
                    }
                    case 0x19: {
                        if(object.type!=='table'||op.wantCount>1)fail(0x80070057);
                        const view=await tableModel(scope,object,objects,mail,box),target=bookmarks.resolve(box,object,view,op.bookmark);
                        object.position=Math.max(0,Math.min(view.rows.length,target.position+op.count));
                        const moved=object.position-target.position;body.u8(target.missing ? 1 : 0).u8(moved!==op.count ? 1 : 0).u32(op.wantCount ? moved : 0);break;
                    }
                    case 0x1a: {
                        if(object.type!=='table'||!op.denominator)fail(0x80070057);
                        const items=await tableRows(scope,object,objects,mail,box);
                        object.position=Math.min(items.length,Math.floor(items.length*op.numerator/op.denominator));break;
                    }
                    case 0x2b: {
                        if(object.type==='folder' && op.tag>>>16===0x0e6a)fail(NOT_SUPPORTED); // MS-OXCPERM requires the table fallback.
                        if (
                            (!['message', 'attachment'].includes(object.type) && !(op.flags===0 && ['folder','logon'].includes(object.type))) ||
                            ![0, 1, 2].includes(op.flags) ||
                            ![30, 31, 258].includes(op.tag & 0xffff)
                        )
                            fail();
                        if (op.flags) await streams.writable(mail, auth, object, objects, op.tag);
                        let data =
                            op.flags === 2
                                ? Buffer.alloc(0)
                                : await streams.data(mail, auth, object, op.tag, property);
                        if (op.flags === 2) {streams.set(object, op.tag, data);streams.resetFailure(object,op.tag,objects);}
                        const spool=require('./mapi-spool');
                        if(object.type==='attachment'&&op.tag===0x37010102&&!spool.is(data)&&data.length>spool.THRESHOLD) {
                            data=await spool.write(mail,auth,data,data.length);
                            if(op.flags)streams.set(object,op.tag,data);
                        }
                        put(op, {
                            type: 'stream',
                            parent: handles[op.input],
                            tag: op.tag,
                            position: 0,
                            writable: !!op.flags,
                            ...(!op.flags && (['folder','logon'].includes(object.type)||spool.is(data)) ? {snapshot:data} : {})
                        });
                        body.u32(spool.length(data));
                        break;
                    }
                    case 0x2c:
                    case 0x2d:
                    case 0x2e:
                    case 0x2f:
                    case 0x5d:
                    case 0x5e:
                        await streams.execute(mail, auth, op, object, objects, property, body);
                        break;
                    case 0x11: {
                        if (object.type !== 'message' || object.associated || op.flags & ~5) fail();
                        const read=!(op.flags&4);let previous,changed=false;
                        const revision=await scope.transaction('mapi-read:'+crypto.randomUUID(),current=>{
                            const item=current.get('messages',object.id);
                            if(!item?.blob||item.queued)fail(NOT_FOUND);
                            previous=item.revision;
                            if(!!item.read===read)return [];
                            changed=true;return [{collection:'messages',id:item.id,value:{...item,read}}];
                        });
                        // Read state alone does not invalidate another handle
                        // for this same unchanged message in this session.
                        // Compare inside the transaction so a concurrent content
                        // edit cannot be hidden by this revision update.
                        const current=scope.get('messages',object.id);
                        for(const candidate of objects.values())if(candidate.type==='message'&&!candidate.associated&&!candidate.softDeleted&&candidate.id===object.id&&candidate.revision===previous){
                            candidate.revision=changed?revision:previous;candidate.recordSnapshot=current;
                        }
                        body.u8(0);
                        break;
                    }
                    default:
                        fail();
                }
            }
            if (state.size(objects) > state.LIMIT) fail(0x8007000e);
            const bytes=response.u32(0).bytes(body.finish()).finish();
            if(bytes.length>available) {
                objects=before;handles.splice(0,handles.length,...beforeHandles);nextHandle=beforeNext;
                if(frame+bytes.length>65535)fail(0x80040305);
                retry(op,bytes.length+(opIndex+1<ops.length ? 3 : 0));break;
            }
            trace(0);
            out.push(bytes);used+=bytes.length;
        } catch (error) {
            if (mail.store.failed) throw error;
            objects = before;
            handles.splice(0, handles.length, ...beforeHandles);
            nextHandle = beforeNext;
            if(op.id===1){op.releaseIgnored=true;trace(0);continue;}
            // A failed item-class batch rolls back staged properties, but must
            // not restore the default class and permit a later partial save.
            if(op.id===0x0a) {
                const itemClass=op.properties.find(p=>(p.tag>>>16)===0x001a),target=objects.get(handles[op.input]);
                if(itemClass&&target?.type==='message'&&!target.associated)target.classRejected=true;
            }
            if(op.id===0x0c) {
                require('./mapi-embedded').failed(objects,objects.get(handles[op.input]));
            }
            if([0x54,0x9d].includes(op.id)&&op.transferData.length)transferUpload.failed(objects.get(handles[op.input]),objects);
            if(op.id===0x2d&&op.data.length)streams.failed(objects.get(handles[op.input]),objects);
            if(Number.isInteger(error.mapiPropertyTag))op.transferPropertyTag=error.mapiPropertyTag;
            trace(error.mapiCode || 0x80004005);
            const failed=new Writer().u8(responseId).u8(op.response ?? op.output ?? op.input).u32(error.mapiCode || 0x80004005);
            if([0x33,0x39,0x67].includes(op.id)&&error.mapiCode===0x503)failed.u32(op.destination);
            if(op.id===0x33)failed.u8(0);
            if ([0x2c, 0x2d].includes(op.id)) failed.u16(0);
            if (op.id===0x1d) failed.u8(0);
            if([0x1e,0x91].includes(op.id))failed.u8(0);
            if(op.id===0x4e)failed.u16(0).u16(0).u16(0).u8(0).u16(0);
            if([0x54,0x9d].includes(op.id)) {failed.u16(0);if(op.id===0x9d)failed.u32(0).u32(0);else failed.u16(0).u16(0);failed.u8(0).u16(0);}
            const bytes=failed.finish();
            if(bytes.length>available){retry(op,bytes.length+(opIndex+1<ops.length ? 3 : 0));break;}
            out.push(bytes);used+=bytes.length;
        }
    }
    // RequestBuffers occupies the rest of a BufferTooSmall response; nothing may follow it.
    const events = continued ? {bytes:[],remaining:notifications.prune(session,objects)}
        : notifications.prepare(session,objects,Math.min(maxOut,65543)-10-handles.length*4-out.reduce((size,b)=>size+b.length,0));
    if(events.bytes.length&&diagnostic)diagnostic('notification-delivery',{count:events.bytes.length,remaining:events.remaining.length,
        flags:events.bytes.filter(bytes=>bytes[0]===0x2a).map(bytes=>bytes.readUInt16LE(6)),
        targets:mail.configuration?.mapiDiagnostics===true?events.bytes.filter(bytes=>bytes[0]===0x2a).map(bytes=>{
            const flags=bytes.readUInt16LE(6);
            return {handle:bytes.readUInt32LE(1),logon:bytes[5],type:flags&0xfff,
                message:(flags&0x8000)&&!(flags&0x100)&&bytes.length>=24
                    ?crypto.createHash('sha256').update(bytes.readBigUInt64LE(16).toString()).digest('hex').slice(0,12):null};
        }):undefined});
    const data = Buffer.concat([...out,...events.bytes]),
        result = new Writer().u16(data.length + 2).bytes(data);
    for (const handle of handles) result.u32(handle);
    const encoded = pack(result.finish());
    if (encoded.length > maxOut)
        throw Object.assign(new Error('MAPI output buffer too small'), { mapiCode: 0x8007007a });
    session.objects = objects;
    session.notifications = events.remaining;
    session.nextHandle = nextHandle;
    return encoded;
}
module.exports = { execute, decode, dn, fid, property, encodeValue,contactNotification };
