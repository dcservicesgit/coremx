'use strict';
const {Writer,ansi}=require('./mapi-binary');
const names=require('./mapi-names'),addresses=require('./mapi-message-addresses'),attachments=require('./mapi-attachments');
const messageProperties=require('./mapi-message-properties');
const spool=require('./mapi-spool');
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI FastTransfer unavailable'),{mapiCode:code});};
const MESSAGE_TAGS=[0x001a001f,0x300b0102,0x00170003,0x00360003,0x0037001f,0x003d001f,0x0e1d001f,0x0e070003,0x0e080003,
    0x0e1b000b,0x0e04001f,0x0e03001f,0x0e02001f,0x0c1a001f,0x0c1e001f,0x0c1f001f,0x0c190102,0x0c1d0102,
    0x0042001f,0x0064001f,0x0065001f,0x00410102,0x003b0102,0x5d01001f,0x5d02001f,0x1035001f,
    0x0e060040,0x00390040,0x30070040,0x30080040,0x1000001f,0x10130102,0x10160003,0x3fde0003];
const ATTACHMENT_TAGS=[0x0e210003,0x37050003,0x370a0102,0x3704001f,0x3707001f,0x370e001f,0x3712001f,0x370b0003,
    0x37140003,0x7ffe000b,0x7fff000b,0x7ffa0003,0x7ffd0003,0x3703001f,0x30070040,0x30080040,0x37010102];
