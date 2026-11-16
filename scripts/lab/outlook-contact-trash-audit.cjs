'use strict';
// Read-only, bounded proof that an Outlook-deleted synthetic contact is retained.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(root,credential,primary,mail)=>{
    const overview=await mail(primary,'overview'),client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
    const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex'),items=[];
    try{
        for(const [type,flags]of [[4,0],[9,0x20]]){
            const folder=overview.folders.find(f=>f.type===type);assert.ok(folder);
            await rop(2,0,new Writer().u8(1).u64(fid(box,folder.id)).u8(0));
            const table=await rop(5,1,new Writer().u8(2).u8(flags)),count=table.u32();table.end();assert.ok(count<=100,'Bounded test campaign');
            await rop(0x12,2,new Writer().u8(0).u16(2).u32(0x674a0014).u32(0x001a001f));
            const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(100));rows.u8();assert.equal(rows.u16(),count);const selected=[];
            for(let i=0;i<count;i++){
                const flagged=rows.u8();assert.ok([0,1].includes(flagged));if(flagged)assert.equal(rows.u8(),0);const mid=rows.u64();
                if(flagged)assert.equal(rows.u8(),0);const cls=rows.string(true);if(cls==='IPM.Contact')selected.push(mid);
            }rows.end();
            for(const mid of selected){
                await rop(3,0,new Writer().u8(3).u16(1252).u64(fid(box,folder.id)).u8(flags?4:0).u64(mid));
                const r=await rop(7,3,new Writer().u16(65535).u16(1).u16(2).u32(0x0037001f).u32(0x1000001f)),flagged=r.u8();assert.ok([0,1].includes(flagged));
                if(flagged)assert.equal(r.u8(),0);const subject=r.string(true);if(flagged)assert.equal(r.u8(),0);const notes=r.string(true);r.end();
                items.push({folderType:type,recoverable:!!flags,mapiMessageIdSha256:hash(mid),subject,notesSha256:hash(notes),notes});await rop(1,3);
            }
            await rop(1,2);await rop(1,1);
        }
        const report={at:new Date().toISOString(),synthetic:true,items},name='outlook-contact-trash-audit-'+Date.now()+'.json';
        await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
        console.log(JSON.stringify({contactTrashAudit:name,retainedContacts:items.length}));return report;
    }finally{await client.close();}
};
