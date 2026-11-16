'use strict';
const download=require('./mapi-fast-transfer'),upload=require('./mapi-fast-transfer-upload');
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI property copy unavailable'),{mapiCode:code});};
async function copy(mail,auth,source,destination,op,objects,parent,property) {
    if(!destination||destination.logon!==source.logon)fail(0x503);
    if(source.type!==destination.type||!['message','attachment'].includes(source.type)||!!source.associated!==!!destination.associated)fail();
    if(source===destination||(source.id&&source.id===destination.id)||(source.type==='attachment'&&source.parent===destination.parent&&source.number===destination.number))fail(0x80040604);
    if(op.flags&~2)fail(); // Moving properties needs source deletion/save semantics.
    if(source.failedStreamTags?.size||source.failedAttachments?.size)fail(0x80040109);
    const scope=mail.store.forMailbox(auth.mailbox.id),tags=download.tags(scope,source);
    const excluded=new Set(op.tags.map(tag=>tag>>>16));
    const include=op.id===0x67;
    let selected=include?op.tags:[...tags,...op.subobjects?[0x0e12000d,0x0e13000d]:[]].filter(tag=>!excluded.has(tag>>>16));
    if(op.flags&2) {
        const result=[],cache={};
        for(const tag of selected) {
            if([0x0e12,0x0e13].includes(tag>>>16))continue;
            if(await property(destination,tag,cache)===undefined)result.push(tag);
        }
        selected=result;
    }
    const original=source.type==='message'&&!source.associated&&(!source.dirty||source.receivedOnly)
        ?require('./mapi-message-record').get(scope,source):undefined;
    const pristine=![...destination.values||[]].some(([id])=>require('./mapi-message-content').MIME_IDS.has(id))&&
        !destination.streamValues?.size&&!destination.recipients?.size&&!destination.attachments?.size&&!destination.removedMetadata?.size;
    const local=source.type==='message'&&!source.associated&&pristine&&op.id===0x39&&op.subobjects&&!(op.flags&2)&&
        !scope.get('messages',destination.id)&&tags.every(tag=>selected.some(value=>value>>>16===tag>>>16));
    // Complete local copies share immutable encrypted attachment sources and
    // allocate fresh identities. They need no full binary FastTransfer buffer.
    let files,sourceSnapshot;
    if(local) {
        const before=scope.get('messages',source.id);
        sourceSnapshot={...source,revision:before?.revision};
        if(!source.dirty&&before?.revision!==source.revision)delete sourceSnapshot.attachments;
        files=await require('./mapi-attachments').load(mail,auth,sourceSnapshot);
        if(files.size>100)fail(0x8007000e);
        if(scope.get('messages',source.id)?.revision!==before?.revision)fail(0x80040109);
    }
    const snapshot=await download.source(mail,auth,source,{id:0x69,tags:local?selected.filter(tag=>tag>>>16!==0x0e13):selected,level:op.id===0x39&&!op.subobjects?1:0,flags:0,sendOptions:8},property);
    if(original&&scope.get('messages',source.id)?.revision!==original.revision)fail(0x80040109);
    const context={...await upload.configure(mail,auth,destination,{sourceOperation:2,flags:0},objects,parent),logon:source.logon};
    const bytes=Buffer.concat(snapshot.parts.map(part=>part.bytes));
    for(let offset=0;offset<bytes.length;offset+=32768)await upload.put(mail,auth,context,objects,bytes.subarray(offset,offset+32768));
    await upload.apply(mail,auth,destination);
    if(files) {
        destination.attachments=new Map([...files].map(([number,file])=>[number,{...file,
            identity:require('node:crypto').randomUUID(),messageId:destination.id,createdAt:new Date().toISOString(),
            values:new Map(file.values),streamValues:new Map(file.streamValues)}]));
        destination.nextAttachment=sourceSnapshot.nextAttachment;
    }
    // This same-provider hint is deliberately absent from cross-provider
    // FastTransfer. Ordinary CopyTo still carries the supported local value.
    if(selected.some(tag=>tag===0x674000fb)) {
        const value=await property(source,0x674000fb,{});
        if(value!==undefined&&!require('./mapi-message-properties').set(scope,destination,{tag:0x674000fb,value}))fail();
    }
    // A same-provider, complete, unedited copy retains transport headers and
    // exact MIME bytes. Any later content edit invalidates this hint; filtered
    // copies and NoOverwrite must always honor their actual staged values.
    delete destination.contentCopy;
    if(local&&original)destination.contentCopy={item:{...original},signature:require('./mapi-message-content').signature(destination)};
}
module.exports={copy};
