'use strict';
// Independent read-only correlation of the bounded synthetic appointment campaign.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(root,credential,primary,mail,mode)=>{
 const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
 const window={from:'2026-11-16T00:00:00Z',to:mode==='audit-calendar-recurrence'?'2027-01-01T00:00:00Z':'2026-11-20T00:00:00Z'};
 const shared=await mail(primary,'calendarList',window),overview=await mail(primary,'overview');
 assert.ok(shared.items.length<=100);const apiItems=[...new Map(shared.items.map(item=>[item.id,item])).values()];
 const folder=overview.folders.find(f=>f.type===8);assert.ok(folder);assert.ok(apiItems.length<=10);
 const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
 try {
  await rop(2,0,new Writer().u8(1).u64(fid(box,folder.id)).u8(0));const table=await rop(5,1,new Writer().u8(2).u8(0)),count=table.u32();table.end();assert.ok(count<=10);
  await rop(0x12,2,new Writer().u8(0).u16(1).u32(0x674a0014));const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(10));rows.u8();assert.equal(rows.u16(),count);
  const mids=[];for(let i=0;i<count;i++){const flag=rows.u8();assert.ok([0,1].includes(flag));if(flag)assert.equal(rows.u8(),0);mids.push(rows.u64());}rows.end();
  if(mode==='quarantine-calendar-note') {
   assert.ok([0,1].includes(count));assert.equal(apiItems.length,0);let recovered=count===0;
   if(recovered){const trash=overview.folders.find(f=>f.type===4);assert.ok(trash);await rop(2,0,new Writer().u8(4).u64(fid(box,trash.id)).u8(0));const table=await rop(5,4,new Writer().u8(5).u8(0));assert.ok(table.u32()<=100);table.end();await rop(0x12,5,new Writer().u8(0).u16(1).u32(0x674a0014));const rows=await rop(0x15,5,new Writer().u8(0).u8(1).u16(100));rows.u8();const count=rows.u16();for(let i=0;i<count;i++){const f=rows.u8();assert.ok([0,1].includes(f));if(f)assert.equal(rows.u8(),0);const mid=rows.u64();if(hash(mid)==='d5d556a9533ec1b7fcbd5842cdb56b12926b4fae03f047ccda92e06508131e47')mids.push(mid);}rows.end();}
   assert.equal(mids.length,1);const mid=mids[0];assert.equal(hash(mid),'d5d556a9533ec1b7fcbd5842cdb56b12926b4fae03f047ccda92e06508131e47');
   const source=await fs.readFile(path.join(root,'calendar-native-proof-20261116.msg'));
   assert.equal(crypto.createHash('sha256').update(source).digest('hex'),'f13ed5813f32498bff9adb98837962453e8355d5587d0d19fb522d9002d1af2b');
   const exact=async folder=>{
    await rop(3,0,new Writer().u8(3).u16(1252).u64(fid(box,folder.id)).u8(0).u64(mid));
    const values=[];for(const tag of [0x001a001f,0x0037001f,0x1000001f]){const r=await rop(7,3,new Writer().u16(65535).u16(1).u16(1).u32(tag));assert.equal(r.u8(),1);assert.equal(r.u8(),0);values.push(r.string(true));r.end();}await rop(1,3);
    assert.deepEqual(values,['IPM.Note','CoreMX Outlook appointment acceptance 20261116','CoreMX native appointment proof: café — Zoë 🌍.']);return values;
   };
   const trash=overview.folders.find(f=>f.type===4);assert.ok(trash);const before=await exact(recovered?trash:folder);
   const filename=path.join(root,'calendar-note-quarantine-proof-20261116.json');await assert.rejects(fs.access(filename));
   if(!recovered){await rop(2,0,new Writer().u8(4).u64(fid(box,trash.id)).u8(0));const move=await rop(0x33,1,new Writer().u8(4).u16(1).u64(mid).u8(0).u8(0));assert.equal(move.u8(),0); /* Table notifications can follow the move response. */}
   const after=await exact(trash);assert.deepEqual(after,before);
   await rop(5,1,new Writer().u8(5).u8(0));const result=await rop(0x15,5,new Writer().u8(0).u8(1).u16(10));result.u8();assert.equal(result.u16(),0);result.end();
   const report={at:new Date().toISOString(),synthetic:true,mapiMessageIdSha256:hash(mid),fromFolderType:8,toFolderType:4,subject:before[1],notesSha256:hash(before[2]),sameIdentityAndContent:true,recoveredAfterNotificationFraming:recovered,sourceMsgSha256:crypto.createHash('sha256').update(source).digest('hex')};
   await fs.writeFile(filename,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});console.log(JSON.stringify({calendarAudit:path.basename(filename),quarantined:true,apiCount:0,mapiCount:0}));return report;
  }
  if(count!==apiItems.length) {
   const failures=[];
   for(const mid of mids){await rop(3,0,new Writer().u8(3).u16(1252).u64(fid(box,folder.id)).u8(0).u64(mid));const fields={};
    for(const tag of [0x001a001f,0x0037001f,0x1000001f]){const r=await rop(7,3,new Writer().u16(65535).u16(1).u16(1).u32(tag));r.u8();const flag=r.u8();fields[tag.toString(16)]=flag===10?{error:r.u32()}:r.string(true);r.end();}
    failures.push({mapiMessageIdSha256:hash(mid),fields});await rop(1,3);
   }
   await fs.writeFile(path.join(root,'outlook-calendar-failure-'+Date.now()+'.json'),JSON.stringify({apiCount:apiItems.length,mapiCount:count,failures},null,2)+'\n',{mode:0o600,flag:'wx'});
  }
  assert.equal(count,apiItems.length);const items=[];
  for(const api of apiItems) {
   assert.ok(api.subject.startsWith('CoreMX Outlook appointment acceptance ')||api.subject==='CoreMX Outlook weekly recurrence acceptance 20261116'||api.subject==='CoreMX Outlook daily recurrence acceptance 20261116','Synthetic appointment only');
   if(hash(api.id)==='399f7d070d3ffbad4b2ce954caf76395295a2d1d1b9860318848ba15d466fdb6') {
    const name=path.join(root,'outlook-calendar-identity-20261116.json'),identity={owner:'coremx-outlook-20261115',synthetic:true,id:api.id};
    try{assert.deepEqual(JSON.parse(await fs.readFile(name,'utf8')),identity);}catch(error){if(error.code!=='ENOENT')throw error;await fs.writeFile(name,JSON.stringify(identity)+'\n',{mode:0o600,flag:'wx'});}
   }

   const item=await mail(primary,'calendarGet',{id:api.id});assert.equal(item.mapiClass,'IPM.Appointment');assert.equal(item.blob,undefined);assert.equal(item.draft,undefined);
   assert.ok(mids.includes(fid(box,item.id)));await rop(3,0,new Writer().u8(3).u16(1252).u64(fid(box,folder.id)).u8(0).u64(fid(box,item.id)));
   const get=async tag=>{const r=await rop(7,3,new Writer().u16(65535).u16(1).u16(1).u32(tag));assert.equal(r.u8(),1);assert.equal(r.u8(),0);const result=require('../../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return result;};
   assert.equal(await get(0x001a001f),'IPM.Appointment');assert.equal(await get(0x0037001f),item.calendar.subject);assert.equal(await get(0x1000001f),item.calendar.body||'');
   const rtf=await get(0x10090102);assert.equal(require('../../server/coremx/mapi-rtf').toText(rtf),item.calendar.body||'');
   const html=item.calendar.bodyHtml;if(html!==undefined)assert.equal((await get(0x10130102)).toString('utf8'),html);
   const named=require('../../server/coremx/mapi-names'),request=new Writer().u8(0).u16(2);
   for(const lid of [0x820d,0x820e])request.bytes(named.encode({nameKind:0,guid:require('../../server/coremx/mapi-calendar').APPOINTMENT,lid}));
   const lookup=await rop(0x56,0,request);assert.equal(lookup.u16(),2);const start=lookup.u16(),end=lookup.u16();lookup.end();assert.ok(start&&end);
   const date=ft=>new Date(Number(ft/10000n-11644473600000n)).toISOString();
   assert.equal(date(await get(start*65536+64)),item.calendar.start);assert.equal(date(await get(end*65536+64)),item.calendar.end);
   let recurring={};
   if(item.calendar.rrule) {
    const request=new Writer().u8(0).u16(2);for(const lid of [0x8223,0x8216])request.bytes(named.encode({nameKind:0,guid:require('../../server/coremx/mapi-calendar').APPOINTMENT,lid}));
    const lookup=await rop(0x56,0,request);assert.equal(lookup.u16(),2);const flag=lookup.u16(),pattern=lookup.u16();lookup.end();assert.ok(flag&&pattern);assert.equal(await get(flag*65536+11),true);
    const bytes=await get(pattern*65536+258),recurrence=require('../../server/coremx/mapi-calendar-recurrence');
    const decoded=recurrence.apply({...item.calendar,rrule:undefined,exceptions:[]},recurrence.parse(bytes));
    const expected=shared.items.filter(row=>row.id===item.id).map(row=>({start:row.start,end:row.end}));
    const actual=require('../../server/coremx/calendar-codec').occurrences(decoded,window.from,window.to).map(row=>({start:row.start,end:row.end}));assert.deepEqual(actual,expected);
    recurring={rrule:item.calendar.rrule,exceptions:item.calendar.exceptions,instances:expected,recurrenceSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
   }
   items.push({...recurring,idSha256:hash(item.id),mapiMessageIdSha256:hash(fid(box,item.id)),revision:item.revision,uidSha256:hash(item.calendar.uid),subject:item.calendar.subject,
    start:item.calendar.start,end:item.calendar.end,wallStart:item.wallStart,wallEnd:item.wallEnd,location:item.calendar.location,notes:item.calendar.body||'',notesSha256:hash(item.calendar.body||''),htmlSha256:html===undefined?null:hash(html),rtfSha256:crypto.createHash('sha256').update(rtf).digest('hex'),allDay:!!item.calendar.allDay,busy:item.calendar.busy,reminder:item.calendar.reminder});await rop(1,3);
  }
  const report={at:new Date().toISOString(),synthetic:true,apiCount:apiItems.length,mapiCount:count,occurrenceCount:shared.items.length,items},name='outlook-calendar-audit-'+Date.now()+'.json';
  await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});console.log(JSON.stringify({calendarAudit:name,apiCount:apiItems.length,mapiCount:count}));return report;
 }finally{await client.close();}
};
