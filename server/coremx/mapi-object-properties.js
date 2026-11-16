'use strict';
// Typed client metadata and validated writable folder fields share a durable transaction.
const crypto = require('node:crypto');
const named = require('./mapi-names');
const identifiers = require('./mapi-identifiers');
const {validServerId}=require('./mapi-binary');
const MAX_OBJECT_BYTES = 128 * 1024, MAX_MAILBOX_BYTES = 1024 * 1024;
const CLIENT_PROPERTIES = new Set([0x7c04,0x35ff,0x36d0,0x36d1,0x36d2,0x36d3,0x36d4,0x36d5,0x36d7,0x36d8,0x36d9,0x36da,0x36e4]);
const FOLDER_LINKS=new Set([0x35ff,0x36d0,0x36d1,0x36d2,0x36d3,0x36d4,0x36d5,0x36d7]);
const fail = code => { throw Object.assign(new Error('MAPI object properties unavailable'), { mapiCode: code }); };
const recordId = object => object.type + '_' + object.id;
const size = value => Buffer.byteLength(JSON.stringify(value));
const DELETED=Symbol('deleted MAPI property');

function encode(property) {
    const type = property.tag & 0xffff, value = property.value;
    if ([0x1002,0x1003,0x1014,0x101e,0x101f,0x1040,0x1048,0x1102].includes(type) && Array.isArray(value) && value.length<=256) {
        const entries=value.map(item=>encode({tag:type&0xfff,value:item}));
        return entries.every(Boolean) ? {type,encoding:'multi',value:entries} : null;
    }
    if (([258,72].includes(type) || (type===251&&validServerId(value))) && Buffer.isBuffer(value)) return { type, encoding:'base64', value:value.toString('base64') };
    if ([20,64].includes(type) && typeof value === 'bigint') return { type, encoding:'integer64', value:value.toString() };
    if(type===5 && typeof value==='number' && Number.isFinite(value)) {
        const bytes=Buffer.alloc(8);bytes.writeDoubleLE(value);
        return {type,encoding:'floating64',value:bytes.toString('base64')};
    }
    if (([2,3].includes(type) && Number.isInteger(value)) || (type === 11 && typeof value === 'boolean') ||
        ([30,31].includes(type) && typeof value === 'string')) return { type, value };
    return null;
}

function read(scope, object, tag) {
    if (!['folder','logon'].includes(object.type) || ((tag >>> 16) < 0x7000 && !CLIENT_PROPERTIES.has(tag>>>16))) return undefined;
    const value = scope.get('mapiObjectProperties', recordId(object))?.properties?.[tag >>> 16];
    if(value?.encoding==='deleted')return DELETED;
    if (!value || value.type !== (tag & 0xffff)) return undefined;
    return decode(value);
}
function decode(value) {
    if(value.encoding==='floating64') {
        const bytes=Buffer.from(value.value,'base64');
        if(value.type!==5||bytes.length!==8||!Number.isFinite(bytes.readDoubleLE()))fail(0x80070057);
        return bytes.readDoubleLE();
    }
    if (value.encoding==='base64') return Buffer.from(value.value,'base64');
    if (value.encoding==='integer64') return BigInt(value.value);
    if (value.encoding==='multi') return value.value.map(decode);
    return value.value;
}

