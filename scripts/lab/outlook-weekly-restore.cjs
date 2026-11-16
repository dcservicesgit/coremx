'use strict';
// Restore only the exact synthetic weekly series after the failed native deletion.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(root,credential,primary,mail)=>{
 const hash=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
 const fixture=JSON.parse(await fs.readFile(path.join(root,'outlook-weekly-fixture-20261116.json'),'utf8'));
 assert.equal(fixture.owner,'coremx-outlook-20261115');assert.equal(fixture.synthetic,true);
 const label=process.env.COREMX_OUTLOOK_CAMPAIGN_LABEL;assert.match(label,/^[a-zA-Z0-9_-]+$/);
 const expected=fixture.item,filename=path.join(root,'weekly-series-restoration-proof-'+label+'.json');await assert.rejects(fs.access(filename));
 const overview=await mail(primary,'overview'),calendar=overview.folders.find(f=>f.type===8),trash=overview.folders.find(f=>f.type===4);assert.ok(calendar&&trash);
 const before=await mail(primary,'calendarList',{from:'2026-11-16T00:00:00Z',to:'2027-01-01T00:00:00Z'});
 const active=before.items.filter(row=>row.subject===expected.subject);assert.ok([0,3].includes(active.length));
 const recovered=active.length===3,source=recovered?calendar:trash;
 const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
 try {
  await rop(2,0,new Writer().u8(1).u64(fid(box,source.id)).u8(0));const table=await rop(5,1,new Writer().u8(2).u8(0));assert.ok(table.u32()<=100);table.end();
  await rop(0x12,2,new Writer().u8(0).u16(1).u32(0x674a0014));const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(100));rows.u8();const count=rows.u16(),matches=[];
  for(let i=0;i<count;i++){const flag=rows.u8();assert.ok([0,1].includes(flag));if(flag)assert.equal(rows.u8(),0);const mid=rows.u64();if(hash(mid)===expected.mapiMessageIdSha256)matches.push(mid);}rows.end();assert.equal(matches.length,1);const mid=matches[0];
  const named=require('../../server/coremx/mapi-names'),cal=require('../../server/coremx/mapi-calendar'),names=[[cal.APPOINTMENT,0x8208],[cal.APPOINTMENT,0x8216],[cal.MEETING,3]];
  const request=new Writer().u8(0).u16(names.length);for(const [guid,lid]of names)request.bytes(named.encode({nameKind:0,guid,lid}));const lookup=await rop(0x56,0,request);assert.equal(lookup.u16(),names.length);const ids=names.map(()=>lookup.u16());lookup.end();assert.ok(ids.every(Boolean));
  const read=async(folder,output)=>{
   await rop(3,0,new Writer().u8(output).u16(1252).u64(fid(box,folder.id)).u8(0).u64(mid));
   const get=async tag=>{const r=await rop(7,output,new Writer().u16(65535).u16(1).u16(1).u32(tag));assert.equal(r.u8(),1);assert.equal(r.u8(),0);const v=require('../../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return v;};
   assert.equal(await get(0x001a001f),'IPM.Appointment');const subject=await get(0x0037001f),notes=await get(0x1000001f),location=await get(ids[0]*65536+31),pattern=await get(ids[1]*65536+258),global=await get(ids[2]*65536+258),html=await get(0x10130102);
   assert.equal(subject,expected.subject);assert.equal(hash(notes),expected.notesSha256);assert.equal(location,'CoreMX Lab weekly / native edit');
   assert.equal(crypto.createHash('sha256').update(pattern).digest('hex'),expected.recurrenceSha256);assert.equal(hash(require('../../server/coremx/mapi-calendar-binary').globalId(global)),expected.uidSha256);assert.equal(hash(html.toString('utf8')),expected.htmlSha256);
   return {subject,notesSha256:hash(notes),location,recurrenceSha256:expected.recurrenceSha256,uidSha256:expected.uidSha256,htmlSha256:expected.htmlSha256};
  };
  const retained=await read(source,3);
  if(!recovered){await rop(2,0,new Writer().u8(4).u64(fid(box,calendar.id)).u8(0));const moved=await rop(0x33,1,new Writer().u8(4).u16(1).u64(mid).u8(0).u8(0));assert.equal(moved.u8(),0);}
  assert.deepEqual(await read(calendar,5),retained);
  const report={at:new Date().toISOString(),synthetic:true,mapiMessageIdSha256:hash(mid),fromFolderType:4,toFolderType:8,recoveredAfterCompletedMove:recovered,...retained};
  await fs.writeFile(filename,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});console.log(JSON.stringify({calendarAudit:path.basename(filename),restored:true,retainedIdentityScheduleAndNotes:true}));
 }finally{await client.close();}
 return require('./outlook-calendar-audit.cjs')(root,credential,primary,mail,'audit-calendar-recurrence');
};
