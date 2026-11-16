'use strict';
const { Writer } = require('./mapi-binary');
const { fid } = require('./mapi-identifiers');
const MAX_EVENTS = 256;
const folderParent = record => record.parent === '0' ? 'mapi_ipm' : record.parent;
function parentOf(scope,id) {
    const folder=scope.get('folders',id);
    return folder ? folderParent(folder) : id.startsWith('mapi_')&&id!=='mapi_root' ? 'mapi_root' : null;
}
function below(scope,id,root) {
    const seen=new Set();
    while(id&&!seen.has(id)&&seen.size<512) {
        if(id===root)return true;
        seen.add(id);
        id=parentOf(scope,id);
    }
    return false;
}
function prune(session,objects=session.objects) {
    return (session.notifications || []).filter(event => objects.get(event.handle)?.logon === event.logon);
}
function pending(session) { return prune(session).length > 0; }
function enqueue(session,handle,object,data,key) {
    const queue = session.notifications ||= [];
    if (key && queue.some(event => event.key===key)) return;
    if (queue.length >= MAX_EVENTS) { session.invalid=true;session.wake?.();return; }
    queue.push({handle,logon:object.logon,key,bytes:new Writer().u8(0x2a).u32(handle).u8(object.logon).bytes(data).finish()});
    session.wake?.();
}
function searchComplete(session,box,folder,objects=session.objects,view) {
    for(const [handle,object]of objects)if(object.type==='subscription'&&(object.notificationTypes&0x80)&&
        (object.wholeStore||(!object.message&&object.folder===fid(box,folder))))
        enqueue(session,handle,object,new Writer().u16(0x80).u64(fid(box,folder)).finish(),'search-complete:'+handle+':'+folder);
    if(!view)return;
    const {scope,items}=view,parent=parentOf(scope,folder);
    for(const [handle,object]of objects){
        if(object.type==='subscription'&&(object.notificationTypes&0x10)&&(object.wholeStore||(!object.message&&object.folder===fid(box,folder))))
            enqueue(session,handle,object,new Writer().u16(0x3010).u64(fid(box,folder)).u16(0).u32(items.length).u32(items.filter(item=>!item.read).length).finish(),'search-counts:'+handle+':'+folder);
        if(object.type==='table'&&!object.noNotifications&&!object.associated&&!object.rules&&!object.permissions&&
            (object.hierarchy?(object.folder===parent||(object.depth&&below(scope,parent,object.folder))):object.folder===folder))
            enqueue(session,handle,object,new Writer().u16(object.hierarchy?0x100:0x8100).u16(1).finish(),'table:'+handle);
    }
}
function cancelSearchComplete(session,folder) {
    session.notifications=(session.notifications||[]).filter(event=>event.key!=='search-complete:'+event.handle+':'+folder);
}
function eventData(box,kind,before,after,type,tags=[]) {
    const message = ['messages','mapiAssociatedMessages'].includes(kind), item = after || before;
    const folder = message ? item.folder : item.recordId;
    const w = new Writer().u16(type | (message ? 0x8000 : 0)).u64(fid(box,folder));
    if (message) w.u64(fid(box,item.recordId));
    if (!message && [4,8,0x20,0x40].includes(type)) w.u64(folderParent(item) ? fid(box,folderParent(item)) : 0n);
    if ([0x20,0x40].includes(type)) {
        w.u64(fid(box,message ? before.folder : before.recordId));
        if (message) w.u64(fid(box,before.recordId));
        else w.u64(folderParent(before) ? fid(box,folderParent(before)) : 0n);
    }
    // MS-OXCNOTIF 2.2.1.4.1.2 recommends TagCount=0 for ObjectModified.
    // Let modern clients invalidate the complete cached object; retain our
    // internal field diff for deciding which table views can use row updates.
    if(type===0x10)w.u16(0);
    else if(type===4){w.u16(tags.length);for(const tag of tags)w.u32(tag);}
    if (type===2) w.u32((item.read ? 1 : 0)|(item.hasAttachments ? 16 : 0)).u8(1).string('IPM.Note',true);
    return w.finish();
}
function tableChanged(session,handle,object){enqueue(session,handle,object,new Writer().u16(object.hierarchy?0x100:0x8100).u16(1).finish(),'table:'+handle);}
function tableRow(session,handle,object,id,data){
    const key='table-row:'+handle+':'+id;
    if(session.notifications?.some(event=>event.key==='table:'+handle))return;
    session.notifications=(session.notifications||[]).filter(event=>event.key!==key);
    enqueue(session,handle,object,data,key);
}
function change(mail,session,record,previous=[],contactRows) {
    if (session.endpoint!=='mail' || session.invalid) return;
    const box=mail.store.get('mailboxes',session.mailbox);
    if (!box?.enabled || box.owner!==session.owner) {session.invalid=true;session.wake?.();return;}
    for (const [index,change] of record.changes.entries()) {
        if (change.collection==='devices' && change.id===session.device &&
            (!change.value || change.value.revoked || change.value.wipe?.status==='pending')) {
            session.invalid=true;session.wake?.();return;
        }
        if (change.collection!=='mailbox_'+session.mailbox) continue;
        const before=previous[index], after=change.value, kind=(after || before)?.kind;
        if(kind==='mapiDeletedMessages') {
            const item=after||before;
            for(const [handle,object] of session.objects)if(object.type==='table'&&object.softDeletes&&!object.noNotifications&&
                object.folder===item.folder&&!!object.associated===!!item.associated)
                enqueue(session,handle,object,new Writer().u16(0x8100).u16(1).finish(),'table:'+handle);
            continue;
        }
        if (!['messages','folders','mapiAssociatedMessages'].includes(kind)) continue;
        const item=after || before,associated=kind==='mapiAssociatedMessages',message=kind==='messages'||associated;
        const folder = message ? item.folder : item.recordId;
        const oldFolder = before && (message ? before.folder : before.recordId);
        const type = !before ? 4 : !after ? 8
            : (message ? before.folder!==after.folder : folderParent(before)!==folderParent(after)) ? 0x20 : 0x10;
        const scope=mail.store.forMailbox(box.id),countFolders=new Set();
        const changedTags=kind==='messages'&&type===0x10?[...new Set([
            ...require('./mapi-message-labels').changedTags(scope,before,after),...require('./mapi-contacts').changedTags(scope,before,after)])]:[];
        if(message) {
            // Hierarchy rows cache folder counts even when the folder record
            // itself did not change. Invalidate their containing hierarchy.
            if(!before||!after||before.folder!==after.folder||(!associated&&!!before.read!==!!after.read))
                for(const id of [folder,oldFolder].filter(Boolean))countFolders.add(id);
            if(!associated)for(const search of scope.list('folders',f=>f.searchFolder&&f.searchCriteria)) {
                const criteria=search.searchCriteria;
                if([folder,oldFolder].filter(Boolean).some(id=>criteria.folders.some(root=>id===root||(criteria.recursive&&below(scope,id,root)))))
                    countFolders.add(search.id);
            }
        }
        const countParents=[...countFolders].map(id=>parentOf(scope,id)).filter(Boolean);
        for (const [handle,object] of session.objects) {
            if (object.type==='subscription') {
                const searchTarget=!object.wholeStore && !object.message && message && mail.store.forMailbox(box.id).list('folders',f=>f.searchFolder&&fid(box,f.id)===object.folder)[0];
                if(searchTarget && object.notificationTypes&0x10)
                    enqueue(session,handle,object,new Writer().u16(0x10).u64(object.folder).u16(0).finish(),'search-folder:'+handle);
                const matches=object.wholeStore ||
                    ((!object.message || fid(box,item.recordId)===object.message) &&
                     [folder,oldFolder].filter(Boolean).some(id => fid(box,id)===object.folder));
                if (!matches) continue;
                if (object.notificationTypes&type) enqueue(session,handle,object,eventData(box,kind,before,after,type,changedTags));
                if (message && !associated && !before && after && !after.draft && object.notificationTypes&2 &&
                    mail.store.forMailbox(box.id).get('folders',after.folder)?.type===2)
                    enqueue(session,handle,object,eventData(box,kind,before,after,2));
                if (message && !associated && !object.message && object.notificationTypes&0x10) {
                    for (const folderId of new Set([folder,oldFolder].filter(Boolean))) {
                        if (!object.wholeStore && object.folder!==fid(box,folderId)) continue;
                        const items=mail.store.forMailbox(box.id).list('messages',m=>m.folder===folderId);
                        const data=new Writer().u16(0x3010).u64(fid(box,folderId)).u16(0).u32(items.length).u32(items.filter(m=>!m.read).length).finish();
                        enqueue(session,handle,object,data);
                    }
                }
            }
            if (object.type==='table' && !object.softDeletes && !object.noNotifications && !object.attachmentTable && !object.rules && !object.permissions) {
                const parents=message ? object.hierarchy ? countParents : [folder,oldFolder] : [after && folderParent(after),before && folderParent(before)];
                const searchChanged=!associated && !object.associated && !object.hierarchy && mail.store.forMailbox(box.id).get('folders',object.folder)?.searchFolder && (message || folder===object.folder);
                const containsParent=object.hierarchy&&object.depth ? parents.some(id=>below(mail.store.forMailbox(box.id),id,object.folder)) : parents.includes(object.folder);
                if (searchChanged || ((object.hierarchy ? !message||countParents.length>0 : message&&!!object.associated===associated) && containsParent)) {
                    if(!searchChanged&&kind==='messages'&&type===0x10&&contactRows?.schedule(session,handle,object,before,after,changedTags))continue;
                    tableChanged(session,handle,object);
                }
            }
        }
    }
}
function prepare(session,objects,capacity) {
    const queue=prune(session,objects),bytes=[];
    let count=0;
    for (const event of queue) {
        if (event.bytes.length + (count+1<queue.length ? 3 : 0)>capacity) break;
        bytes.push(event.bytes);capacity-=event.bytes.length;count++;
    }
    if (count<queue.length && capacity>=3) bytes.push(new Writer().u8(0x6e).u16(0).finish());
    return {bytes,remaining:queue.slice(count)};
}
module.exports = { change,pending,prepare,prune,searchComplete,cancelSearchComplete,tableChanged,tableRow,MAX_EVENTS };
