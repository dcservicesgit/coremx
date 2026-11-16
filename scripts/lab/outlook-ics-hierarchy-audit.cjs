'use strict';
// Read-only probe of the owned synthetic mailbox. This proves wire behavior,
// not Outlook cached-mode acceptance. No folder or message is changed.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Reader,Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
const ids=require('../../server/coremx/mapi-idset');
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function events(bytes) {
 const r=new Reader(bytes),result=[],markers=new Set([0x40120003,0x40130003,0x403a0003,0x403b0003,0x40140003]);
 const scalar=type=>{
  if([251,258].includes(type))return Buffer.from(r.take(r.u32()));
  if([30,31,0x84b0].includes(type))return new Reader(r.take(r.u32())).string(type!==30);
  if(type===3)return r.u32();if(type===2)return r.u16();if(type===11)return !!r.u16();if([20,64].includes(type))return r.u64();
  if(type===5)return r.f64();if(type===72)return Buffer.from(r.take(16));throw new Error('Unexpected hierarchy transfer type');
 };
 while(r.offset<r.bytes.length) {
  const tag=r.u32(),type=tag&0xffff;if(markers.has(tag)){result.push({marker:tag});continue;}
  if(tag>>>16>=0x8000){r.take(16);const kind=r.u8();assert.ok([0,1].includes(kind));if(kind)r.string(true);else r.u32();}
  const value=tag===0x40170003?Buffer.from(r.take(r.u32())):type&0x1000?Array.from({length:r.u32()},()=>scalar(type&~0x1000)):scalar(type);
  result.push({tag,value});
 }
 r.end();return result;
}
async function main() {
 const root=path.resolve('.cache/live-acceptance/windows'),credential=JSON.parse(await fs.readFile(path.join(root,'outlook-device.json'),'utf8'));
 const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
 const chunk=async(handle,size=32768)=>{const r=await rop(0x4e,handle,new Writer().u16(size)),status=r.u16();r.u16();r.u16();assert.equal(r.u8(),0);const bytes=Buffer.from(r.take(r.u16()));r.end();assert.ok([1,3].includes(status));return {status,bytes};};
 const all=async(handle,size=32768)=>{const parts=[];let length=0;for(let i=0;i<2048;i++){const next=await chunk(handle,size);parts.push(next.bytes);length+=next.bytes.length;assert.ok(length<1024*1024);if(next.status===3)return Buffer.concat(parts);assert.ok(next.bytes.length);}throw new Error('Bounded hierarchy download exceeded');};
 const state=async()=>{await rop(0x82,3,new Writer().u8(4));const result=events(await all(4));await rop(1,4);assert.deepEqual(result.filter(e=>e.marker).map(e=>e.marker),[0x403a0003,0x403b0003]);return new Map(result.filter(e=>e.tag).map(e=>[e.tag,e.value]));};
 const start=async initial=>{
  await rop(0x70,1,new Writer().u8(3).u8(2).u8(1).u16(0x101).u16(0).u32(1).u16(0));
  if(initial)for(const tag of [0x40170003,0x67960102]) {
   const bytes=initial.get(tag);await rop(0x75,3,new Writer().u32(tag).u32(bytes.length));
   for(let i=0;i<bytes.length;i+=37){const part=bytes.subarray(i,i+37);await rop(0x76,3,new Writer().u32(part.length).bytes(part));}
   await rop(0x77,3);
  }
 };
 try {
  await rop(2,0,new Writer().u8(1).u64(fid(box,'mapi_root')).u8(0));const table=await rop(4,1,new Writer().u8(2).u8(4));const count=table.u32();table.end();assert.ok(count>0&&count<=100);
  await rop(0x12,2,new Writer().u8(0).u16(3).u32(0x67480014).u32(0x67490014).u32(0x3001001f));
  const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(100));rows.u8();assert.equal(rows.u16(),count);const folders=[];
  for(let i=0;i<count;i++) {
   const flag=rows.u8();assert.ok([0,1].includes(flag));const value=type=>{if(flag)assert.equal(rows.u8(),0);return type===31?rows.string(true):rows.u64();};
   folders.push({id:value(20),parent:value(20),name:value(31)});
  }
  rows.end();await start();const initial=await state();assert.ok([...initial.values()].every(bytes=>bytes.length===0));
  const first=await chunk(3,64);assert.equal(first.status,1);assert.deepEqual(await state(),initial);
  const download=events(Buffer.concat([first.bytes,await all(3,64)])),changes=[];let current;
  for(const event of download){if(event.marker){current=event.marker===0x40120003?new Map():null;if(current)changes.push(current);}else if(current)current.set(event.tag,event.value);}
  assert.equal(changes.length,folders.length);assert.equal(download.at(-1).marker,0x40140003);
  const order=new Map(changes.map((row,index)=>[row.get(0x67480014),index]));
  for(const folder of folders) {
   const row=changes[order.get(folder.id)];assert.ok(row);assert.equal(row.get(0x3001001f),folder.name);assert.equal(row.get(0x67490014),folder.parent);
   assert.equal(row.get(0x65e00102).length,22);assert.equal(row.get(0x65e20102).length,22);assert.deepEqual(row.get(0x65e30102),Buffer.concat([Buffer.from([22]),row.get(0x65e20102)]));
   assert.equal((BigInt(row.get(0x65e00102).readUIntLE(16,6))<<16n)|1n,folder.id);
   if(folder.parent===fid(box,'mapi_root'))assert.equal(row.get(0x65e10102).length,0);else assert.ok(order.get(folder.parent)<order.get(folder.id));
  }
  const inbox=folders.filter(f=>f.name==='Inbox'),calendar=folders.filter(f=>f.name==='Calendar');
  assert.equal(inbox.length,1);assert.equal(calendar.length,1);
  const inboxRow=changes[order.get(inbox[0].id)],calendarSource=changes[order.get(calendar[0].id)].get(0x65e00102);
  const expectedCalendarEntry=new Writer().u32(0).bytes(calendarSource.subarray(0,16)).u16(1).bytes(calendarSource).u16(0).finish();
  assert.deepEqual(inboxRow.get(0x36d00102),expectedCalendarEntry,'Inbox calendar reference must identify the exported Calendar folder');
  const final=await state(),given=ids.decode(final.get(0x40170003)),seen=ids.decode(final.get(0x67960102));
  for(const row of changes){const source=row.get(0x65e00102),change=row.get(0x65e20102);assert.ok(ids.has(given,source.subarray(0,16).toString('hex'),source.readUIntBE(16,6)));assert.ok(ids.has(seen,change.subarray(0,16).toString('hex'),change.readUIntBE(16,6)));}
  await rop(1,3);await start(final);const incremental=events(await all(3));assert.equal(incremental.some(e=>e.marker===0x40120003||e.marker===0x40130003),false);assert.deepEqual(await state(),final);
  const report={at:new Date().toISOString(),synthetic:true,readOnly:true,folderCount:folders.length,calendarReferenceVerified:true,partialTransferRetainsInitialState:true,incrementalChanges:0,
   folderIdentitiesSha256:hash(folders.map(f=>f.id.toString()+':'+f.parent.toString()+':'+f.name).sort().join('\n')),
   givenSha256:hash(final.get(0x40170003)),seenSha256:hash(final.get(0x67960102)),nativeCachedModeAccepted:false};
  const name='outlook-ics-hierarchy-audit-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({icsHierarchyAudit:name,folderCount:folders.length,incrementalChanges:0,nativeCachedModeAccepted:false}));
 }finally{await client.close();}
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;});