async function set(scope, object, properties, valid) {
    if (!['folder','logon'].includes(object.type)) fail(0x80040102);
    let problems = [];
    await scope.transaction('mapi-object-properties:' + crypto.randomUUID(), current => {
        if (!valid(current, object)) fail(0x8004010f);
        const id = recordId(object), before = current.get('mapiObjectProperties', id);
        const updated = { ...(before?.properties || {}) };
        const localProblems = [];
        const folderBefore=object.type==='folder' && current.get('folders',object.id);
        let folder=folderBefore,folderChanged=false;
        for (const [index,p] of properties.entries()) {
            const propId = p.tag >>> 16;
            if (CLIENT_PROPERTIES.has(propId)) {
                const expected=[0x36d8,0x36e4].includes(propId) ? 0x1102 : 258;
                if ((p.tag&0xffff)!==expected) {localProblems.push({index,tag:p.tag,code:0x80070057});continue;}
                const box=current.get('mailboxes',current.mailbox),folders=current.list('folders');
                const ownedEntry=bytes=>Buffer.isBuffer(bytes) && folders.some(folder=>bytes.equals(identifiers.folderEntryId(box,folder.id)));
                if ((FOLDER_LINKS.has(propId) && !ownedEntry(p.value)) ||
                    (propId===0x36d8 && p.value.slice(0,5).some(bytes=>bytes.length && !ownedEntry(bytes)))) {
                    localProblems.push({index,tag:p.tag,code:0x8004010f});continue;
                }
            }
            const field={0x3001:'name',0x3004:'comment',0x3613:'containerClass',0x10f4:'hidden'}[propId];
            if (field && object.type==='folder') {
                if (!folder || folder.type<12 || (folder.name==='Junk' && folder.parent==='0')) {
                    const actual=folder && {name:folder.name,comment:folder.comment||'',hidden:!!folder.hidden,
                        containerClass:folder.containerClass||({7:'IPF.Task',8:'IPF.Appointment',9:'IPF.Contact',10:'IPF.StickyNote'}[folder.type]||'IPF.Note')}[field];
                    if(folder && p.value===actual && (field==='hidden' ? (p.tag&0xffff)===11 : [30,31].includes(p.tag&0xffff)))continue;
                    localProblems.push({index,tag:p.tag,code:0x80070005});continue;
                }
                if (field==='hidden' ? (p.tag&0xffff)!==11 || typeof p.value!=='boolean' :
                    ![30,31].includes(p.tag&0xffff) || typeof p.value!=='string' || p.value.includes('\0') ||
                    p.value.length>(field==='comment' ? 1024 : 255) || (field!=='comment' && !p.value.trim())) {
                    localProblems.push({index,tag:p.tag,code:0x80070057});continue;
                }
                if (field==='name' && current.list('folders',f=>f.id!==folder.id && f.parent===folder.parent &&
                    f.name.toLocaleLowerCase('en-US')===p.value.toLocaleLowerCase('en-US')).length) {
                    localProblems.push({index,tag:p.tag,code:0x80040604});continue;
                }
                if (folder[field]!==p.value) {folder={...folder,[field]:p.value};folderChanged=true;}
                continue;
            }
            const value = encode(p);
            if ((!CLIENT_PROPERTIES.has(propId) && propId < 0x8000) || propId === 0xffff ||
                (propId >= 0x8000 && !named.names(current,[propId])[0]) || !value) {
                localProblems.push({ index, tag:p.tag, code:0x80040102 });
                continue;
            }
            const trial = { ...updated, [propId]:value };
            if (Object.keys(trial).length > 256 || size(trial) > MAX_OBJECT_BYTES) {
                localProblems.push({ index,tag:p.tag,code:0x8007000e });
                continue;
            }
            updated[propId] = value;
        }
        problems = localProblems;
        const changes=folderChanged ? [{collection:'folders',id:folder.id,value:folder}] : [];
        if (JSON.stringify(updated) === JSON.stringify(before?.properties || {})) return changes;
        const prior = current.list('mapiObjectProperties', record => record.id !== id);
        const others = prior.filter(record => valid(current, { type:record.objectType, id:record.objectId }));
        const orphaned = prior.filter(record => !others.includes(record));
        if (others.length >= 512 || others.reduce((total,record) => total+size(record.properties),size(updated)) > MAX_MAILBOX_BYTES)
            fail(0x8007000e);
        return [
            ...changes,
            ...orphaned.map(record => ({ collection:'mapiObjectProperties', id:record.id, value:null })),
            { collection:'mapiObjectProperties', id, value:{ objectType:object.type, objectId:object.id, properties:updated } }
        ];
    });
    return problems;
}

async function remove(scope,object,tags,valid,present,noReplicate=false) {
    if(!['folder','logon'].includes(object.type))fail(0x80040102);
    let problems=[];
    await scope.transaction('mapi-delete-properties:'+crypto.randomUUID(),async current=>{
        if(!valid(current,object))fail(0x8004010f);
        const id=recordId(object),before=current.get('mapiObjectProperties',id),updated={...(before?.properties||{})};
        problems=[];
        for(const [index,tag] of tags.entries()) {
            const propertyId=tag>>>16;
            if(CLIENT_PROPERTIES.has(propertyId)) {
                // Explicitly hide a provider-derived default until it is set again.
                updated[propertyId]={type:[0x36d8,0x36e4].includes(propertyId)?0x1102:258,encoding:'deleted'};
            } else if(Object.hasOwn(updated,propertyId))delete updated[propertyId];
            else if(await present(tag))problems.push({index,tag,code:0x80040102});
        }
        if(JSON.stringify(updated)===JSON.stringify(before?.properties||{}))return [];
        if(Object.keys(updated).length>256 || size(updated)>MAX_OBJECT_BYTES)fail(0x8007000e);
        const others=current.list('mapiObjectProperties',record=>record.id!==id);
        if(others.length>=512 || others.reduce((total,record)=>total+size(record.properties),size(updated))>MAX_MAILBOX_BYTES)fail(0x8007000e);
        return [{collection:'mapiObjectProperties',id,value:{objectType:object.type,objectId:object.id,properties:updated},
            ...(noReplicate&&object.type==='folder' ? {mapiNoReplicate:true} : {})}];
    });
    return problems;
}
module.exports = { read,set,remove,DELETED,encode,decode };
