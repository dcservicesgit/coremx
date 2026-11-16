'use strict';
const crypto=require('node:crypto'),{fid}=require('./mapi-identifiers');
const metadata=require('./mapi-message-properties'),codec=require('./mapi-object-properties');
const attachments=require('./mapi-attachments');
const MAX_MESSAGES=500;
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI message move/copy unavailable'),{mapiCode:code});};
async function moveCopy(mail,auth,source,destination,op,folders,select) {
    if(!destination||destination.logon!==source.logon)fail(0x503);
    if(source.type!=='folder'||destination.type!=='folder')fail();
    if(![0,1].includes(op.asynchronous)||![0,1].includes(op.copy)||op.messages.length>MAX_MESSAGES)fail(0x80070057);
    const scope=mail.store.forMailbox(auth.mailbox.id);let partial=false;
    await scope.transaction('mapi-message-'+(op.copy?'copy:':'move:')+crypto.randomUUID(),async current=>{
        const all=folders(current),from=all.find(folder=>folder.id===source.id),to=all.find(folder=>folder.id===destination.id);
        if(!from||!to)fail(0x8004010f);
        if(to.searchFolder)fail(0x460);
        const items=from.searchFolder?await select(current,from,all):current.list('messages',item=>item.folder===from.id);
        const index=new Map();
        for(const item of items) {const key=fid(auth.mailbox,item.id).toString();index.set(key,[...(index.get(key)||[]),item]);}
        const selected=[];partial=false;
        for(const id of new Set(op.messages.map(id=>id.toString()))) {
            const matches=index.get(id)||[];
            if(matches.length!==1||(!matches[0].blob&&!require('./mapi-pim').record(current,matches[0]))||matches[0].queued){partial=true;continue;}
            selected.push(matches[0]);
        }
        const box=current.get('mailboxes',auth.mailbox.id);
        if(!box?.enabled||box.owner!==auth.mailbox.owner)fail(0x80070005);
        let extra=0,metadataBytes=0;const changes=[];
        for(const item of selected) {
            if(!op.copy) {
                if(item.folder!==to.id)changes.push({collection:'messages',id:item.id,value:{...item,folder:to.id,
                    ...require('./mapi-pim').record(current,item)?{mapiClass:require('./mapi-pim').classOf(current,item)}:{}}});
                continue;
            }
            if(!Number.isSafeInteger(item.size)||item.size<0)fail(0x80070057);
            const id=crypto.randomUUID(),copy={...item,id,folder:to.id,...require('./mapi-pim').record(current,item)?{mapiClass:require('./mapi-pim').classOf(current,item)}:{}};
            delete copy.revision;delete copy.recordedAt;
            // A data copy retains its search key, but owns new object identities.
            const key=metadata.read(current,{type:'message',id:item.id},0x300b0102);
            copy.mapiProperties=metadata.checkObject({...item.mapiProperties,[0x300b]:codec.encode({tag:0x300b0102,value:key})});
            if(item.attachmentIds||item.mapiAttachmentProperties) {
                copy.attachmentIds=Array.from({length:Math.max(item.attachmentIds?.length||0,item.mapiAttachmentProperties?.length||0)},()=>crypto.randomUUID());
                if(item.mapiAttachmentProperties)copy.mapiAttachmentProperties=item.mapiAttachmentProperties.map((file,index)=>
                    file?.identity===attachments.partIdentity(auth.mailbox.id,item,index)?{...file,identity:copy.attachmentIds[index]}:null);
            }
            extra+=item.size;metadataBytes+=Buffer.byteLength(JSON.stringify(copy.mapiProperties));
            changes.push({collection:'messages',id,value:copy});
        }
        if(op.copy&&changes.length) {
            if(box.usedBytes+require('./quota').reserved(current)+extra>box.quotaBytes)fail(0x8004060c);
            metadata.check(current,null,{},metadataBytes);
            changes.push({collection:'mailboxes',id:box.id,value:{...box,usedBytes:box.usedBytes+extra}});
        }
        return changes;
    });
    return partial;
}
module.exports={moveCopy,MAX_MESSAGES};
