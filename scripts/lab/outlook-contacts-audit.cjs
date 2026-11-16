'use strict';
// Read the same isolated contacts independently through the passkey API and MAPI.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(root,credential,primary,mail)=>{
    const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
    const shared=await mail(primary,'contacts'),overview=await mail(primary,'overview');
    const folder=overview.folders.find(f=>f.type===9);assert.ok(folder,'Primary default Contacts folder');
    const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
    try {
        await rop(2,0,new Writer().u8(1).u64(fid(box,folder.id)).u8(0));
        const table=await rop(5,1,new Writer().u8(2).u8(0)),count=table.u32();table.end();
        assert.ok(count<=100,'Bounded synthetic Contacts campaign');
        await rop(0x12,2,new Writer().u8(0).u16(1).u32(0x674a0014));
        const rows=await rop(0x15,2,new Writer().u8(0).u8(1).u16(100));rows.u8();assert.equal(rows.u16(),count);
        const mids=[];for(let i=0;i<count;i++){const flag=rows.u8();assert.ok([0,1].includes(flag));if(flag)assert.equal(rows.u8(),0);mids.push(rows.u64());}rows.end();
        const names=require('../../server/coremx/mapi-names'),address=require('../../server/coremx/mapi-contacts').ADDRESS;
        const request=new Writer().u8(0).u16(2).bytes(names.encode({nameKind:0,guid:address,lid:0x8083}))
            .bytes(names.encode({nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}));
        const lookup=await rop(0x56,0,request);assert.equal(lookup.u16(),2);const emailId=lookup.u16(),categoryId=lookup.u16();lookup.end();assert.ok(emailId&&categoryId,'Existing campaign named properties');
        const tags=[0x001a001f,0x3a06001f,0x3a11001f,0x3a16001f,0x3a1c001f,0x1000001f,emailId*65536+31,0x7c060003,0x3016000b,0x3fde0003,categoryId*65536+0x101f,0x30070040,0x30080040];
        const items=[];
        for(const mid of mids) {
            await rop(3,0,new Writer().u8(3).u16(1252).u64(fid(box,folder.id)).u8(0).u64(mid));
            const fields=new Writer().u16(65535).u16(1).u16(tags.length);for(const tag of tags)fields.u32(tag);
            const r=await rop(7,3,fields),flagged=r.u8();assert.ok([0,1].includes(flagged));const values=[];
            for(const tag of tags){const flag=flagged?r.u8():0;if(flag===10){assert.equal(r.u32(),0x8004010f);values.push(null);}else{assert.equal(flag,0);values.push((tag&0xffff)===31?r.string(true):(tag&0xffff)===11?!!r.u8():(tag&0xffff)===0x101f?Array.from({length:r.u32()},()=>r.string(true)):(tag&0xffff)===64?new Date(Number(r.u64()/10000n-11644473600000n)).toISOString():r.u32());}}r.end();
            assert.equal(values[0],'IPM.Contact');
            const matches=shared.items.filter(item=>fid(box,item.id)===mid);assert.equal(matches.length,1,'Exact shared contact identity');
            const api=matches[0];assert.equal(values[1]||'',api.firstName||'');assert.equal(values[2]||'',api.lastName||'');
            assert.equal(values[3]||'',api.company||'');assert.equal(values[4]||'',api.phone||'');
            assert.equal(values[6]||'',api.email||'');
            assert.deepEqual(values[10],api.categories,'Native categories match shared Contact ApplicationData');
            const binary=async tag=>{const r=await rop(7,3,new Writer().u16(65535).u16(1).u16(1).u32(tag));assert.equal(r.u8(),1);assert.equal(r.u8(),0);const bytes=Buffer.from(r.take(r.u16()));r.end();return bytes;};
            const changeKey=await binary(0x65e20102),rtf=await binary(0x10090102),rtfNotes=require('../../server/coremx/mapi-rtf').toText(rtf);
            assert.equal(rtfNotes,values[5]||'','Current canonical notes and RTF agree');
            items.push({idSha256:hash(api.id),mapiMessageIdSha256:hash(mid),revision:api.revision,
                firstName:api.firstName,lastName:api.lastName,company:api.company,email:api.email,phone:api.phone,
                messageClass:values[0],notesSha256:hash(values[5]||''),notes:values[5]||'',viewFlags:values[7],conversationIndexTracking:values[8],internetCodepage:values[9],categories:values[10],createdAt:values[11],modifiedAt:values[12],
                changeKeySha256:crypto.createHash('sha256').update(changeKey).digest('hex'),rtfSha256:crypto.createHash('sha256').update(rtf).digest('hex'),rtfNotesSha256:hash(rtfNotes)});
            await rop(1,3);
        }
        const report={at:new Date().toISOString(),synthetic:true,apiCount:shared.items.length,mapiCount:count,items};
        const name='outlook-contacts-audit-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
        console.log(JSON.stringify({contactsAudit:name,apiCount:report.apiCount,mapiCount:count}));
        return report;
    } finally {await client.close();}
};
