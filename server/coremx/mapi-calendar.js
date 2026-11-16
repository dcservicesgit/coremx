'use strict';
// Appointment properties project onto the canonical Calendar/ActiveSync event.
// Unsupported meeting/recurrence writes never become acknowledged partial saves.
const crypto=require('node:crypto'),metadata=require('./mapi-message-properties'),binary=require('./mapi-calendar-binary');
const recurrence=require('./mapi-calendar-recurrence');
const codec=require('./calendar-codec'),rtf=require('./mapi-rtf'),objects=require('./mapi-object-properties');
const APPOINTMENT='0220060000000000c000000000000046',COMMON='0820060000000000c000000000000046',MEETING='90dad86e0b451b1098da00aa003f1305';
const fields=new Map([
 [APPOINTMENT,new Map([[0x820d,['start',64]],[0x820e,['end',64]],[0x8208,['location',31]],
  [0x8205,['busy',3]],[0x8215,['allDay',11]],[0x8213,['duration',3]],[0x8217,['meetingStatus',3]],
  [0x8223,['recurring',11]],[0x8216,['recurrence',258]],[0x8233,['legacyZone',258]],
  [0x825e,['startZone',258]],[0x825f,['endZone',258]],[0x8260,['recurZone',258]],[0x8234,['zoneName',31]]])],
 [COMMON,new Map([[0x8516,['start',64]],[0x8517,['end',64]],[0x8503,['reminderSet',11]],
  [0x8501,['reminder',3]],[0x8502,['reminderTime',64]]])],
 [MEETING,new Map([[3,['globalId',258]],[0x23,['cleanId',258]]])]
]);
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI calendar unavailable'),{mapiCode:code});};
const stamp=date=>(BigInt(Date.parse(date))+11644473600000n)*10000n;
function date(filetime) {
 if(typeof filetime!=='bigint'||filetime%10000n)fail(0x80070057);
 const ms=Number(filetime/10000n-11644473600000n);
 if(!Number.isSafeInteger(ms)||ms<0||ms>253402300799999)fail(0x80070057);return new Date(ms).toISOString();
}
function calendarFolder(scope,id) {const f=scope.get('folders',id);return !!f&&(f.containerClass?f.containerClass==='IPF.Appointment':f.type===8);}
function record(scope,item) {return !!item&&!item.blob&&(item.mapiClass==='IPM.Appointment'||!item.mapiClass&&!!item.calendar&&calendarFolder(scope,item.folder));}
function active(scope,object) {return object.type==='message'&&!object.associated&&(object.values?.get(0x001a)==='IPM.Appointment'||record(scope,require('./mapi-message-record').get(scope,object)));}
const regular=new Map([[0x001a,['class',31]],[0x0037,['subject',31]],[0x0e1d,['subject',31]],[0x3001,['subject',31]],
 [0x003d,['prefix',31]],[0x1000,['body',31]],[0x1009,['rtf',258]],[0x1013,['html',258]],
 [0x0036,['sensitivity',3]],[0x3fde,['codepage',3]],[0x1016,['nativeBody',3]],[0x0e1f,['rtfInSync',11]],[0x0c1f,['sender',31]]]);
