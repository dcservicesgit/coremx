'use strict';
// Independent, bounded consumer of real lab ICS bytes. No item writes and no
// native-client acceptance inferred from a successful protocol download.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Reader,Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function events(bytes) {
 assert.ok(bytes.length<=16*1024*1024);const r=new Reader(bytes),result=[];
 const markers=new Set([0x40000003,0x400e0003,0x40030003,0x40040003,0x40120003,0x40130003,0x40140003,0x40150003,0x402f0003,0x403a0003,0x403b0003,0x4074000b,0x4075000b]);
 const scalar=type=>{
  if([251,258].includes(type))return Buffer.from(r.take(r.u32()));
  if([30,31,0x84b0].includes(type))return new Reader(r.take(r.u32())).string(type!==30,16*1024*1024);
  if(type===3)return r.u32();if(type===2)return r.u16();if(type===11)return !!r.u16();if([20,64].includes(type))return r.u64();if(type===5)return r.f64();if(type===72)return Buffer.from(r.take(16));
  throw new Error('Unexpected ICS transfer property type');
 };
 while(r.offset<r.bytes.length) {
  assert.ok(result.length<32768);const tag=r.u32(),type=tag&0xffff;
  if(markers.has(tag)){result.push({marker:tag});continue;}
  if(tag>>>16>=0x8000){r.take(16);const kind=r.u8();assert.ok([0,1].includes(kind));if(kind)r.string(true);else r.u32();}
  let value;if(tag===0x40170003)value=Buffer.from(r.take(r.u32()));else if(type&0x1000){const count=r.u32();assert.ok(count<=256);value=Array.from({length:count},()=>scalar(type&~0x1000));}else value=scalar(type);
  result.push({tag,value});
 }
 r.end();return result;
}
function messages(rows) {
 const result=[];let current,body=false;
 for(const row of rows) {
  if(row.marker===0x40120003){current={header:new Map(),content:[]};body=false;result.push(current);}
  else if(row.marker===0x40150003)body=true;
  else if([0x40130003,0x402f0003,0x403a0003,0x4075000b].includes(row.marker))current=null;
  else if(current){if(body)current.content.push(row);else current.header.set(row.tag,row.value);}
 }
 return result;
}
async function main() {
 const root=path.resolve('.cache/live-acceptance/windows'),credential=JSON.parse(await fs.readFile(path.join(root,'outlook-device.json'),'utf8'));
 const golden=JSON.parse(await fs.readFile(path.join(root,'outlook-store-audit-1794849916694.json'),'utf8'));assert.equal(golden.synthetic,true);assert.equal(golden.items.length,18);
 const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client,tags=[0x40170003,0x67960102,0x67da0102,0x67d20102];
 const all=async handle=>{const parts=[];let size=0;for(let i=0;i<1024;i++){const r=await rop(0x4e,handle,new Writer().u16(32768)),status=r.u16();r.u16();r.u16();assert.equal(r.u8(),0);const bytes=Buffer.from(r.take(r.u16()));r.end();parts.push(bytes);size+=bytes.length;assert.ok(size<=16*1024*1024);if(status===3)return events(Buffer.concat(parts));assert.equal(status,1);assert.ok(bytes.length);}throw new Error('Bounded ICS content download exceeded');};
 const start=async state=>{
  await rop(0x70,1,new Writer().u8(3).u8(1).u8(29).u16(0xa129).u16(0).u32(13).u16(0));
  if(state)for(const tag of tags){const bytes=state.get(tag);await rop(0x75,3,new Writer().u32(tag).u32(bytes.length));if(bytes.length)await rop(0x76,3,new Writer().u32(bytes.length).bytes(bytes));await rop(0x77,3);}
 };
 const state=async()=>{await rop(0x82,3,new Writer().u8(4));const result=await all(4);await rop(1,4);return new Map(result.filter(e=>tags.includes(e.tag)).map(e=>[e.tag,e.value]));};
 try {
  const found=await rop(0x27,0,new Writer().string('IPM.Note'));const inbox=found.u64();found.string();found.end();
  await rop(2,0,new Writer().u8(1).u64(inbox).u8(0));const table=await rop(5,1,new Writer().u8(2).u8(0)),count=table.u32();table.end();assert.ok(count>0&&count<=100);
  await rop(0x12,2,new Writer().u8(0).u16(1).u32(0x674a0014));const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(100));rows.u8();assert.equal(rows.u16(),count);const mids=[];
  for(let i=0;i<count;i++){const flag=rows.u8();assert.ok([0,1].includes(flag));if(flag)assert.equal(rows.u8(),0);mids.push(rows.u64());}rows.end();
  await start();const downloaded=await all(3),items=messages(downloaded);assert.equal(items.length,count);const byId=new Map(items.map(item=>[item.header.get(0x674a0014),item]));assert.equal(byId.size,count);
  for(const mid of mids){const item=byId.get(mid);assert.ok(item);assert.equal(item.header.get(0x67aa000b),false);assert.equal(item.header.get(0x65e00102).length,22);assert.equal(item.header.get(0x65e20102).length,22);}
  const fixtures=golden.items.filter(item=>item.folderType===2);assert.ok(fixtures.length>=6);let attachmentCount=0;
  for(const fixture of fixtures) {
   const item=byId.get(fid(box,fixture.id));assert.ok(item,'Retained fixture identity missing from ICS');const body=item.content.find(p=>p.tag===0x1000001f)?.value||'';
   assert.equal(hash(body),fixture.textSha256,'Exact retained fixture body');const binary=item.content.filter(p=>p.tag===0x37010102).map(p=>({bytes:p.value.length,sha256:hash(p.value)}));
   assert.deepEqual(binary.map(p=>p.sha256).sort(),fixture.attachmentProof.map(p=>p.sha256).sort(),'Exact retained attachment bytes');attachmentCount+=binary.length;
  }
  const final=await state();await rop(1,3);await start(final);const repeat=await all(3);assert.equal(messages(repeat).length,0);const readState=await state();await rop(1,3);await start(readState);const settled=await all(3);assert.equal(messages(settled).length,0);assert.equal(settled.some(e=>e.marker===0x402f0003),false);assert.deepEqual(await state(),readState);
  const report={at:new Date().toISOString(),synthetic:true,readOnly:true,inboxMessages:count,matchedRetainedFixtures:fixtures.length,exactAttachments:attachmentCount,
   incrementalContentChanges:0,settledReadStateChanges:0,sourceGolden:'outlook-store-audit-1794849916694.json',nativeCachedModeAccepted:false};
  const name='outlook-ics-content-audit-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});console.log(JSON.stringify({icsContentAudit:name,...report}));
 }finally{await client.close();}
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;});
