'use strict';
const crypto=require('node:crypto'),{fid}=require('./mapi-identifiers');
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI message deletion unavailable'),{mapiCode:code});};
async function remove(mail,auth,folder,op) {
    if(folder.type!=='folder')fail();
    const scope=mail.store.forMailbox(auth.mailbox.id),hard=op.id===0x91;
    let partial=false;
    await scope.transaction('mapi-delete-messages:'+crypto.randomUUID(),async current=>{
        const target=current.get('folders',folder.id);
        if(!target||target.searchFolder)fail(0x8004010f);
        const active=[...current.list('messages'),...current.list('mapiAssociatedMessages')],deleted=current.list('mapiDeletedMessages');
        const index=new Map();
        for(const item of [...active,...hard?deleted:[]])if(item.folder===folder.id) {
            const key=fid(auth.mailbox,item.id).toString();index.set(key,[...(index.get(key)||[]),item]);
        }
        const selected=[],ids=new Set(op.messages.map(id=>id.toString()));partial=false;
        for(const id of ids) {
            const matches=index.get(id)||[];
            if(matches.length===1&&!matches[0].blob&&!matches[0].associated&&!require('./mapi-contacts').record(current,matches[0])){partial=true;continue;}
            if(matches.length!==1){partial=true;continue;}selected.push(matches[0]);
        }
        for(const item of selected)if(op.notify&&item.blob&&!item.read&&!item.associated) {
            const parsed=await mail.parse(await mail.store.getBlob(item.blob));
            if(item.mapiProperties?.[0x0029]?.value||parsed.headers?.has('disposition-notification-to')||parsed.headers?.has('return-receipt-to'))fail();
        }
        const additions=hard?[]:selected.filter(item=>!item.deletedAt);
        const cost=item=>item.recoverableBytes??((item.size||0)+Buffer.byteLength(JSON.stringify(item)));
        const box=current.get('mailboxes',auth.mailbox.id);
        if(!hard&&(deleted.length+additions.length>10000||[...deleted,...additions].reduce((sum,item)=>sum+cost(item),0)>Math.min(box.quotaBytes,1024*1024*1024)))fail(0x8007000e);
        const changes=[];let released=0;
        for(const item of selected) {
            const kind=item.deletedAt?'mapiDeletedMessages':item.associated?'mapiAssociatedMessages':'messages';
            changes.push({collection:kind,id:item.id,value:null});
            if(!hard)changes.push({collection:'mapiDeletedMessages',id:item.id,value:{...item,recoverableBytes:cost(item),deletedAt:new Date().toISOString()}});
            if(kind==='messages')released+=item.size||0;
        }
        if(released)changes.push({collection:'mailboxes',id:box.id,value:{...box,usedBytes:Math.max(0,box.usedBytes-released)}});
        return changes;
    });
    return partial;
}
module.exports={remove};
