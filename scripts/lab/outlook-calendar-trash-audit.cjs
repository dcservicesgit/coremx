'use strict';
// Read only the exact native appointment in Deleted Items; never restore or delete it here.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(root,credential,primary,mail)=>{
 const hash=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
 const identity=JSON.parse(await fs.readFile(path.join(root,'outlook-calendar-identity-20261116.json'),'utf8'));
 const fixture=JSON.parse(await fs.readFile(path.join(root,'outlook-calendar-fixture-20261116.json'),'utf8'));
 assert.equal(identity.owner,'coremx-outlook-20261115');assert.equal(identity.synthetic,true);assert.equal(fixture.owner,identity.owner);
 assert.equal(hash(identity.id),fixture.item.idSha256);
 const item=await mail(primary,'calendarGet',{id:identity.id}),overview=await mail(primary,'overview'),trash=overview.folders.find(f=>f.type===4);assert.ok(trash);
 assert.equal(item.folder,trash.id);assert.equal(item.mapiClass,'IPM.Appointment');assert.equal(item.blob,undefined);
 for(const [key,expected]of [['subject',fixture.item.subject],['start',fixture.item.start],['end',fixture.item.end],['location','CoreMX Lab London / native edit']])assert.equal(item.calendar[key],expected);
 assert.equal(hash(item.calendar.uid),fixture.item.uidSha256);assert.equal(hash(item.calendar.body||''),fixture.item.notesSha256);
 assert.equal((await mail(primary,'calendarList',{from:'2026-11-16T00:00:00Z',to:'2026-11-20T00:00:00Z'})).items.length,0);
 const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
 try {
  const mid=fid(box,item.id);assert.equal(hash(mid),fixture.item.mapiMessageIdSha256);
  await rop(3,0,new Writer().u8(1).u16(1252).u64(fid(box,trash.id)).u8(0).u64(mid));
  const get=async tag=>{const r=await rop(7,1,new Writer().u16(65535).u16(1).u16(1).u32(tag));assert.equal(r.u8(),1);assert.equal(r.u8(),0);const v=require('../../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return v;};
  assert.equal(await get(0x001a001f),'IPM.Appointment');assert.equal(await get(0x0037001f),item.calendar.subject);assert.equal(await get(0x1000001f),item.calendar.body);
  const rtf=await get(0x10090102);assert.equal(require('../../server/coremx/mapi-rtf').toText(rtf),item.calendar.body);
  if(item.calendar.bodyHtml!==undefined)assert.equal((await get(0x10130102)).toString('utf8'),item.calendar.bodyHtml);
  const report={at:new Date().toISOString(),synthetic:true,activeCount:0,idSha256:hash(item.id),mapiMessageIdSha256:hash(mid),uidSha256:hash(item.calendar.uid),folderType:4,
   revision:item.revision,subject:item.calendar.subject,start:item.calendar.start,end:item.calendar.end,location:item.calendar.location,notesSha256:hash(item.calendar.body),
   htmlSha256:item.calendar.bodyHtml===undefined?null:hash(item.calendar.bodyHtml),createdAt:item.mapiCreatedAt,rtfSha256:crypto.createHash('sha256').update(rtf).digest('hex')};
  const name='outlook-calendar-trash-audit-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({calendarTrashAudit:name,activeCount:0,preservedIdentityAndNotes:true}));return report;
 }finally{await client.close();}
};
