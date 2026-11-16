'use strict';
// Journal positions reserve 1,000 slots, matching the transaction change bound.
// Distinct objects in one atomic transaction therefore get distinct versions.
const crypto=require('node:crypto'),{Writer,guid}=require('./mapi-binary');
const KINDS=new Set(['messages','folders','mapiAssociatedMessages','mapiObjectProperties']),MAX=0xffffffffffff;
const PROVIDER=new Set([0x65e0,0x65e1,0x65e2,0x65e3,0x67a4]);
const eligible=value=>value&&KINDS.has(value.kind)&&(value.kind!=='mapiObjectProperties'||value.objectType==='folder');
const tracked=(value,collection)=>eligible(value)&&typeof value.mailbox==='string'&&collection==='mailbox_'+value.mailbox;
const validCounter=value=>Number.isSafeInteger(value)&&value>0&&value<=MAX;
const createdAt=item=>item?.mapiCreatedAt||item?.mapiModifiedAt||item?.recordedAt;
function check(record) {
    if(record.changes.some(c=>tracked(c.value,c.collection))&&record.sequence*1000+record.changes.length-1>MAX)
        throw Object.assign(new Error('Mailbox change counter exhausted'),{mapiCode:0x8007000e});
}
function content(value) {
    const copy={...value};
    for(const key of ['id','kind','recordId','mailbox','revision','recordedAt','read','mapiChangeId','mapiReadChangeId','mapiModifiedAt','mapiCreatedAt','mapiNoReplicateState'])delete copy[key];
    return JSON.stringify(copy);
}
function project(value,before,record,index,collection) {
    if(!tracked(value,collection))return value;
    if(value.kind==='mapiObjectProperties'&&record.changes[index]?.mapiNoReplicate)return {...value,
        mapiChangeId:before?.mapiChangeId,mapiModifiedAt:before?.mapiModifiedAt,
        mapiCreatedAt:createdAt(before)||record.at,mapiReadChangeId:before?.mapiReadChangeId,mapiNoReplicateState:true};
    const version=record.sequence*1000+index,same=before&&content(value)===content(before);
    return {...value,...value.kind==='mapiObjectProperties'?{mapiNoReplicateState:false}:{},
        // Preserve the first known boundary for legacy checkpoint records.
        // New MAPI objects supply their actual CreateMessage processing time.
        mapiCreatedAt:createdAt(before)||value.mapiCreatedAt||record.at,
        mapiChangeId:same&&validCounter(before.mapiChangeId)?before.mapiChangeId:version,
        mapiReadChangeId:!before||before.read!==value.read?version:before.mapiReadChangeId||version,
        mapiModifiedAt:same?before.mapiModifiedAt||before.recordedAt:record.at};
}
function namespace(box) {
    const bytes=crypto.createHash('sha256').update('CoreMX change replica v1\0'+box.id+'\0'+(box.mapiGeneration||'1')).digest().subarray(0,16);
    bytes[6]=(bytes[6]&15)|80;bytes[8]=(bytes[8]&63)|128;
    return bytes.toString('hex');
}
function virtualNamespace(box) {
    const bytes=crypto.createHash('sha256').update('CoreMX virtual folder changes v1\0'+box.id+'\0'+(box.mapiGeneration||'1')).digest().subarray(0,16);
    bytes[6]=(bytes[6]&15)|80;bytes[8]=(bytes[8]&63)|128;return bytes.toString('hex');
}
function counter(value) {
    if(!validCounter(value))return undefined;
    const bytes=Buffer.alloc(6);bytes.writeUIntBE(value,0,6);return bytes;
}
function property(box,item,tag) {
    const id=tag>>>16,type=tag&0xffff;if(!PROVIDER.has(id))return undefined;
    if([0x65e0,0x65e1].includes(id)) {
        const ids=require('./mapi-identifiers'),parent=item.kind==='folders'?(item.parent==='0'?'mapi_ipm':item.parent):item.folder;
        if(type!==258||(id===0x65e1&&!parent))return undefined;
        return Buffer.concat([guid(box.id),ids.counter(box,id===0x65e0?item.id:parent)]);
    }
    // The fixed synthetic hierarchy never enters the journal. Its immutable
    // versions use a separate namespace, so journal counters cannot collide.
    const virtual=item.virtual&&!validCounter(item.mapiChangeId)&&require('./mapi-identifiers').virtualFolders.has(item.id);
    const bytes=counter(virtual?[...require('./mapi-identifiers').virtualFolders].indexOf(item.id)+1:item.mapiChangeId);if(!bytes)return undefined;
    if(id===0x67a4)return !virtual&&type===20?new Writer().u16(3).bytes(bytes).finish().readBigUInt64LE():undefined;
    if(type!==258)return undefined;
    if(id===0x65e2||id===0x65e3) {
        const xid=Buffer.concat([guid(virtual?virtualNamespace(box):namespace(box)),bytes]);
        return id===0x65e2?xid:Buffer.concat([Buffer.from([xid.length]),xid]);
    }
}
async function ensure(scope,limit=500) {
    let remaining=limit;
    // MailboxScope removes the collection's internal kind field from reads.
    const needs=(kind,item)=>eligible({...item,kind})&&!item.mapiNoReplicateState&&!validCounter(item.mapiChangeId);
    for(const collection of KINDS) {
        while(remaining>0) {
            const batch=scope.list(collection,m=>needs(collection,m)).slice(0,Math.min(100,remaining));if(!batch.length)break;
            await scope.transaction('mapi-version-backfill:'+crypto.randomUUID(),current=>batch.flatMap(item=>{
                const record=current.get(collection,item.id);return record&&!validCounter(record.mapiChangeId)?[{collection,id:item.id,value:record}]:[];
            }));remaining-=batch.length;
        }
    }
    return ![...KINDS].some(kind=>scope.list(kind,m=>needs(kind,m)).length);
}
function folder(scope,item) {
    const metadata=scope.get('mapiObjectProperties','folder_'+item.id);
    if(!validCounter(metadata?.mapiChangeId)||metadata.mapiChangeId<=(item.mapiChangeId||0))return item;
    return {...item,mapiChangeId:metadata.mapiChangeId,mapiModifiedAt:metadata.mapiModifiedAt};
}
module.exports={check,project,namespace,virtualNamespace,property,ensure,PROVIDER,createdAt,folder};
