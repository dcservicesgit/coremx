'use strict';
const {Writer,guid}=require('./mapi-binary'),ids=require('./mapi-idset'),transfer=require('./mapi-fast-transfer');
const tracking=require('./mapi-change-tracking'),identifiers=require('./mapi-identifiers');
const GIVEN=0x40170003,SEEN=0x67960102,FAI=0x67da0102,READ=0x67d20102,NOT_SUPPORTED=0x80040102;
const fail=(code=NOT_SUPPORTED)=>{throw Object.assign(new Error('MAPI synchronization unavailable'),{mapiCode:code});};
const stateName=tag=>[GIVEN,0x40170102].includes(tag)?'given':tag===SEEN?'seen':tag===FAI?'fai':tag===READ?'read':undefined;
const fieldtime=at=>(BigInt(Date.parse(at))+11644473600000n)*10000n;
const changeCounter=n=>{if(!Number.isSafeInteger(n)||n<1||n>ids.MAX_COUNTER)fail(0x80040109);const b=Buffer.alloc(6);b.writeUIntBE(n,0,6);return b;};
function configure(object,op) {
    if(object.type!=='folder')fail(0x4b9);
    if(![1,2].includes(op.synchronizationType))fail(0x80070057);
    if(op.sendOptions&~0x7f||((op.sendOptions&3)===3&&(op.sendOptions&4))||((op.sendOptions&2)&&!(op.sendOptions&1))||
        op.synchronizationFlags&~0xe1bf||
        !!(op.sendOptions&1)!==!!(op.synchronizationFlags&1))fail(0x80070057);
    const extra=op.synchronizationExtraFlags&15;
    if(op.synchronizationType===2&&(op.synchronizationRestriction.length||op.synchronizationFlags&~0x103||extra&~1||op.sendOptions&0x10))fail(0x80070057);
    // Foreign identifier lineage and collectors/imports are separate gates.
    if(!(op.synchronizationFlags&0x100))fail();
    const restriction=require('./mapi-restrictions').parse(op.synchronizationRestriction);
    return {type:'icsdownload',synchronizationType:op.synchronizationType,folder:object.id,options:{sendOptions:op.sendOptions,flags:op.synchronizationFlags,extra,tags:op.tags.slice(),restriction},
        state:{given:[],seen:[],...op.synchronizationType===1?{fai:[],read:[]}:{}},started:false,complete:false};
}
function collector(object,contents) {
    if(object.type!=='folder')fail(0x4b9);if(![0,1].includes(contents))fail(0x80070057);
    return {type:'icsupload',synchronizationType:contents?1:2,folder:object.id,options:{sendOptions:8},
        state:{given:[],seen:[],...contents?{fai:[],read:[]}:{}},started:false,complete:false};
}
function check(context) {if(!['icsdownload','icsupload'].includes(context.type))fail();}
function begin(context,tag,size) {
    check(context);if(context.started||context.upload)fail(0x80040109);
    const name=stateName(tag);if(!name||!Object.hasOwn(context.state,name))fail(0x80070057);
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
    if(context.type!=='icsupload'||pending.name!=='given')context.state={...context.state,[pending.name]:decoded};delete context.upload;
}
function writeState(builder,state,omitGiven=false) {
    builder.marker(0x403a0003);
    // MS-OXCFXICS 3.1.5.2.1: Integer32 tag, Binary length/value encoding.
    if(!omitGiven){const given=ids.encode(state.given);builder.marker(GIVEN);builder.add(new Writer().u32(given.length).finish());builder.add(given,true);}
    builder.property(SEEN,ids.encode(state.seen));
    if(Object.hasOwn(state,'fai')){builder.property(FAI,ids.encode(state.fai));builder.property(READ,ids.encode(state.read));}
    builder.marker(0x403b0003);
}
async function getState(mail,auth,context) {
    check(context);if(context.upload)fail(0x80040109);
    const builder=new transfer.Builder(mail.store.forMailbox(auth.mailbox.id),context.options.sendOptions);
    writeState(builder,context.complete?context.finalState:context.state,context.type==='icsupload');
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
        const modified=folder.mapiModifiedAt||(folder.virtual?tracking.createdAt(scope.list('folders',f=>f.type===2)[0]):folder.recordedAt);
        if(!Number.isFinite(Date.parse(modified)))fail(0x8004011b);
        builder.marker(0x40120003);
        builder.property(0x65e10102,folder.parent===context.folder?Buffer.alloc(0):Buffer.concat([guid(box.id),identifiers.counter(box,folder.parent)]));
        builder.property(0x65e00102,source);builder.property(0x30080040,fieldtime(modified));builder.property(0x65e20102,change);
        builder.property(0x65e30102,Buffer.concat([Buffer.from([22]),change]));builder.property(0x3001001f,folder.name);
        if(context.options.extra&1)builder.property(0x67480014,identifiers.fid(box,folder.id));
        builder.property(0x67490014,identifiers.fid(box,folder.parent));
        const metadata=scope.get('mapiObjectProperties','folder_'+folder.id);
        const optional=new Map([0x3004001f,0x3613001f,0x36010003,0x10f4000b,0x30070040,
            0x35e00102,0x35e20102,0x35e30102,0x35e40102,0x35e50102,0x35e60102,0x35e70102,
            0x36d00102,0x36d10102,0x36d30102,0x36d40102,0x36d70102].map(tag=>[tag>>>16,tag]));
        for(const [id,p]of Object.entries(metadata?.properties||{}))if(p.encoding!=='deleted')optional.set(Number(id),Number(id)*65536+p.type);
        for(const tag of optional.values())if(!excluded.has(tag>>>16)) {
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
    context.statistics={hierarchyChanges:changes.length};
}
async function prepareContents(mail,auth,context,allFolders,property) {
    const box=auth.mailbox,scope=mail.store.forMailbox(box.id),root=allFolders().find(f=>f.id===context.folder);
    if(!root)fail(0x8004010f);if(root.searchFolder)fail();
    const replica=guid(box.id).toString('hex'),changeReplica=guid(tracking.namespace(box)),changeKey=changeReplica.toString('hex');
    if(context.state.given.some(e=>e.replica!==replica)||['seen','fai','read'].some(name=>context.state[name].some(e=>e.replica!==changeKey)))fail();
    // The collection owns association; a saved metadata flag cannot reclassify
    // ordinary messages into the configuration-message synchronization state.
    const snapshot=()=>[...scope.list('messages',m=>m.folder===context.folder).map(m=>({...m,associated:false})),
        ...scope.list('mapiAssociatedMessages',m=>m.folder===context.folder).map(m=>({...m,associated:true}))];
    const records=snapshot();if(records.length>4096)fail(0x8007000e);
    const counters=records.map(item=>identifiers.counter(box,item.id).toString('hex'));
    if(new Set(counters).size!==counters.length||counters.includes(identifiers.counter(box,root.id).toString('hex')))fail(0x8004011b);
    const byId=new Map(records.map(record=>[record.id,record]));
    const targets=records.map(record=>record.associated?require('./mapi-associated').open(record,false):{type:'message',id:record.id,folder:record.folder,revision:record.revision,recordSnapshot:record});
    const selected=await require('./mapi-restrictions').select(context.options.restriction,targets,property);
    const selectedIds=new Set(selected.map(target=>target.id)),xid=item=>Buffer.concat([guid(box.id),identifiers.counter(box,item.id)]);
    const folderSet=fromXids(records.map(xid)),scopeSet=fromXids(records.filter(item=>selectedIds.has(item.id)).map(xid));
    const outside=ids.difference(folderSet,scopeSet),initial=context.state,flags=context.options.flags;
    const deleted=flags&2?[]:ids.difference(initial.given,folderSet);
    const noScope=flags&6?[]:ids.difference(initial.given,ids.difference(initial.given,outside));
    const changes=[],readChanges=[];
    for(const target of selected) {
        const item=byId.get(target.id),source=xid(item),n=source.readUIntBE(16,6),change=tracking.property(box,item,0x65e20102);
        if(!change||!Number.isSafeInteger(item.mapiReadChangeId)&&!item.associated)fail(0x80040109);
        const known=ids.has(initial.given,replica,n),associated=!!item.associated,seen=associated?initial.fai:initial.seen;
        if((flags&(associated?16:32))&&(!known||!ids.has(seen,changeKey,change.readUIntBE(16,6)))) {
            const supported=associated||item.blob&&(!item.mapiClass||item.mapiClass==='IPM.Note')||require('./mapi-pim').record(scope,item);
            if(!supported||item.calendarAttachments?.length)fail();
            changes.push({item,target,source,change,associated,size:await property(target,0x0e080003,{})??0});
        } else if(!associated&&known&&(flags&8)&&!ids.has(initial.read,changeKey,item.mapiReadChangeId))readChanges.push({item,source});
    }
    if(context.options.extra&8)changes.sort((a,b)=>Date.parse(b.item.receivedAt||b.item.mapiModifiedAt||b.item.recordedAt)-Date.parse(a.item.receivedAt||a.item.mapiModifiedAt||a.item.recordedAt)||a.item.id.localeCompare(b.item.id));
    const builder=new transfer.Builder(scope,context.options.sendOptions),progress=!!(flags&0x8000);
    if(progress) {
        const fai=changes.filter(c=>c.associated),normal=changes.filter(c=>!c.associated),size=rows=>rows.reduce((n,c)=>n+BigInt(c.size),0n);
        const info=new Writer().u16(0).u16(0).u32(fai.length).u64(size(fai)).u32(normal.length).u32(0).u64(size(normal)).finish();
        builder.marker(0x4074000b);builder.property(0x00000102,info);
    }
    for(const change of changes) {
        const {item,target,source,associated,size}=change;
        if(progress){builder.marker(0x4075000b);builder.property(0x00000003,size);builder.property(0x0000000b,associated);}
        builder.marker(0x40120003);builder.property(0x65e00102,source);builder.property(0x30080040,fieldtime(item.mapiModifiedAt||item.recordedAt));
        builder.property(0x65e20102,change.change);builder.property(0x65e30102,Buffer.concat([Buffer.from([22]),change.change]));builder.property(0x67aa000b,associated);
        if(context.options.extra&1)builder.property(0x674a0014,identifiers.fid(box,item.id));
        if(context.options.extra&2)builder.property(0x0e080003,size);
        if(context.options.extra&4)builder.property(0x67a40014,tracking.property(box,item,0x67a40014));
        builder.marker(0x40150003);
        const specified=(flags&0x80)&&!(associated&&(flags&0x4000));
        const copy={id:specified?0x69:0x4d,level:0,flags:0,sendOptions:context.options.sendOptions&~0x10,tags:associated&&(flags&0x4000)&&flags&0x80?[]:context.options.tags};
        const content=await transfer.source(mail,auth,target,copy,property),bytes=content.spool?await transfer.data(mail,auth,content):null;let offset=0;
        for(const part of content.parts){const length=part.length??part.bytes.length;builder.add(bytes?bytes.subarray(offset,offset+length):part.bytes,part.variable);offset+=length;}
    }
    const transient=set=>ids.encode(set.map(entry=>({replica:1,ranges:entry.ranges})),'replid');
    if(deleted.length||noScope.length){builder.marker(0x40130003);if(deleted.length)builder.property(0x67e50102,transient(deleted));if(noScope.length)builder.property(0x40210102,transient(noScope));}
    if(readChanges.length) {
        builder.marker(0x402f0003);
        for(const [read,tag]of [[true,0x402d0102],[false,0x402e0102]]){const values=readChanges.filter(c=>!!c.item.read===read);if(values.length)builder.property(tag,transient(fromXids(values.map(c=>c.source))));}
    }
    const finalState={given:ids.difference(ids.union(initial.given,fromXids(changes.map(c=>c.source))),ids.union(deleted,noScope)),
        seen:ids.union(initial.seen,fromXids(changes.filter(c=>!c.associated).map(c=>c.change))),
        fai:ids.union(initial.fai,fromXids(changes.filter(c=>c.associated).map(c=>c.change))),
        read:ids.union(initial.read,fromXids(readChanges.map(c=>Buffer.concat([changeReplica,changeCounter(c.item.mapiReadChangeId)]))))};
    writeState(builder,finalState);builder.marker(0x40140003);
    if(JSON.stringify(records)!==JSON.stringify(snapshot())||scope.get('folders',root.id)?.revision!==root.revision&&!root.virtual)fail(0x80040109);
    context.transfer=await transfer.context(mail,auth,builder);context.finalState=finalState;context.started=true;
    context.statistics={normalChanges:changes.filter(c=>!c.associated).length,faiChanges:changes.filter(c=>c.associated).length,
        readChanges:readChanges.length,deletedRanges:deleted.reduce((n,e)=>n+e.ranges.length,0),outOfScopeRanges:noScope.reduce((n,e)=>n+e.ranges.length,0)};
}
async function read(mail,auth,context,requested,budget,allFolders,property) {
    check(context);if(context.type!=='icsdownload')fail();if(context.upload)fail(0x80040109);
    if(!context.started)await (context.synchronizationType===1?prepareContents:prepare)(mail,auth,context,allFolders,property);
    // Nested transfer cursors are replaced to retain Execute rollback isolation.
    context.transfer={...context.transfer};
    const result=await transfer.read(context.transfer,requested,budget,mail,auth);
    if(result.readUInt16LE(0)===3)context.complete=true;
    return result;
}
module.exports={configure,collector,begin,append,end,getState,read,GIVEN,SEEN};
