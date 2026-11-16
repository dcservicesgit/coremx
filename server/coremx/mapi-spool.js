'use strict';
// Immutable chunk references keep Execute rollback/replay independent of later
// writes. Payloads use the existing encrypted blob store, including local S3;
// only bounded descriptors live in a MAPI context. Upload leases protect chunks
// until the handle is released or ordinary upload expiry/maintenance runs.
const crypto=require('node:crypto');
const CHUNK=64*1024,THRESHOLD=128*1024,LIMIT=23*1024*1024,MAX=32*1024*1024;
const is=value=>value?.mapiSpool===true;
const length=value=>is(value)?value.size:value.length;
const fail=(code=0x8007000e)=>{throw Object.assign(new Error('MAPI encrypted staging unavailable'),{mapiCode:code});};
function check(auth,value) {
    if(!is(value)||value.mailbox!==auth.mailbox.id||typeof value.id!=='string'||!Number.isSafeInteger(value.size)||value.size<0||value.size>MAX||
        !Array.isArray(value.chunks)||value.chunks.length>Math.ceil(MAX/CHUNK))fail(0x80070005);
}
async function range(mail,auth,value,start,count) {
    if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(count)||count<0||count>MAX)fail(0x80070057);
    if(!is(value))return value.subarray(start,start+count);
    check(auth,value);
    const end=Math.min(value.size,start+count),result=Buffer.alloc(Math.max(0,end-start));
    for(let index=Math.floor(start/CHUNK);index*CHUNK<end;index++) {
        const chunk=value.chunks[index];if(!chunk)continue;
        const bytes=await mail.store.getBlob(chunk.blob);
        if(bytes.length!==chunk.size||chunk.size>CHUNK)fail(0x8004011b);
        const from=Math.max(start,index*CHUNK),to=Math.min(end,index*CHUNK+bytes.length);
        if(to>from)bytes.copy(result,from-start,from-index*CHUNK,to-index*CHUNK);
    }
    return result;
}
async function write(mail,auth,previous,size,patch,limit=LIMIT) {
    if(!Number.isSafeInteger(limit)||limit>MAX||!Number.isSafeInteger(size)||size<0||size>limit)fail(0x80040305);
    if(patch&&(!Number.isSafeInteger(patch.position)||patch.position<0||!Buffer.isBuffer(patch.data)||patch.position+patch.data.length>size))fail(0x80070057);
    if(is(previous))check(auth,previous);
    const scope=mail.store.forMailbox(auth.mailbox.id),id=is(previous)?previous.id:crypto.randomUUID(),now=Date.now();
    const chunks=is(previous)?previous.chunks.slice(0,Math.ceil(size/CHUNK)):[];
    const changed=new Set();
    if(!is(previous))for(let i=0;i<Math.min(previous.length,size);i+=CHUNK)changed.add(Math.floor(i/CHUNK));
    if(patch?.data.length)for(let i=Math.floor(patch.position/CHUNK);i*CHUNK<patch.position+patch.data.length;i++)changed.add(i);
    // A shrink must erase the removed tail before a later extension can expose it.
    if(size<length(previous)&&size%CHUNK)changed.add(Math.floor(size/CHUNK));
    await scope.transaction('mapi-spool:'+crypto.randomUUID(),async store=>{
        const others=store.list('uploads',item=>item.id!==id&&item.expires>now);
        if(others.length>=64||others.reduce((sum,item)=>sum+item.size,0)+size>64*1024*1024)fail();
        for(const index of changed) {
            const start=index*CHUNK,end=Math.min(size,start+CHUNK);if(end<=start)continue;
            const bytes=Buffer.alloc(end-start),old=await range(mail,auth,previous,start,Math.min(bytes.length,Math.max(0,length(previous)-start)));
            old.copy(bytes);
            if(patch) {
                const from=Math.max(start,patch.position),to=Math.min(end,patch.position+patch.data.length);
                if(to>from)patch.data.copy(bytes,from-start,from-patch.position,to-patch.position);
            }
            chunks[index]={blob:await mail.store.putBlob(bytes),size:bytes.length};
        }
        chunks.length=Math.ceil(size/CHUNK);
        return [{collection:'uploads',id,value:{mapiSpool:true,mapiContext:mail.store.context.getStore()?.mapiSession,
            chunks,size,expires:now+3600000,filename:'MAPI staged attachment',contentType:'application/octet-stream'}}];
    });
    return {mapiSpool:true,mailbox:auth.mailbox.id,id,size,chunks};
}
async function cleanup(mail,auth,session) {
    const live=new Set(),seen=new Set();
    const visit=value=>{
        if(!value||typeof value!=='object'||seen.has(value))return;seen.add(value);
        if(is(value)){live.add(value.id);return;}
        if(value instanceof Map){for(const child of value.values())visit(child);}
        else if(!Buffer.isBuffer(value))for(const child of Object.values(value))visit(child);
    };
    visit(session.objects);
    const scope=mail.store.forMailbox(auth.mailbox.id),orphaned=scope.list('uploads',item=>item.mapiSpool&&item.mapiContext===session.id&&!live.has(item.id));
    if(orphaned.length)await scope.transaction('mapi-spool-release:'+crypto.randomUUID(),()=>orphaned.map(item=>({collection:'uploads',id:item.id,value:null})));
}
module.exports={is,length,range,write,cleanup,CHUNK,THRESHOLD,LIMIT,MAX};
