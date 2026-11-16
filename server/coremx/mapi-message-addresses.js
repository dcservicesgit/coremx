'use strict';
const { Writer }=require('./mapi-binary');
const fail=()=>{throw Object.assign(new Error('MAPI recipient data exceeds wire bounds'),{mapiCode:0x80040305});};
function list(field) {
    const result=[];
    function add(items,depth=0) {
        if(depth>16)fail();
        for(const item of items||[]) {
            if(item.group)add(item.group,depth+1);
            else if(item.address)result.push({email:item.address,name:item.name||item.address});
            if(result.length>65535)fail();
        }
    }
    add(field?.value);return result;
}
async function parsed(mail,box,object,cache={}) {
    if(cache.parsed)return cache.parsed;
    const item=require('./mapi-message-record').get(mail.store.forMailbox(box.id),object);
    if(!item?.blob)return {};
    return cache.parsed=await mail.parse(await mail.store.getBlob(item.blob));
}
async function recipients(mail,box,object,cache={}) {
    if(object.associated)return [];
    if(object.recipients)return [...object.recipients].map(([id,item])=>({...item,id,name:item.name||item.email})).sort((a,b)=>a.id-b.id);
    const item=require('./mapi-message-record').get(mail.store.forMailbox(box.id),object);
    if(item?.calendar&&item.calendarOrganizerRecipients?.length)return item.calendarOrganizerRecipients.map((row,id)=>({...row,id,name:row.name||row.email}));
    const mime=await parsed(mail,box,object,cache),result=[];
    for(const [field,type] of [['to',1],['cc',2],['bcc',3]])for(const item of list(mime[field]))result.push({...item,type,id:result.length});
    if(result.length>65535)fail();return result;
}
function recipientRow(item,read=false) {
    // SMTP + Unicode + email + display name. No TNEF capability is advertised.
    const row=new Writer().u16(0x031b).string(item.email,true).string(item.name||item.email,true).u16(0).u8(0).finish();
    if(row.length>65535)fail();
    const w=new Writer();if(read)w.u32(item.id);
    return w.u8(item.type).u16(1200).u16(0).u16(row.length).bytes(row).finish();
}
function page(items,start,budget,read=false) {
    const rows=[];let used=1;
    for(const item of items) {
        if(item.id<start)continue;
        const row=recipientRow(item,read);
        // Return the first required row even when it does not fit: the caller's
        // existing BufferTooSmall path rolls back and requests a larger buffer.
        if(rows.length&&(used+row.length>budget||rows.length>=100))break;
        rows.push(row);used+=row.length;
        if(used>budget)break;
    }
    return new Writer().u8(rows.length).bytes(Buffer.concat(rows)).finish();
}
function oneOff(item) {
    // Intel-order MAPIDefS.h words: MAPI_ONE_OFF_UNICODE (0x8000) and
    // MAPI_ONE_OFF_NO_RICH_INFO (0x0001), not the diagram's bit masks.
    return new Writer().u32(0).bytes(Buffer.from('812b1fa4bea310199d6e00dd010f5402','hex')).u16(0).u16(0x8001)
        .string(item.name||item.email,true).string('SMTP',true).string(item.email,true).finish();
}
const SENDER={0x0c1a:'name',0x0c1e:'type',0x0c1f:'email',0x5d01:'email',0x0c19:'entry',0x0c1d:'key'},
    REPRESENTING={0x0042:'name',0x0064:'type',0x0065:'email',0x5d02:'email',0x0041:'entry',0x003b:'key'},
    DISPLAY={0x0e04:'to',0x0e03:'cc',0x0e02:'bcc'};
async function property(mail,box,object,tag,cache) {
    const id=tag>>>16,type=tag&0xffff,field=SENDER[id]||REPRESENTING[id];
    if(!field&&!DISPLAY[id])return undefined;
    if(!(['entry','key'].includes(field) ? type===258 : [30,31].includes(type)))return undefined;
    if(DISPLAY[id]&&object.recipients) {
        const recipientType={to:1,cc:2,bcc:3}[DISPLAY[id]];
        return [...object.recipients.values()].filter(item=>item.type===recipientType).map(item=>item.name||item.email).join('; ');
    }
    const mime=await parsed(mail,box,object,cache);
    if(DISPLAY[id])return list(mime[DISPLAY[id]]).map(item=>item.name).join('; ');
    const from=list(mime.from)[0],sender=list(mime.sender||mime.headers?.get('sender'))[0]||from,item=SENDER[id] ? sender : from;
    if(!item)return undefined;
    if(field==='entry')return oneOff(item);
    if(field==='key')return Buffer.from('SMTP:'+item.email.toUpperCase()+'\0','utf8');
    return {name:item.name,type:'SMTP',email:item.email}[field];
}
module.exports={recipients,page,property,oneOff,list};