const internal=tag=>(tag>>>16)===0x0e05||((tag>>>16)>=0x6600&&(tag>>>16)<=0x67ff)||require('./mapi-change-tracking').PROVIDER.has(tag>>>16);
class Builder {
    constructor(scope,options) {
        this.options=options;this.parts=[];this.size=0;
        const entries=scope.list('mapiNamedProperties'),ids=entries.map(entry=>entry.propertyId);
        this.names=new Map(names.names(scope,ids).map((name,i)=>[ids[i],name]));
    }
    add(bytes,variable=false) {
        if(!bytes.length)return;
        this.size+=bytes.length;
        if(this.size>spool.MAX||this.parts.length>=32768)fail(0x8007000e);
        this.parts.push({bytes,variable});
    }
    marker(tag){this.add(new Writer().u32(tag).finish());}
    property(tag,value) {
        const original=tag&0xffff,multi=!!(original&0x1000),base=original&0xfff;
        let type=base;
        if([30,31].includes(base))type=this.options&2 ? 0x84b0 : this.options&9 ? 31 : 30;
        const header=new Writer().u16(type|(multi?0x1000:0)).u16(tag>>>16);
        if((tag>>>16)>=0x8000) {
            const name=this.names.get(tag>>>16);if(!name)fail(0x80070057);
            header.bytes(Buffer.from(name.guid,'hex')).u8(name.nameKind);
            if(name.nameKind===0)header.u32(name.lid);else header.string(name.name,true);
        }
        this.add(header.finish());
        const scalar=entry=>{
            const w=new Writer();
            if([30,31,251,258].includes(base)) {
                const bytes=[30,31].includes(base) ? (type===30 ? ansi(String(entry)+'\0') : Buffer.from(String(entry)+'\0','utf16le')) : Buffer.from(entry);
                // FastTransfer counts are DWORDs; fixed atoms cannot be split.
                this.add(w.u32(bytes.length).finish());this.add(bytes,true);return;
            }
            if(base===2)w.u16(entry);else if(base===3)w.u32(entry);else if(base===5&&Number.isFinite(entry))w.f64(entry);else if(base===11)w.u16(entry?1:0);
            else if([20,64].includes(base))w.u64(entry);else if(base===72)w.bytes(entry);else fail();
            this.add(w.finish());
        };
        if(multi){if(!Array.isArray(value)||value.length>256)fail(0x80070057);this.add(new Writer().u32(value.length).finish());value.forEach(scalar);}
        else scalar(value);
    }
}
async function source(mail,auth,object,op,property) {
    if(!['message','attachment'].includes(object.type))fail();
    if(object.failedStreamTags?.size||object.failedAttachments?.size)fail(0x80040109);
    const options=op.sendOptions;
    if(options&~0x6f || ((options&3)===3&&(options&4)))fail(0x80070057);
    const allowedFlags=op.id===0x4d ? 0x260f : 0xf;
    if((op.flags&~allowedFlags) || ((op.flags&1)&&object.type==='attachment'))fail(0x80070057);
    const scope=mail.store.forMailbox(auth.mailbox.id),kind=object.softDeleted?'mapiDeletedMessages':object.associated?'mapiAssociatedMessages':'messages';
    const before=object.type==='message'?scope.get(kind,object.id):null;
    if(object.type==='message'&&object.revision!==undefined&&!before&&!object.embedded)fail(0x8004010f);
    if(object.type==='message'&&!before&&!object.values)fail(0x8004010f);
    if(object.type==='message'&&object.dirty&&before&&object.revision!==before.revision)fail(0x80040109);
    const builder=new Builder(scope,options),cache={},selected=new Set(op.tags.map(tag=>tag>>>16));
    const include=tag=>!internal(tag)&&(op.id===0x69 ? selected.has(tag>>>16) : !selected.has(tag>>>16));
    const write=async(target,tags,filter=true)=>{
        for(const tag of new Map(tags.map(tag=>[tag>>>16,tag])).values()) {
            if(internal(tag)||(filter&&!include(tag)))continue;
            const value=await property(target,tag,cache);
            if(tag===0x10130102&&target.type==='message'&&!target.associated&&!require('./mapi-pim').active(scope,target)&&!target.values?.has(0x1013)&&!target.streamValues?.has(tag)&&!cache.parsed?.html)continue;
            if(value!==undefined)builder.property(tag,value);
        }
    };
    const requested=tags=>{
        const known=new Map(tags.map(tag=>[tag>>>16,tag]));
        return op.id===0x69?op.tags.map(tag=>known.get(tag>>>16)??tag):tags;
    };
    if(object.type==='attachment')await write(object,requested(ATTACHMENT_TAGS));
    else {
        const extra=object.associated ? [...(object.propertyTypes||[])].map(([id,type])=>id*65536+type) : messageProperties.tags(scope,object);
        const tags=requested([...MESSAGE_TAGS,...extra,...(object.streamValues?.keys()||[])]);
        await write(object,tags);
        if(!op.level) {
            if(include(0x0e12000d)) {
                builder.property(0x40160003,0x0e12000d);
                for(const recipient of await addresses.recipients(mail,auth.mailbox,object,cache)) {
                    builder.marker(0x40030003);
                    builder.property(0x30000003,recipient.id);builder.property(0x0c150003,recipient.type);
                    builder.property(0x3001001f,recipient.name||recipient.email);builder.property(0x3002001f,'SMTP');
                    builder.property(0x3003001f,recipient.email);builder.property(0x39fe001f,recipient.email);
                    builder.property(0x0fff0102,addresses.oneOff(recipient));builder.property(0x3a40000b,false);
                    builder.marker(0x40040003);
                }
            }
            if(include(0x0e13000d)) {
                builder.property(0x40160003,0x0e13000d);
                if(!object.associated) {
                    // A local snapshot avoids changing the source handle merely to enumerate files.
                    const snapshot={...object,revision:before?.revision};
                    if(!object.dirty&&before?.revision!==object.revision)delete snapshot.attachments;
                    for(const file of (await attachments.load(mail,auth,snapshot)).values()) {
                        builder.marker(0x40000003);builder.property(0x0e210003,file.number);
                        await write({...file,type:'attachment'},ATTACHMENT_TAGS.filter(tag=>tag!==0x0e210003),false);
                        builder.marker(0x400e0003);
                    }
                }
            }
        }
        if(scope.get(kind,object.id)?.revision!==before?.revision)fail(0x80040109);
    }
    return context(mail,auth,builder);
}
async function context(mail,auth,builder) {
    const result={type:'ftdownload',parts:builder.parts,part:0,offset:0,totalBytes:builder.size,sentBytes:0};
    if(builder.size>spool.THRESHOLD) {
        const bytes=Buffer.concat(builder.parts.map(part=>part.bytes));
        result.spool=await spool.write(mail,auth,bytes,bytes.length,undefined,spool.MAX);
        result.parts=builder.parts.map(part=>({length:part.bytes.length,variable:part.variable}));
    }
    return result;
}
async function data(mail,auth,context) {
    return context.spool?spool.range(mail,auth,context.spool,0,context.totalBytes):Buffer.concat(context.parts.map(part=>part.bytes));
}
async function read(context,requested,budget,mail,auth) {
    if(context.type!=='ftdownload')fail(0x80070057);
    if(!requested)fail(0x80070057);
    const limit=Math.min(requested,32768,Math.max(0,budget)),chunks=[],start=context.sentBytes;let used=0;
    while(context.part<context.parts.length) {
        const part=context.parts[context.part],length=part.length??part.bytes.length,remaining=length-context.offset,space=limit-used;
        if(!space||(!part.variable&&remaining>space))break;
        const size=Math.min(remaining,space);if(!context.spool)chunks.push(part.bytes.subarray(context.offset,context.offset+size));
        context.offset+=size;used+=size;context.sentBytes+=size;
        if(context.offset===length){context.part++;context.offset=0;}
    }
    const bytes=context.spool?await spool.range(mail,auth,context.spool,start,used):Buffer.concat(chunks);
    const done=context.part===context.parts.length;
    if(done){context.parts=[];context.part=0;context.offset=0;delete context.spool;}
    return new Writer().u16(done?3:used?1:2).u16(0).u16(0).u8(0).u16(used).bytes(bytes).finish();
}
function tags(scope,object) {
    return object.type==='attachment'?ATTACHMENT_TAGS:[...MESSAGE_TAGS,...(object.associated
        ?[...(object.propertyTypes||[])].map(([id,type])=>id*65536+type):messageProperties.tags(scope,object)),...(object.streamValues?.keys()||[])];
}
module.exports={source,read,tags,data,Builder,context};