function description(scope,id) {
 let field=regular.get(id);
 if(id>=0x8000){const name=require('./mapi-names').names(scope,[id])[0];if(name?.nameKind===0)field=fields.get(name.guid)?.get(name.lid);}
 if(id===require('./mapi-message-labels').categoryId(scope))field=['categories',0x101f];
 return field?{field:field[0],type:field[1]}:undefined;
}
function eventOf(scope,object) {return require('./mapi-message-record').get(scope,object)?.calendar||{};}
function read(scope,object,tag) {
 if(!active(scope,object))return;const id=tag>>>16,type=tag&0xffff,d=description(scope,id);if(!d)return;
 if(type!==d.type&&!([30,31].includes(type)&&d.type===31)&&!(type===0x101e&&d.type===0x101f))return {value:undefined};
 const e=eventOf(scope,object),item=require('./mapi-message-record').get(scope,object);
 if(object.calendarChanged?.has(id))return {value:object.values.get(id)};
 const streamed=require('./mapi-streams').value(object,tag);if(streamed!==undefined)return {value:streamed};
 let result;
 switch(d.field) {
 case 'class':result='IPM.Appointment';break;
 case 'prefix':result='';break;
 case 'start':case 'end':result=e[d.field]?stamp(e[d.field]):undefined;break;
 case 'subject':result=e.subject||'';break;
 case 'body':result=e.body||'';break;
 case 'html':{const body=require('./pim-body').content(e);result=body.type==='2'?Buffer.from(body.data):undefined;break;}
 case 'rtf':{const stored=item?.mapiProperties?.[id];result=stored?.type===258&&item.calendarRtfBodySha256===hash(e.body||'')?objects.decode(stored):rtf.fromText(e.body||'');break;}
 case 'nativeBody':result=require('./pim-body').content(e).type==='2'?3:item?.mapiProperties?.[0x1009]&&item.calendarRtfBodySha256===hash(e.body||'')?2:1;break;
 case 'rtfInSync':result=![0x1000,0x1009,0x1013].some(i=>object.calendarChanged?.has(i))&&!object.streamValues?.size;break;
 case 'codepage':result=item?.mapiProperties?.[id]?.value??65001;break;
 case 'duration':result=e.start&&e.end?(Date.parse(e.end)-Date.parse(e.start))/60000:undefined;break;
 case 'recurring':result=!!e.rrule;break;
 case 'recurrence':result=recurrence.encode(e);break;
 case 'reminderSet':result=e.reminder!==undefined;break;
 case 'reminderTime':result=e.reminder!==undefined&&e.start?stamp(new Date(Date.parse(e.start)-e.reminder*60000).toISOString()):undefined;break;
 case 'globalId':case 'cleanId':result=item?.mapiProperties?.[id]?objects.decode(item.mapiProperties[id]):e.uid?binary.makeGlobalId(e.uid):undefined;break;
 case 'startZone':case 'endZone':case 'recurZone':case 'legacyZone':case 'zoneName':result=item?.mapiProperties?.[id]?objects.decode(item.mapiProperties[id]):undefined;break;

 case 'categories':result=e.categories||[];break;
 case 'allDay':result=!!e.allDay;break;
 case 'busy':result=e.busy??2;break;
 case 'sensitivity':result=e.sensitivity??0;break;
 case 'meetingStatus':result=e.meetingStatus??0;break;
 case 'location':result=e.location||'';break;
 case 'reminder':result=e.reminder;break;
 }
 return {value:result};
}
const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
function prepare(scope,object,item) {
 if(!record(scope,item))return false;if(object.revision!==undefined&&object.revision!==item.revision)fail(0x80040109);
 object.revision=item.revision;object.folder=item.folder;object.values=new Map([[0x001a,'IPM.Appointment']]);
 metadata.prepare(object,item);object.recipients=new Map((item.calendarOrganizerRecipients||[]).map((row,id)=>[id,{...row,id}]));object.receivedOnly=false;return true;
}
function set(scope,object,p) {
 const id=p.tag>>>16,type=p.tag&0xffff;
 if(id===0x001a&&[30,31].includes(type)) {
  if(p.value!=='IPM.Appointment')return active(scope,object)?false:undefined;
  if(!active(scope,object)&&(!calendarFolder(scope,object.folder)||scope.get('messages',object.id)))return false;
 }else if(!active(scope,object))return;
 const d=description(scope,id);if(!d)return;
 const reject=()=>{object.calendarRejected=new Set(object.calendarRejected);object.calendarRejected.add(id);return false;};
 if(type!==d.type&&!([30,31].includes(type)&&d.type===31)&&!(type===0x101e&&d.type===0x101f))return reject();
 if(['nativeBody','rtfInSync','sender'].includes(d.field))return reject();
 if(d.field==='meetingStatus'&&p.value!==0)return reject();
 if(d.field==='recurrence'){try{recurrence.parse(p.value);}catch{return reject();}}
 if(typeof p.value==='string'&&(p.value.includes('\0')||p.value.length>(d.field==='body'?256*1024:4096)))return reject();
 if(d.field==='categories'&&!require('./mapi-message-labels').valid(scope,p.tag,p.value))return reject();
 if(['start','end','reminderTime'].includes(d.field))date(p.value);
 if(['busy','sensitivity','duration','reminder','codepage'].includes(d.field)&&(!Number.isInteger(p.value)||p.value<0||p.value>({busy:4,sensitivity:3,duration:527040,reminder:525600,codepage:0xffffffff}[d.field])))return reject();
 if(d.field==='rtf')rtf.toText(p.value);
 if(['globalId','cleanId'].includes(d.field)) {
  binary.globalId(p.value);const prior=read(scope,object,p.tag)?.value;if(prior&&!prior.equals(p.value))return reject();
 }
 if(d.field==='legacyZone')binary.legacyZone(p.value);
 if(['startZone','endZone','recurZone'].includes(d.field))binary.definition(p.value);
 if([258,3].includes(type)&&!['sensitivity','busy','duration','reminder','meetingStatus'].includes(d.field)) {
  metadata.checkObject({...metadata.serialize(object),[id]:objects.encode(p)});object.propertyTypes ||= new Map();object.propertyTypes.set(id,type);
 }
 object.values.set(id,p.value);object.calendarChanged=new Set(object.calendarChanged);object.calendarChanged.add(id);
 object.calendarRejected=new Set(object.calendarRejected);object.calendarRejected.delete(id);
 for(const tag of object.streamValues?.keys()||[])if(tag>>>16===id)object.streamValues.delete(tag);
 object.dirty=true;return true;
}
function remove(scope,object,tag) {
 if(!active(scope,object))return;const id=tag>>>16,d=description(scope,id);if(!d)return;
 if(['class','start','end','globalId','cleanId','nativeBody','rtfInSync'].includes(d.field))return false;
 object.values.delete(id);object.propertyTypes?.delete(id);object.calendarChanged=new Set(object.calendarChanged);object.calendarChanged.add(id);
 object.calendarRejected=new Set(object.calendarRejected);object.calendarRejected.delete(id);
 for(const key of object.streamValues?.keys()||[])if(key>>>16===id)object.streamValues.delete(key);object.dirty=true;return true;
}
async function save(scope,object,force) {
 if(object.calendarRejected?.size)fail();
 const previous=scope.get('messages',object.id);
 if(previous&&!record(scope,previous)||!previous&&!calendarFolder(scope,object.folder))fail();
 const box=scope.get('mailboxes',scope.mailbox),prior=previous?.calendar;
 const stagedRecipients=[...object.recipients?.values()||[]];
 // Outlook retains a To row for the owner even on a non-meeting appointment.
 // It is the organizer, not an attendee and never triggers transport submission.
 if(stagedRecipients.length>100||stagedRecipients.some(row=>row.type!==1||row.email!==box.email))fail();
 // OpenMessage numbers its initial rows from zero. Retain that identity and
 // collapse the repeated owner row Outlook can supply after reopening.
 const recipients=stagedRecipients.length?[{...stagedRecipients.at(-1),id:0}]:[];
 if(prior&&(prior.attendees?.length||prior.meetingStatus||prior.organizer?.email&&prior.organizer.email!==box.email))fail();
 if(prior?.rrule)recurrence.encode(prior);
 const e={...prior,uid:prior?.uid||crypto.randomUUID(),subject:prior?.subject||'',body:prior?.body||'',
  sequence:(prior?.sequence??-1)+1,timeZone:prior?.timeZone||'UTC',attendees:[],exceptions:prior?.exceptions||[],status:'CONFIRMED',
  organizer:prior?.organizer||{email:box.email,name:box.displayName||box.email},dtstamp:new Date().toISOString(),ics:undefined};
 const changed=new Set([...object.calendarChanged||[],...[...object.streamValues?.keys()||[]].map(tag=>tag>>>16)]);
 let compressed,plain,html,reminderSet,reminderDelta,uid,clean,zone,legacy,recurZone,duration,pattern,recurring,recurrenceRemoved=false;
 for(const id of changed) {
  const d=description(scope,id);if(!d)continue;
  const tag=id*65536+d.type,v=require('./mapi-streams').value(object,tag)??object.values.get(id);
  switch(d.field) {
  case 'start':case 'end':e[d.field]=v===undefined?undefined:date(v);break;
  case 'subject':case 'location':e[d.field]=v||'';break;
  case 'body':plain=v||'';break;
  case 'rtf':compressed=v;break;
  case 'html':html=v;break;
  case 'busy':case 'sensitivity':e[d.field]=v??(d.field==='busy'?2:0);break;
  case 'allDay':e.allDay=!!v;break;
  case 'categories':e.categories=v||[];break;
  case 'reminderSet':reminderSet=!!v;break;
  case 'reminder':reminderDelta=v;break;
  case 'globalId':uid=v;break;
  case 'cleanId':clean=v;break;
  case 'startZone':if(v)zone=binary.definition(v).timezone;break;
  case 'legacyZone':if(v)legacy=binary.legacyZone(v);break;
  case 'recurZone':if(v)recurZone=binary.definition(v).timezone;break;
  case 'recurrence':if(v)pattern=recurrence.parse(v);else recurrenceRemoved=true;break;
  case 'recurring':recurring=!!v;break;
  case 'duration':duration=v;break;
  }
 }
 if(changed.has(0x1013)&&html===undefined)Object.assign(e,require('./pim-body').plain(e,e.body||''));
 if(uid&&clean&&!uid.equals(clean))fail(0x80070057);
 if(uid&&!prior)e.uid=binary.globalId(uid);
 if(zone||legacy||recurZone)e.timezone=pattern||e.rrule?legacy||recurZone||zone:zone||legacy||recurZone;
 if(duration!==undefined&&duration!==(Date.parse(e.end)-Date.parse(e.start))/60000)fail(0x80070057);
 if(reminderSet===false)delete e.reminder;else if(reminderDelta!==undefined)e.reminder=reminderDelta;else if(reminderSet===true&&e.reminder===undefined)e.reminder=15;
 if(compressed) {Object.assign(e,require('./pim-body').plain(e,rtf.toText(compressed)));object.values.set(0x1009,compressed);object.propertyTypes ||= new Map();object.propertyTypes.set(0x1009,258);}
 else if(html?.length){
  const cp=object.values.get(0x3fde)??previous?.mapiProperties?.[0x3fde]?.value??65001;
  let source;try{
   if(cp===28591)source=html.toString('latin1');
   else {const enc={1252:'windows-1252',1200:'utf-16le',65001:'utf-8',20127:'utf-8'}[cp];
    if(!enc||cp===20127&&html.some(byte=>byte>127))fail(0x8004011e);source=new TextDecoder(enc,{fatal:true,ignoreBOM:true}).decode(html);}
   Object.assign(e,require('./pim-body').html(e,source));
  }catch(error){if(error.mapiCode)throw error;fail(0x80070057);}
  object.values.set(0x1013,Buffer.from(source));object.propertyTypes ||= new Map();object.propertyTypes.set(0x1013,258);
  object.values.set(0x3fde,65001);object.propertyTypes.set(0x3fde,3);object.values.delete(0x1009);object.propertyTypes.delete(0x1009);
 }
 else if(plain!==undefined){Object.assign(e,require('./pim-body').plain(e,plain));object.values.delete(0x1013);object.propertyTypes?.delete(0x1013);object.values.delete(0x1009);object.propertyTypes?.delete(0x1009);}
 if(recurrenceRemoved&&recurring!==false)fail();
 if(recurring===false) {
  if(pattern)fail(0x80070057);
  delete e.rrule;e.exceptions=[];
  for(const [id]of object.propertyTypes||[])if(description(scope,id)?.field==='recurrence') {object.propertyTypes.delete(id);object.values.delete(id);}
 }else if(pattern)Object.assign(e,recurrence.apply(e,pattern));
 if(recurring===true&&!e.rrule)fail(0x80070057);
 try{codec.validate(e);}catch{fail(0x80070057);}
 if(e.rrule)recurrence.encode(e);
 const calendarAttachments=require('./mapi-embedded').retained(scope,object,e,previous);
 await scope.transaction('mapi-calendar:'+crypto.randomUUID(),current=>{
  const item=current.get('messages',object.id);
  if(item&&!record(current,item)||!item&&previous||!force&&item?.revision!==object.revision)fail(0x80040109);
  if(!item&&!calendarFolder(current,object.folder))fail();
  metadata.retainSearchKey(scope,object);const properties=metadata.serialize(object);metadata.check(current,object.id,properties);
  return [{collection:'messages',id:object.id,value:{...item,mailbox:scope.mailbox,folder:item?.folder||object.folder,mapiClass:'IPM.Appointment',
   mapiCreatedAt:require('./mapi-change-tracking').createdAt(item)||object.createdAt,mapiProperties:properties,calendar:e,
   applicationData:codec.toEas(e),calendarOrganizerRecipients:recipients,calendarAttachments,hasAttachments:calendarAttachments.length>0,calendarRtfBodySha256:compressed?hash(e.body):plain!==undefined?undefined:item?.calendarRtfBodySha256,
   subject:e.subject,date:e.start,read:true,size:0}}];
 });
 object.revision=scope.get('messages',object.id).revision;object.calendarChanged=new Set();object.changedMetadata=new Set();object.streamValues?.clear();object.dirty=false;
}
function tags(scope,object) {
 if(!active(scope,object))return [];
 return scope.list('mapiNamedProperties').filter(name=>name.nameKind===0&&fields.get(name.guid)?.has(name.lid))
  .map(name=>name.propertyId*65536+fields.get(name.guid).get(name.lid)[1]).concat(0x10090102);
}
module.exports={record,active,prepare,read,set,remove,save,tags,APPOINTMENT,COMMON,MEETING};
