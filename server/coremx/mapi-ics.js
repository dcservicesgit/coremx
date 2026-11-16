'use strict';
const {Writer,guid}=require('./mapi-binary'),ids=require('./mapi-idset'),transfer=require('./mapi-fast-transfer');
const tracking=require('./mapi-change-tracking'),identifiers=require('./mapi-identifiers');
const GIVEN=0x40170003,SEEN=0x67960102,NOT_SUPPORTED=0x80040102;
const fail=(code=NOT_SUPPORTED)=>{throw Object.assign(new Error('MAPI synchronization unavailable'),{mapiCode:code});};
const stateName=tag=>[GIVEN,0x40170102].includes(tag)?'given':tag===SEEN?'seen':undefined;
const fieldtime=at=>(BigInt(Date.parse(at))+11644473600000n)*10000n;
function configure(object,op) {
    if(object.type!=='folder')fail(0x4b9);
    if(![1,2].includes(op.synchronizationType))fail(0x80070057);
    if(op.sendOptions&~0x6f||((op.sendOptions&3)===3&&(op.sendOptions&4))||
        op.synchronizationFlags&~0xe1bf||op.synchronizationExtraFlags&~15||
        !!(op.sendOptions&1)!==!!(op.synchronizationFlags&1))fail(0x80070057);
    if(op.synchronizationType!==2)fail();
    if(op.synchronizationRestriction.length||op.synchronizationFlags&~0x103||op.synchronizationExtraFlags&~1)fail(0x80070057);
    // Foreign identifier lineage and content synchronization are separate gates.
    if(!(op.synchronizationFlags&0x100))fail();
    return {type:'icsdownload',folder:object.id,options:{sendOptions:op.sendOptions,flags:op.synchronizationFlags,extra:op.synchronizationExtraFlags,tags:op.tags.slice()},
        state:{given:[],seen:[]},started:false,complete:false};
}
function check(context) {if(context.type!=='icsdownload')fail();}
function begin(context,tag,size) {
    check(context);if(context.started||context.upload)fail(0x80040109);
    const name=stateName(tag);if(!name)fail(0x80070057);
    if(!Number.isInteger(size)||size<0||size>ids.MAX_BYTES)fail(0x8007000e);
    context.upload={name,size,bytes:Buffer.alloc(0)};
}
function append(context,bytes) {
    check(context);const pending=context.upload;
    if(!pending)fail(0x80070057);
    if(bytes.length>pending.size-pending.bytes.length)fail(0x80070057);
    context.upload={...pending,bytes:Buffer.concat([pending.bytes,bytes])};
}
function end(context) {
    check(context);const pending=context.upload;
    if(!pending||pending.size!==pending.bytes.length)fail(0x80070057);
    const decoded=ids.decode(pending.bytes);
    context.state={...context.state,[pending.name]:decoded};delete context.upload;
}
function writeState(builder,state) {
    builder.marker(0x403a0003);
    // MS-OXCFXICS 3.1.5.2.1: Integer32 tag, Binary length/value encoding.
    const given=ids.encode(state.given);builder.marker(GIVEN);builder.add(new Writer().u32(given.length).finish());builder.add(given,true);
    builder.property(SEEN,ids.encode(state.seen));builder.marker(0x403b0003);
}
async function getState(mail,auth,context) {
    check(context);if(context.upload)fail(0x80040109);
    const builder=new transfer.Builder(mail.store.forMailbox(auth.mailbox.id),context.options.sendOptions);
    writeState(builder,context.complete?context.finalState:context.state);
    return transfer.context(mail,auth,builder);
}
function fromXids(xids) {
    const replicas=new Map();for(const xid of xids) {
        if(!Buffer.isBuffer(xid)||xid.length!==22)fail(0x8004011b);
        const replica=xid.subarray(0,16).toString('hex'),n=xid.readUIntBE(16,6);
        if(!replicas.has(replica))replicas.set(replica,[]);replicas.get(replica).push([n,n]);
    }
    return ids.normalize([...replicas].map(([replica,ranges])=>({replica,ranges})));
}
function descendants(all,root) {
    if(all.length>4096)fail(0x8007000e);
    const byId=new Map(all.map(f=>[f.id,f]));if(byId.size!==all.length||!byId.has(root))fail(0x8004010f);
    const children=new Map();for(const folder of all){if(!children.has(folder.parent))children.set(folder.parent,[]);children.get(folder.parent).push(folder);}
    const result=[],seen=new Set([root]);
    const queue=[root];
    for(let i=0;i<queue.length;i++)for(const folder of children.get(queue[i])||[]) {
        if(seen.has(folder.id))fail(0x8004011b);seen.add(folder.id);result.push(folder);queue.push(folder.id);
    }
    return result;
}
async function prepare(mail,auth,context,allFolders,property) {
    const box=auth.mailbox,scope=mail.store.forMailbox(box.id),snapshot=allFolders(),items=descendants(snapshot,context.folder);
    const replica=guid(box.id).toString('hex'),seenReplicas=new Set([guid(tracking.namespace(box)).toString('hex'),guid(tracking.virtualNamespace(box)).toString('hex')]);
    if(context.state.given.some(e=>e.replica!==replica)||context.state.seen.some(e=>!seenReplicas.has(e.replica)))fail();
    const allKeys=snapshot.map(folder=>identifiers.counter(box,folder.id).toString('hex'));
    if(new Set(allKeys).size!==allKeys.length)fail(0x8004011b);
    const sources=items.map(folder=>Buffer.concat([guid(box.id),identifiers.counter(box,folder.id)])),current=fromXids(sources);
    const removed=ids.difference(context.state.given,current),builder=new transfer.Builder(scope,context.options.sendOptions),changes=[];
    const excluded=new Set(context.options.tags.map(tag=>tag>>>16));
    for(let i=0;i<items.length;i++) {
        const folder=items[i],source=sources[i],target={type:'folder',id:folder.id};
        const change=tracking.property(box,{...folder,kind:'folders'},0x65e20102);if(!change)fail(0x80040109);
        if(ids.has(context.state.given,replica,source.readUIntBE(16,6))&&ids.has(context.state.seen,change.subarray(0,16).toString('hex'),change.readUIntBE(16,6)))continue;
        const modified=folder.virtual?tracking.createdAt(scope.list('folders',f=>f.type===2)[0]):folder.mapiModifiedAt||folder.recordedAt;
        if(!Number.isFinite(Date.parse(modified)))fail(0x8004011b);
        builder.marker(0x40120003);
        builder.property(0x65e10102,folder.parent===context.folder?Buffer.alloc(0):Buffer.concat([guid(box.id),identifiers.counter(box,folder.parent)]));
        builder.property(0x65e00102,source);builder.property(0x30080040,fieldtime(modified));builder.property(0x65e20102,change);
        builder.property(0x65e30102,Buffer.concat([Buffer.from([22]),change]));builder.property(0x3001001f,folder.name);
        if(context.options.extra&1)builder.property(0x67480014,identifiers.fid(box,folder.id));
        builder.property(0x67490014,identifiers.fid(box,folder.parent));
        for(const tag of [0x3004001f,0x3613001f,0x36010003,0x10f4000b])if(!excluded.has(tag>>>16)) {
            const value=await property(target,tag,{});if(value!==undefined)builder.property(tag,value);
        }
        changes.push(change);
    }
    const deletions=!(context.options.flags&2);
    if(deletions&&removed.length) {
        builder.marker(0x40130003);builder.property(0x67e50102,ids.encode(removed.map(e=>({replica:1,ranges:e.ranges})),'replid'));
    }
    const finalState={given:deletions?current:ids.union(context.state.given,current),seen:ids.union(context.state.seen,fromXids(changes))};
    writeState(builder,finalState);builder.marker(0x40140003);
    // Folder properties are read asynchronously. Reject a mixed hierarchy;
    // retrying the unchanged initial state will download it coherently.
    if(JSON.stringify(snapshot)!==JSON.stringify(allFolders()))fail(0x80040109);
    context.transfer=await transfer.context(mail,auth,builder);context.finalState=finalState;context.started=true;
}
async function read(mail,auth,context,requested,budget,allFolders,property) {
    check(context);if(context.upload)fail(0x80040109);
    if(!context.started)await prepare(mail,auth,context,allFolders,property);
    // Nested transfer cursors are replaced to retain Execute rollback isolation.
    context.transfer={...context.transfer};
    const result=await transfer.read(context.transfer,requested,budget,mail,auth);
    if(result.readUInt16LE(0)===3)context.complete=true;
    return result;
}
module.exports={configure,begin,append,end,getState,read,GIVEN,SEEN};
