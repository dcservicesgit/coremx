'use strict';
// Embedded calendar exceptions are attachment-owned transactions. They never
// become independent mailbox messages or receive transport submission semantics.
const crypto=require('node:crypto'),bag=require('./mapi-associated'),codec=require('./mapi-object-properties'),names=require('./mapi-names');
const {guid}=require('./mapi-binary');
const CLASS='IPM.OLE.CLASS.{00061055-0000-0000-C000-000000000046}',APPOINTMENT='0220060000000000c000000000000046';
const fail=(code=0x80040102)=>{throw Object.assign(new Error('Embedded calendar exception unavailable'),{mapiCode:code});};
const field=(scope,properties,lid,type=64)=>{const entry=Object.entries(properties).find(([id])=>{const n=names.names(scope,[+id])[0];return n?.nameKind===0&&n.guid===APPOINTMENT&&n.lid===lid;});if(entry&&entry[1].type!==type)fail(0x80070057);return entry&&codec.decode(entry[1]);};
const instant=value=>{if(typeof value!=='bigint'||value%10000n)fail(0x80070057);const ms=Number(value/10000n-11644473600000n);if(!Number.isSafeInteger(ms)||ms<0||ms>253402300799999)fail(0x80070057);return new Date(ms).toISOString();};
function root(scope,object,objects) {
 const attachment=objects.get(object.parent),parent=objects.get(attachment?.parent);
 if(attachment?.type!=='attachment'||attachment.logon!==object.logon||parent?.type!=='message'||parent.logon!==object.logon||parent.embedded||parent.associated)fail(0x8004010f);
 const record=require('./mapi-message-record').get(scope,parent);
 if(!record?.calendar?.rrule||!require('./mapi-calendar').record(scope,record))fail();
 return {attachment,parent,record};
}
function open(scope,attachment,objects,handle,flags) {
 const parent=objects.get(attachment.parent),record=parent&&require('./mapi-message-record').get(scope,parent);
 if(!parent||parent.logon!==attachment.logon||parent.embedded||parent.associated||!record?.calendar?.rrule||!require('./mapi-calendar').record(scope,record))fail();
 if(flags&&(!attachment.writable||!parent.writable||parent.softDeleted))fail(0x80070005);
 const previous=attachment.embeddedRecord;
 if(!previous&&flags!==2)fail(0x8004010f);
 const object=previous?bag.open(previous,!!flags):bag.create(record.folder);
 return {...object,associated:false,embedded:true,parent:handle,recipients:new Map((previous?.recipients||[]).map((row,id)=>[id,{...row,id}])),
  createdAt:previous?.createdAt||object.createdAt,embeddedModifiedAt:previous?.modifiedAt,inherited:{type:'message',id:parent.id,recordSnapshot:record,writable:false},writable:!!flags};
}
function set(scope,object,properties) {
 const problems=[];
 for(const [index,p]of properties.entries()) {
  const id=p.tag>>>16;
  const name=id>=0x8000?names.names(scope,[id])[0]:undefined,required=name?.guid===APPOINTMENT?new Map([[0x820d,64],[0x820e,64],[0x8228,64],[0x8206,11]]).get(name.lid):undefined;
  const supportedClass=(required===undefined||required===(p.tag&0xffff))&&(id!==0x001a||[30,31].includes(p.tag&0xffff)&&[CLASS,'IPM.Note','IPM.Appointment'].includes(p.value));
  const result=supportedClass?bag.set(scope,object,[p]):[{code:0x80040102}];
  object.embeddedRejected=new Set(object.embeddedRejected);
  if(result.length){object.embeddedRejected.add(id);problems.push({index,tag:p.tag,code:result[0].code});}
  else object.embeddedRejected.delete(id);
  if(id===0x001a)object.classRejected=!supportedClass;
 }
 return problems;
}
function property(scope,box,object,tag) {
 const id=tag>>>16,type=tag&0xffff;
 if([0x0fff,0x0e09,0x6748,0x6749,0x674a,0x674d,0x65e0,0x65e1,0x67a4].includes(id))return {value:undefined};
 if([0x65e2,0x65e3].includes(id)) {
  if(type!==258||!object.revision)return {value:undefined};
  const count=Buffer.alloc(6);count.writeUIntBE(object.revision,0,6);const xid=Buffer.concat([guid(object.id),count]);
  return {value:id===0x65e2?xid:Buffer.concat([Buffer.from([xid.length]),xid])};
 }
 if(id===0x0e07)return {value:type===3?1:undefined};
 if(id===0x0e1b)return {value:type===11?false:undefined};
 if(id===0x0ff7)return {value:type===3?(object.writable?1:0):undefined};
 if(id===0x300b)return {value:type===258?object.values.get(id)||crypto.createHash('sha256').update(box.id+'\0'+object.id).digest():undefined};
 if([0x3007,0x3008].includes(id)) {
  const at=id===0x3008?object.embeddedModifiedAt||object.createdAt:object.createdAt;
  return {value:type===64?(BigInt(Date.parse(at))+11644473600000n)*10000n:undefined};
 }
 if(object.deletedProperties?.has(id))return {value:undefined};
 if([0x1000,0x1009,0x1013,0x1016,0x0e1f].includes(id)) {
  const override=[...object.values].find(([key])=>{const name=names.names(scope,[key])[0];return name?.guid===APPOINTMENT&&name.lid===0x8206;});
  if(override?.[1]!==true)return;
  if(!object.values.has(id)&&![...object.streamValues?.keys()||[]].some(key=>key>>>16===id))return {value:id===0x1000&&[30,31].includes(type)?'':undefined};
 }
 const streamed=[...object.streamValues?.keys()||[]].some(key=>key>>>16===id);
 if(object.values.has(id)||streamed||[0x0ffe,0x0ff4,0x0ff9,0x0ffb,0x674e,0x0e08].includes(id))return {value:bag.property(scope,box,object,tag,{associatedRecord:{id:object.id,folder:object.folder,properties:{}}})};
 return undefined; // Unchanged exception fields inherit the enclosing series.
}
function serialize(object) {
 const properties=Object.fromEntries([...object.values].map(([id,value])=>[id,codec.encode({tag:id*65536+object.propertyTypes.get(id),value})]));
 for(const [tag]of object.streamValues||[])properties[tag>>>16]=codec.encode({tag,value:require('./mapi-streams').value(object,tag)});
 if(Object.values(properties).some(v=>!v)||Object.keys(properties).length>256)fail(0x80070057);
 if(Buffer.byteLength(JSON.stringify(properties))>128*1024)fail(0x8007000e);return properties;
}
function validate(scope,record,event) {
 const p=record.properties;
 if(codec.decode(p[0x001a]||{})!==CLASS)fail();
 const instance=instant(field(scope,p,0x8228)),start=instant(field(scope,p,0x820d)),end=instant(field(scope,p,0x820e));
 if(Date.parse(end)<=Date.parse(start)||!require('./calendar-codec').hasInstance({...event,exceptions:[],ics:undefined},instance))fail(0x80070057);
 return {instance,start,end};
}
async function save(mail,auth,object,objects,force) {
 const scope=mail.store.forMailbox(auth.mailbox.id);
 if(!object.writable)fail(0x80070005);
 if(object.classRejected||object.embeddedRejected?.size||object.failedStreamTags?.size||object.attachments?.size)fail();
 const {attachment,parent,record}=root(scope,object,objects);
 await require('./mapi-attachments').writable(mail,auth,attachment,objects);
 if(!force&&attachment.embeddedRecord?.revision!==object.revision)fail(0x80040109);
 const box=scope.get('mailboxes',scope.mailbox);
 if([...object.recipients?.values()||[]].some(row=>row.email!==box.email||row.type!==1))fail();
 const next={id:object.id,folder:record.folder,revision:(attachment.embeddedRecord?.revision||0)+1,createdAt:object.createdAt,modifiedAt:new Date().toISOString(),
  properties:serialize(object),recipients:[...object.recipients?.values()||[]].map((row,id)=>({...row,id})),deletedProperties:[...object.deletedProperties||[]]};
 if(next.revision>0xffffffffffff)fail(0x8007000e);
 if(field(scope,next.properties,0x8206,11)===true&&![0x1000,0x1009,0x1013].some(id=>next.properties[id]))fail(0x80070057);
 // A blank Note/Appointment can be initialized within the attachment. The
 // enclosing calendar save always requires the complete exception class.
 if(codec.decode(next.properties[0x001a]||{})===CLASS)validate(scope,next,record.calendar);
 attachment.embeddedRecord=next;attachment.values.set(0x3705,5);attachment.calendarException=true;attachment.dirty=true;
 object.revision=next.revision;object.embeddedModifiedAt=next.modifiedAt;object.dirty=false;attachment.failedEmbedded=false;
 parent.failedAttachments=new Set(parent.failedAttachments);if(!attachment.failedStreamTags?.size)parent.failedAttachments.delete(attachment.number);
}
function retained(scope,object,event,previous) {
 const files=object.attachments?[...object.attachments.values()]:load(previous);
 const result=files.map(file=>{
  if(file.streamValues?.size||file.values.has(0x3701)||file.values.get(0x3705)!==5||file.values.get(0x7ffe)!==true||!(file.values.get(0x7ffd)&2)||!file.embeddedRecord)fail();
  const exception=validate(scope,file.embeddedRecord,event);
  if(!event.exceptions?.some(e=>e.instance===exception.instance&&e.deleted))fail();
  const properties=Object.fromEntries([...file.values].map(([id,value])=>[id,codec.encode({tag:id*65536+([0x7ffe,0x7fff].includes(id)?11:[0x7ffb,0x7ffc,0x7ff9].includes(id)?64:typeof value==='string'?31:Buffer.isBuffer(value)?258:3),value})]));
  if(Object.values(properties).some(p=>!p))fail(0x80070057);
  return {number:file.number,identity:file.identity,createdAt:file.createdAt,properties,embeddedRecord:file.embeddedRecord};
 });
 const size=Buffer.byteLength(JSON.stringify(result));
 if(result.length>100||size>128*1024||scope.list('messages',m=>m.id!==object.id).reduce((sum,m)=>sum+Buffer.byteLength(JSON.stringify(m.calendarAttachments||[])),size)>16*1024*1024)fail(0x8007000e);
 return result;
}
function load(record) {
 return (record?.calendarAttachments||[]).map(file=>({...file,messageId:record.id,calendarException:true,
  values:new Map(Object.entries(file.properties).map(([id,p])=>[+id,codec.decode(p)]))}));
}
function failed(objects,object) {
 if(!object?.embedded)return;const file=objects.get(object.parent),parent=objects.get(file?.parent);
 if(file?.type==='attachment'&&file.logon===object.logon&&parent?.type==='message'&&parent.logon===object.logon) {
  file.failedEmbedded=true;parent.failedAttachments=new Set(parent.failedAttachments);parent.failedAttachments.add(file.number);
 }
}
module.exports={CLASS,open,set,property,save,retained,load,root,failed};
