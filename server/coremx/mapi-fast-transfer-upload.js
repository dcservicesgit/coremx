'use strict';
// Uploads stage immutable tokens on the owning object. Only SaveChanges publishes
// a complete, representable stream; releasing a context cannot hide truncation.
const crypto=require('node:crypto');
const {Reader,Writer}=require('./mapi-binary');
const composition=require('./mapi-compose'),metadata=require('./mapi-message-properties'),names=require('./mapi-names');
const spool=require('./mapi-spool');
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI FastTransfer upload unavailable'),{mapiCode:code});};
const MORE=Symbol('incomplete transfer atom'),LIMIT=2*1024*1024;
class Input extends Reader {take(size){if(size>this.bytes.length-this.offset)throw MORE;return super.take(size);}}
const MARKERS=new Set([0x40030003,0x40040003,0x40000003,0x400e0003]);
function token(r) {
    const tag=r.u32();if(MARKERS.has(tag))return {marker:tag};
    let type=tag&0xffff,id=tag>>>16,name;
    if(id>=0x8000) {
        const guid=r.take(16).toString('hex'),nameKind=r.u8();
        if(nameKind===0)name={nameKind,guid,lid:r.u32()};
        else if(nameKind===1) {
            const start=r.offset;while(r.u16())if(r.offset-start>254)fail(0x80070057);
            const value=new TextDecoder('utf-16le',{fatal:true,ignoreBOM:true}).decode(r.bytes.subarray(start,r.offset-2));
            name={nameKind,guid,name:guid==='8603020000000000c000000000000046'?value.toLowerCase():value};
        } else fail(0x80070057);
    }
    const multi=!!(type&0x1000),base=type&~0x1000;
    const scalar=()=>{
        if(base===2)return r.u16();if(base===3)return r.u32();if(base===11){const n=r.u16();if(n>1)fail(0x80070057);return !!n;}
        if(base===5){const value=r.f64();if(!Number.isFinite(value))fail(0x80070057);return value;}
        if([20,64].includes(base))return r.u64();if(base===72)return Buffer.from(r.take(16));
        if([30,31,258,0x84b0,0x84e4,0xfde9].includes(base)) {
            const length=r.u32();if(length>LIMIT)fail(0x8007000e);const bytes=r.take(length);
            if(base===258)return Buffer.from(bytes);
            const unicode=[31,0x84b0].includes(base),width=unicode?2:1;
            if(length<width||length%width||!bytes.subarray(-width).equals(Buffer.alloc(width)))fail(0x80070057);
            const value=new TextDecoder(unicode?'utf-16le':base===0xfde9?'utf-8':'windows-1252',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,-width));
            if(value.includes('\0'))fail(0x80070057);return value;
        }
        fail();
    };
    let value;
    if(multi){const count=r.u32();if(count>256)fail(0x8007000e);value=Array.from({length:count},scalar);}else value=scalar();
    if([0x84b0,0x84e4,0xfde9].includes(base))type=(multi?0x1000:0)|31;
    return {tag:id*65536+type,value,...name?{name}:{}};
}
function grammar(state,event) {
    const next={...state},marker=event.marker,id=event.tag>>>16;
    if(marker) {
        if(next.kind!=='message')fail();
        if(marker===0x40030003||marker===0x40000003) {
            if(next.child || (marker===0x40030003&&next.phase===2))fail(0x80070057);
            next.child=marker===0x40030003?'recipient':'attachment';next.phase=next.child==='recipient'?1:2;next.first=true;
        } else {
            if(next.child!==(marker===0x40040003?'recipient':'attachment')||next.first)fail(0x80070057);
            next.child=null;
        }
    } else if(id===0x4016) {
        if(next.kind!=='message'||next.child||(event.tag&0xffff)!==3||![0x0e12000d,0x0e13000d].includes(event.value))fail(0x80070057);
        const phase=event.value===0x0e12000d?1:2;if(phase<next.phase)fail(0x80070057);next.phase=phase;
    } else {
        if(id>=0x4000&&id<=0x403f&&id!==0x4008)fail();
        if(!next.child&&next.phase&&id!==0x4008)fail(0x80070057);
        if(next.child==='attachment'&&next.first&&event.tag!==0x0e210003)fail(0x80070057);
        next.first=false;
    }
    return next;
}
async function configure(mail,auth,object,op,objects,parent) {
    if(![1,2].includes(op.sourceOperation)||op.flags&~1||!['message','attachment'].includes(object.type))fail();
    if(object.type==='attachment') {
        if(op.flags)fail(0x80070057);
        await require('./mapi-attachments').writable(mail,auth,object,objects);
    } else if(!object.associated)await composition.prepare(mail,auth,object);
    else if(!object.writable)fail(0x80070005);
    if(object.upload?.failed||object.upload?.events.length||object.upload?.pending.length||object.upload?.binary)fail(0x80040109);
    const id=crypto.randomUUID();object.upload={id,events:[],pending:Buffer.alloc(0),total:0,grammar:{kind:object.type,phase:0,child:null}};
    return {type:'ftupload',parent,uploadId:id};
}
async function put(mail,auth,context,objects,bytes,extended=false) {
    if(context.type!=='ftupload'||!bytes.length)fail(0x80070057);
    const parent=objects.get(context.parent),previous=parent?.upload;
    if(!previous||previous.id!==context.uploadId||parent.logon!==context.logon)fail(0x8004010f);
    if(previous.failed)fail(0x80040109);
    if(previous.total+bytes.length>spool.MAX)fail(0x8007000e);
    const input=new Input(Buffer.concat([previous.pending,bytes])),events=[...previous.events];let state=previous.grammar,start=0;
    let binary=previous.binary;
    while(input.offset<input.bytes.length) {
        if(binary) {
            const count=Math.min(binary.length-binary.received,input.bytes.length-input.offset);
            const value=await spool.write(mail,auth,binary.value,binary.received+count,{position:binary.received,data:Buffer.from(input.take(count))});
            binary={...binary,value,received:binary.received+count};
            if(binary.received===binary.length) {
                const event={tag:0x37010102,value};state=grammar(state,event);events.push(event);binary=undefined;
                if(events.length>32768)fail(0x8007000e);
            }
            continue;
        }
        start=input.offset;let event;
        if(input.bytes.length-start>=8&&input.bytes.readUInt32LE(start)===0x37010102&&
            (state.child==='attachment'||state.kind==='attachment')) {
            const length=input.bytes.readUInt32LE(start+4);
            if(length>spool.LIMIT)throw Object.assign(new Error('MAPI attachment upload limit'),{mapiCode:0x8007000e,mapiPropertyTag:0x37010102});
            if(length>spool.THRESHOLD) {
                input.offset+=8;binary={length,received:0,value:Buffer.alloc(0)};continue;
            }
        }
        try{event=token(input);}catch(error){if(error===MORE){input.offset=start;break;}if(input.bytes.length-start>=4)error.mapiPropertyTag=input.bytes.readUInt32LE(start);throw error;}
        state=grammar(state,event);events.push(event);if(events.length>32768)fail(0x8007000e);
    }
    parent.upload={...previous,events,pending:Buffer.from(input.bytes.subarray(input.offset)),binary,total:previous.total+bytes.length,grammar:state};parent.dirty=true;
    // Completed tokens become visible on this handle in request order. They
    // remain uncommitted until the owning attachment/message is saved.
    if(!parent.upload.pending.length&&!state.child&&!binary)await apply(mail,auth,parent,true);
    const response=new Writer().u16(1);if(extended)response.u32(0).u32(0);else response.u16(0).u16(0);
    return response.u8(0).u16(bytes.length).finish();
}
const IDENTITY=new Set([0x0fff,0x0ffb,0x0ff6,0x0ff9,0x0ffe,0x0ff4,0x0ff7,0x0e05,0x0e08,0x0e09,0x0e1b,0x3007,0x3008]);
async function apply(mail,auth,object,continuing=false) {
    const upload=object.upload;if(!upload)return;
    if(upload.failed)fail(0x80040109);
    if(upload.pending.length||upload.grammar.child||upload.binary)fail(0x80070057);
    const scope=mail.store.forMailbox(auth.mailbox.id),events=upload.events;
    const namedEvents=events.filter(e=>e.name),ids=await names.ids(scope,namedEvents.map(e=>e.name),true);
    const remapped=new Map(namedEvents.map((e,i)=>[e,ids[i]]));
    let row,file;
    const set=(target,p)=>{
        const id=p.tag>>>16,type=p.tag&0xffff;
        if((id>=0x6600&&id<=0x67ff)||IDENTITY.has(id)||id===0x4008)return;
        // Display summaries are computed from the transferred recipient rows.
        if(target.type==='message'&&!target.associated&&[0x0e02,0x0e03,0x0e04].includes(id))return;
        if(target.type==='attachment') {
            if([0x0e20,0x0e21].includes(id))return;
            if(p.tag===0x37010102&&spool.is(p.value))require('./mapi-streams').set(target,p.tag,p.value);
            else if(!require('./mapi-attachments').set(target,p))fail();return;
        }
        if(target.embedded&&id===0x0e07)return;
        if(target.embedded) {if(require('./mapi-embedded').set(scope,target,[p]).length)fail();return;}
        if(target.associated) {if(require('./mapi-associated').set(scope,target,[p]).length)fail();return;}
        const contact=require('./mapi-pim').set(scope,target,p);
        if(id===0x001a)target.classRejected=contact===false||contact===undefined&&(![30,31].includes(type)||p.value!=='IPM.Note');
        if(contact!==undefined){if(!contact)fail();return;}
        if(([0x0037,0x003d,0x0e1d,0x1000].includes(id)&&[30,31].includes(type)) ||
            (id===0x001a&&[30,31].includes(type)&&p.value==='IPM.Note')||(id===0x1013&&type===258)||
            (id===0x0017&&type===3&&[0,1,2].includes(p.value))||(id===0x0036&&type===3&&[0,1,2,3].includes(p.value))) {
            target.values.set(id,p.value);for(const tag of target.streamValues?.keys()||[])if(tag>>>16===id)target.streamValues.delete(tag);
        } else if(id===0x0e07&&type===3) {
            if(p.value&0x80)fail();
            // The client may initialize read/unsent only before first save.
            if(!scope.get('messages',target.id))target.values.set(id,p.value&9);
        }
        else if(!metadata.set(scope,target,p,id===0x300b))fail();
    };
    const itemClass=events.find(event=>(event.tag>>>16)===0x001a);
    if(itemClass&&object.embedded) {
        if(require('./mapi-embedded').set(scope,object,[itemClass]).length)fail();
    }else if(itemClass&&!object.associated) {
        const accepted=require('./mapi-pim').set(scope,object,itemClass);
        object.classRejected=accepted===false||accepted===undefined&&(![30,31].includes(itemClass.tag&0xffff)||itemClass.value!=='IPM.Note');
    }
    for(const event of events) {
        if(event.marker===0x40030003){if(object.associated)fail();row=new Map();continue;}
        if(event.marker===0x40040003) {
            let email=row.get(0x39fe),kind=row.get(0x3002)||'SMTP';
            if(!email&&kind==='SMTP')email=row.get(0x3003);
            if(!email&&kind==='EX')email=mail.store.list('mailboxes',b=>b.enabled&&require('./mapi-rops').dn(b).toLowerCase()===String(row.get(0x3003)).toLowerCase())[0]?.email;
            const type=row.get(0x0c15);if(!email||![1,2,3].includes(type)||object.recipients.size>=100)fail();
            const id=object.recipients.size?Math.max(...object.recipients.keys())+1:0;
            object.recipients.set(id,{type,email:require('./mail').address(email),name:row.get(0x3001)||email});row=null;continue;
        }
        if(event.marker===0x40000003){if(object.associated)fail();await require('./mapi-attachments').load(mail,auth,object);file={type:'attachment',values:new Map([[0x3705,1]]),identity:crypto.randomUUID(),messageId:object.id,createdAt:new Date().toISOString()};continue;}
        if(event.marker===0x400e0003) {
            if(object.attachments.size>=100)fail(0x8007000e);
            const number=object.nextAttachment++;if(number>=0xffffffff)fail(0x8007000e);
            object.attachments.set(number,{...file,number});file=null;continue;
        }
        const p=event.name?{tag:remapped.get(event)*65536+(event.tag&0xffff),value:event.value}:event,id=p.tag>>>16;
        if(id===0x4016) {
            if(object.associated)fail();
            if(p.value===0x0e12000d)object.recipients=new Map();
            else {await require('./mapi-attachments').load(mail,auth,object);object.attachments=new Map();}
        } else if(row) {
            if(![0x3000,0x0c15,0x3001,0x3002,0x3003,0x39fe,0x0fff,0x300b,0x3a40].includes(id))fail();row.set(id,p.value);
        } else {
            try {if(file){if(id!==0x0e21)set(file,p);}else set(object,p);}
            catch(error){error.mapiPropertyTag=p.tag;throw error;}
        }
    }
    object.upload={...upload,events:[],pending:Buffer.alloc(0),total:continuing?upload.total:0,
        grammar:continuing?upload.grammar:{kind:object.type,phase:0,child:null}};
    if(events.length)object.dirty=true;
}
function failed(context,objects) {
    if(context?.type!=='ftupload')return;
    const parent=objects.get(context.parent);
    if(parent?.logon===context.logon&&parent.upload?.id===context.uploadId){parent.upload={...parent.upload,failed:true};require('./mapi-embedded').failed(objects,parent);}
}
module.exports={configure,put,apply,failed};
