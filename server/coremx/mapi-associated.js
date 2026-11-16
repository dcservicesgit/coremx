'use strict';
const crypto=require('node:crypto');
const codec=require('./mapi-object-properties');
const named=require('./mapi-names');
const ids=require('./mapi-identifiers');
const {guid}=require('./mapi-binary');
const MAX_OBJECT=128*1024,MAX_MAILBOX=4*1024*1024;
const READ_ONLY=new Set([0x6748,0x6749,0x674a,0x674d,0x674e,0x0fff,0x0e09,0x0ffb,0x0ff9,0x0ff6,0x0ffe,0x0ff4,0x0ff7,0x3007,0x3008,0x0e08,0x0e07,0x65e0,0x65e1,0x65e2,0x65e3,0x67a4]);
const fail=code=>{throw Object.assign(new Error('MAPI associated message unavailable'),{mapiCode:code});};
function create(folder) {
    return {type:'message',id:crypto.randomUUID(),folder,createdAt:new Date().toISOString(),associated:true,writable:true,values:new Map([[0x001a,'IPM.Note']]),
        propertyTypes:new Map([[0x001a,31]]),deletedProperties:new Set(),dirty:true};
}
function open(record,writable) {
    return {type:'message',id:record.id,folder:record.folder,associated:true,writable,revision:record.revision,
        values:new Map(Object.entries(record.properties).map(([id,value])=>[Number(id),codec.decode(value)])),
        propertyTypes:new Map(Object.entries(record.properties).map(([id,value])=>[Number(id),value.type])),
        deletedProperties:new Set(record.deletedProperties||[]),dirty:false};
}
function writable(object) {if(!(object.associated||object.embedded) || !object.writable)fail(0x80070005);}
function set(scope,object,properties) {
    writable(object);const problems=[];
    for(const [index,p] of properties.entries()) {
        const id=p.tag>>>16,value=codec.encode(p);
        if(READ_ONLY.has(id) || !value || (id>=0x8000&&!named.names(scope,[id])[0])) {
            problems.push({index,tag:p.tag,code:0x80040102});continue;
        }
        const next=new Map(object.values),types=new Map(object.propertyTypes);
        next.set(id,p.value);types.set(id,p.tag&0xffff);
        const properties=Object.fromEntries([...next].map(([id,value])=>[id,codec.encode({tag:id*65536+types.get(id),value})]));
        if(next.size>256 || Buffer.byteLength(JSON.stringify(properties))>MAX_OBJECT) {problems.push({index,tag:p.tag,code:0x8007000e});continue;}
        object.values=next;object.propertyTypes=types;object.deletedProperties=new Set(object.deletedProperties);object.deletedProperties.delete(id);
        for(const tag of object.streamValues?.keys()||[])if(tag>>>16===id)object.streamValues.delete(tag);
        object.dirty=true;
    }
    return problems;
}
function remove(object,tags) {
    writable(object);const problems=[];
    for(const [index,tag] of tags.entries()) {
        const id=tag>>>16;
        if(READ_ONLY.has(id)){problems.push({index,tag,code:0x80040102});continue;}
        const exists=object.values.has(id)||[...(object.streamValues?.keys()||[])].some(tag=>tag>>>16===id)||[0x3001,0x0037,0x0e1d,0x001a].includes(id);
        if(!exists)continue;
        if(!object.deletedProperties.has(id)&&object.deletedProperties.size>=256){problems.push({index,tag,code:0x8007000e});continue;}
        object.values.delete(id);object.propertyTypes.delete(id);
        object.deletedProperties=new Set(object.deletedProperties);object.deletedProperties.add(id);
        for(const key of object.streamValues?.keys()||[])if(key>>>16===id)object.streamValues.delete(key);
        object.dirty=true;
    }
    return problems;
}
function property(scope,box,object,tag,cache={}) {
    const record=cache.associatedRecord ||= scope.get(object.softDeleted?'mapiDeletedMessages':'mapiAssociatedMessages',object.id);
    const id=tag>>>16,type=tag&0xffff;
    if(id===0x3007||id===0x3008&&!record) {
        const at=require('./mapi-change-tracking').createdAt(record)||object.createdAt;
        return type===64&&at?(BigInt(Date.parse(at))+11644473600000n)*10000n:undefined;
    }
    if(require('./mapi-change-tracking').PROVIDER.has(id))return record?require('./mapi-change-tracking').property(box,record,tag):undefined;
    const folder=object.folder||record?.folder;
    if(id===0x0e09)return type===251?ids.serverId(box,folder):type===258?ids.folderEntryId(box,folder):undefined;
    if(id===0x0fff)return !record?undefined:type===251?ids.serverId(box,folder,object.id):type===258?ids.messageEntryId(box,folder,object.id):undefined;
    if((object.deletedProperties||new Set(record?.deletedProperties||[])).has(id))return undefined;
    const streamed=[...(object.streamValues?.keys()||[])].find(tag=>tag>>>16===id);
    if(streamed!==undefined)return (streamed&0xffff)===type || ([30,31].includes(type)&&[30,31].includes(streamed&0xffff))
        ? require('./mapi-streams').value(object,tag) : undefined;
    const stored=object.values?.has(id) ? {type:object.propertyTypes.get(id),value:object.values.get(id)} : record?.properties[id];
    if(stored) {
        const value=object.values?.has(id) ? stored.value : codec.decode(stored);
        if(type===stored.type || ((type&0x1000)===(stored.type&0x1000)&&[30,31].includes(type&~0x1000)&&[30,31].includes(stored.type&~0x1000)))return value;
        return undefined;
    }
    if([0x6748,0x6749].includes(id)&&type===20)return ids.fid(box,folder);
    if([0x674a,0x674d].includes(id)&&type===20&&record)return ids.fid(box,object.id);
    if(id===0x674e&&type===3)return 0;
    if(id===0x0ffe&&type===3)return 5;
    if(id===0x0e07&&type===3)return 0x41;
    if(id===0x0ff4&&type===3)return 7;
    if(id===0x0ff7&&type===3)return object.softDeleted?0:1;
    if(id===0x0e08&&type===3)return record ? Buffer.byteLength(JSON.stringify(record.properties)) : 0;
    if([0x3001,0x0037,0x0e1d].includes(id)&&[30,31].includes(type))return object.values?.get(0x0037)??object.values?.get(0x0e1d)??record?.subject??'';
    if(id===0x001a&&[30,31].includes(type))return 'IPM.Note';
    if(id===0x3008&&type===64&&record)return (BigInt(Date.parse(record.mapiModifiedAt||record.recordedAt))+11644473600000n)*10000n;
    if(id===0x0ff9&&type===258)return guid(object.id);
    if(id===0x0ffb&&type===258)return ids.storeEntryId(box);
    return undefined;
}
async function save(scope,object,valid,force=false) {
    writable(object);
    if(object.revision!==undefined&&!scope.get('mapiAssociatedMessages',object.id))fail(0x80040109);
    const properties=Object.fromEntries([...object.values].map(([id,value])=>[id,codec.encode({tag:id*65536+object.propertyTypes.get(id),value})]));
    for(const [tag] of object.streamValues||[]) {
        const value=require('./mapi-streams').value(object,tag);
        properties[tag>>>16]=codec.encode({tag,value});
    }
    if(Object.values(properties).some(value=>!value) || Object.keys(properties).length>256)fail(0x80070057);
    const size=Buffer.byteLength(JSON.stringify(properties));if(size>MAX_OBJECT)fail(0x8007000e);
    await scope.transaction('mapi-save-associated:'+crypto.randomUUID(),current=>{
        if(!valid(current,object.folder))fail(0x8004010f);
        const prior=current.get('mapiAssociatedMessages',object.id);
        if((object.revision!==undefined&&!prior)||(prior&&prior.folder!==object.folder))fail(0x8004010f);
        if(!force&&prior?.revision!==object.revision)fail(0x80040109);
        const others=current.list('mapiAssociatedMessages',m=>m.id!==object.id);
        if(others.length>=512 || others.reduce((total,m)=>total+Buffer.byteLength(JSON.stringify(m.properties)),size)>MAX_MAILBOX)fail(0x8007000e);
        const subject=properties[0x0037] ? codec.decode(properties[0x0037]) : properties[0x0e1d] ? codec.decode(properties[0x0e1d]) : '';
        return [{collection:'mapiAssociatedMessages',id:object.id,value:{folder:object.folder,associated:true,subject,properties,
            mapiCreatedAt:require('./mapi-change-tracking').createdAt(prior)||object.createdAt,deletedProperties:[...object.deletedProperties]}}];
    });
    object.revision=scope.get('mapiAssociatedMessages',object.id).revision;object.dirty=false;
}
function streamWritable(scope,object,tag) {
    writable(object);const id=tag>>>16;
    if(READ_ONLY.has(id)||![30,31,258].includes(tag&0xffff)||(id>=0x8000&&!named.names(scope,[id])[0]))fail(0x80040102);
}
module.exports={create,open,set,remove,property,save,streamWritable};
