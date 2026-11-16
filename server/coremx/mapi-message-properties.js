'use strict';
const codec=require('./mapi-object-properties'),named=require('./mapi-names'),crypto=require('node:crypto');
const MAX_OBJECT=128*1024,MAX_MAILBOX=16*1024*1024;
const ABSENT=Symbol('deleted message metadata');
const labels=require('./mapi-message-labels');
const MAPPED=new Set([0x001a,0x0017,0x0036,0x0037,0x003d,0x0e1d,0x1000,0x1013,0x0e07]);
const PROTECTED=new Set([0x0fff,0x0ffb,0x0ff6,0x0ff9,0x0ffe,0x0ff4,0x0ff7,0x0e08,0x0e09,0x0e1b,0x3007,0x3008,0x1009,0x0e1f,
    0x0e04,0x0e03,0x0e02,0x0e05,0x300b,0x65e0,0x65e1,0x65e2,0x65e3,0x67a4]);
const fail=()=>{throw Object.assign(new Error('MAPI message metadata limit'),{mapiCode:0x8007000e});};
const bytes=value=>value&&Object.keys(value).length?Buffer.byteLength(JSON.stringify(value)):0;
function checkObject(properties) {
    if(Object.keys(properties).length>256||bytes(properties)>MAX_OBJECT)fail();
    return properties;
}
function prepare(object,item) {
    object.propertyTypes=new Map();
    for(const [key,encoded] of Object.entries(item?.mapiProperties||{})) {
        const id=Number(key);object.values.set(id,codec.decode(encoded));object.propertyTypes.set(id,encoded.type);
    }
}
function read(scope,object,tag,cache={}) {
    const id=tag>>>16,type=tag&0xffff;
    if(id===0x300b)return type===258?searchKey(scope,object):undefined;
    if(!object.changedMetadata?.has(id)) {
        const shared=labels.read(scope,require('./mapi-message-record').get(scope,object),tag,cache);
        if(shared)return shared.value===undefined?ABSENT:shared.value;
    }
    if(object.removedMetadata?.has(id))return ABSENT;
    if(MAPPED.has(id)||PROTECTED.has(id))return undefined;
    const stored=object.propertyTypes?.has(id)?{type:object.propertyTypes.get(id),value:object.values.get(id)}:require('./mapi-message-record').get(scope,object)?.mapiProperties?.[id];
    if(!stored)return undefined;
    if(stored.type!==type&&!((stored.type&0x1000)===(type&0x1000)&&[30,31].includes(type&~0x1000)&&[30,31].includes(stored.type&~0x1000)))return ABSENT;
    return object.propertyTypes?.has(id)?stored.value:codec.decode(stored);
}
function searchKey(scope,object) {
    const stored=object.propertyTypes?.has(0x300b)
        ?{type:object.propertyTypes.get(0x300b),value:object.values.get(0x300b)}
        :require('./mapi-message-record').get(scope,object)?.mapiProperties?.[0x300b];
    if(stored) {
        const value=object.propertyTypes?.has(0x300b)?stored.value:codec.decode(stored);
        if(stored.type!==258||!Buffer.isBuffer(value)||!value.length||value.length>256)fail();
        return Buffer.from(value);
    }
    return crypto.createHash('sha256').update('CoreMX message search key\0'+scope.mailbox+'\0'+object.id).digest();
}
function retainSearchKey(scope,object) {
    const value=searchKey(scope,object);
    if(!object.propertyTypes?.has(0x300b))set(scope,object,{tag:0x300b0102,value},true);
}
function set(scope,object,property,transfer=false) {
    const id=property.tag>>>16;
    if(!labels.valid(scope,property.tag,property.value))return false;
    if(object.receivedOnly&&(require('./mapi-message-content').MIME_IDS.has(id)||id===0x1016))return false;
    const searchKeyTransfer=transfer&&id===0x300b&&(property.tag&0xffff)===258&&Buffer.isBuffer(property.value)&&property.value.length>0&&property.value.length<=256;
    if(id===0x1016&&((property.tag&0xffff)!==3||![1,3].includes(property.value)))return false;
    if(id===0x3fde&&((property.tag&0xffff)!==3||![1252,1200,65001].includes(property.value)))return false;
    if(id===0x6740) {
        const bytes=property.value,sent=scope.list('folders',folder=>folder.type===5)[0];
        if((property.tag&0xffff)!==251||!Buffer.isBuffer(bytes)||bytes.length!==21||bytes[0]!==1||!sent||
            bytes.readBigUInt64LE(1)!==require('./mapi-identifiers').fid(scope.get('mailboxes',scope.mailbox),sent.id)||
            bytes.readBigUInt64LE(9)!==0n||bytes.readUInt32LE(17)!==0)return false;
    }
    if(!id||id===0xffff||MAPPED.has(id)||(PROTECTED.has(id)&&!searchKeyTransfer)||(id>=0x6600&&id<=0x67ff&&id!==0x6740)||(id>=0x4000&&id<=0x403f)||
        (id>=0x8000&&!named.names(scope,[id])[0]))return false;
    const encoded=codec.encode(property);if(!encoded)return false;
    const properties=serialize(object),trial={...properties,[id]:encoded};
    checkObject(trial);
    object.propertyTypes ||= new Map();object.propertyTypes.set(id,property.tag&0xffff);object.values.set(id,property.value);
    object.changedMetadata=new Set(object.changedMetadata);object.changedMetadata.add(id);
    object.removedMetadata=new Set(object.removedMetadata);object.removedMetadata.delete(id);object.dirty=true;return true;
}
function remove(object,tags) {
    const problems=[];
    for(const [index,tag] of tags.entries()) {
        const id=tag>>>16;
        if(MAPPED.has(id)||PROTECTED.has(id)||(id>=0x6600&&id<=0x67ff)||
            (object.receivedOnly&&(require('./mapi-message-content').MIME_IDS.has(id)||id===0x1016))) {problems.push({index,tag,code:0x80040102});continue;}
        object.propertyTypes?.delete(id);object.values.delete(id);
        object.changedMetadata=new Set(object.changedMetadata);object.changedMetadata.add(id);
        object.removedMetadata=new Set(object.removedMetadata);object.removedMetadata.add(id);object.dirty=true;
    }
    return problems;
}
function serialize(object) {
    const properties={};
    for(const [id,type] of object.propertyTypes||[]) {
        const encoded=codec.encode({tag:id*65536+type,value:object.values.get(id)});
        if(!encoded)fail();properties[id]=encoded;
    }
    return checkObject(properties);
}
function check(scope,id,properties,additional=0) {
    const others=scope.list('messages',item=>item.id!==id);
    const queued=scope.list('outbox',item=>item.blob&&item.mapiProperties);
    if(others.reduce((total,item)=>total+bytes(item.mapiProperties),queued.reduce((total,item)=>total+bytes(item.mapiProperties),bytes(properties)+additional))>MAX_MAILBOX)fail();
}
function tags(scope,object) {
    const result=new Map(Object.entries(require('./mapi-message-record').get(scope,object)?.mapiProperties||{}).map(([id,p])=>[Number(id),p.type]));
    for(const tag of labels.tags(scope,require('./mapi-message-record').get(scope,object)))result.set(tag>>>16,tag&0xffff);
    for(const [id,type] of object.propertyTypes||[])result.set(id,type);
    for(const id of object.removedMetadata||[])result.delete(id);
    return [...new Set([...result].map(([id,type])=>id*65536+type).concat(require('./mapi-contacts').tags(scope,object)))];
}
function retained(item) {
    return Object.fromEntries(['mapiProperties','attachmentIds','mapiAttachmentNumbers','mapiNextAttachment',
        'mapiAttachmentProperties','subjectPrefix','normalizedSubject'].filter(key=>item?.[key]!==undefined).map(key=>[key,item[key]]));
}
module.exports={prepare,read,set,remove,serialize,check,checkObject,tags,retained,ABSENT,retainSearchKey};
