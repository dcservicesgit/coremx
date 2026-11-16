'use strict';
// A separate, read-only MAPI session checks the owned received fixture. Never logs credentials or IDs.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises'),path=require('node:path'),{spawn}=require('node:child_process');
const {Reader,Writer,pack,unpack}=require('../../server/coremx/mapi-binary');
const {dn,fid}=require('../../server/coremx/mapi-identifiers');
module.exports=async(page,credential,item)=>{
    assert.equal(new URL(page.url()).hostname,'mail.coremx.test');
    assert.equal(credential.synthetic,true);assert.equal(credential.email,'admin@alpha.coremx.test');
    assert.equal(item.subject,'CoreMX Outlook live count acceptance 20261115');assert.equal(item.draft,false);
    const box={id:credential.mailbox},requestId=crypto.randomUUID();let sequence=0,handles=Array(8).fill(0xffffffff);
    const authorization='Basic '+Buffer.from(credential.email+':'+credential.secret).toString('base64');
    const directory=await fs.mkdtemp(path.resolve('.cache/live-acceptance/windows/mapi-readonly-'));
    const headers=path.join(directory,'request-headers'),responseHeaders=path.join(directory,'response-headers'),cookies=path.join(directory,'cookies');
    await fs.writeFile(headers,'Authorization: '+authorization+'\nContent-Type: application/mapi-http\n',{mode:0o600});
    await fs.writeFile(responseHeaders,'',{mode:0o600});await fs.writeFile(cookies,'',{mode:0o600});
    const call=async(type,body)=>{
        // Use a normal TLS client through the owned SOCKS tunnel; preserve the web application's browser guard.
        const bytes=await new Promise((resolve,reject)=>{
            const child=spawn('curl',['--silent','--show-error','--fail-with-body','--max-time','15','--socks5-hostname','127.0.0.1:10991','--cacert',path.resolve('.cache/live-acceptance/lab-ca.pem'),'--header','@'+headers,'--header','X-RequestType: '+type,'--header','X-RequestId: '+requestId+':'+(++sequence),'--cookie',cookies,'--cookie-jar',cookies,'--dump-header',responseHeaders,'--data-binary','@-','https://mail.coremx.test/mapi/emsmdb/'],{stdio:['pipe','pipe','pipe']});
            const chunks=[];let size=0;child.stdout.on('data',chunk=>{size+=chunk.length;if(size>1024*1024)child.kill();else chunks.push(chunk);});child.stderr.resume();child.on('error',reject);child.on('close',code=>code===0?resolve(Buffer.concat(chunks)):reject(new Error('Read-only lab MAPI TLS request failed: '+code)));child.stdin.on('error',()=>{});child.stdin.end(body);
        });
        const response=await fs.readFile(responseHeaders,'utf8');assert.equal(/^HTTP\/[^ ]+ 200/m.test(response),true,'Read-only lab HTTP status');assert.equal(/^X-ResponseCode: 0\s*$/im.test(response),true,'Read-only lab MAPI response code');const boundary=bytes.indexOf('\r\n\r\n');return boundary<0?bytes:bytes.subarray(boundary+4);
    };
    const execute=async(ops)=>{
        const payload=new Writer().u16(ops.length+2).bytes(ops);for(const h of handles)payload.u32(h);
        const r=new Reader(await call('Execute',new Writer().u32(3).sized(pack(payload.finish())).u32(65535).u32(0).finish()));
        assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),0);const out=new Reader(unpack(r.sized()));assert.equal(r.u32(),0);r.end();const operations=new Reader(out.take(out.u16()-2));handles=[];while(out.offset<out.bytes.length)handles.push(out.u32());return operations;
    };
    const rop=async(id,input,body)=>{const r=await execute(new Writer().u8(id).u8(0).u8(input).bytes(body.finish()).finish());assert.equal(r.u8(),id);r.u8();assert.equal(r.u32(),0,'Read-only lab MAPI operation '+id.toString(16));return r;};
    let connected=false;
    try {
        await call('Connect',new Writer().string(dn(box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish());connected=true;
        const essdn=Buffer.from(dn(box)+'\0');const login=await execute(new Writer().u8(0xfe).u8(0).u8(0).u8(1).u32(4).u32(0).u16(essdn.length).bytes(essdn).finish());assert.equal(login.u8(),0xfe);login.u8();assert.equal(login.u32(),0);
        await rop(3,0,new Writer().u8(1).u16(1252).u64(fid(box,item.folder)).u8(0).u64(fid(box,item.id)));
        const definitions=[{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords',field:'categories',type:0x101f},
            ...[[0x8101,3,'taskStatus'],[0x8102,5,'percentComplete'],[0x811c,11,'taskComplete'],[0x810f,64,'taskDateCompleted']].map(([lid,type,field])=>({nameKind:0,guid:'0320060000000000c000000000000046',lid,type,field}))];
        const definition=new Writer().u8(0).u16(definitions.length);
        for(const d of definitions){definition.u8(d.nameKind).bytes(Buffer.from(d.guid,'hex'));if(d.nameKind===0)definition.u32(d.lid);else {const name=Buffer.from(d.name+'\0','utf16le');definition.u8(name.length).bytes(name);}}
        const ids=await rop(0x56,0,definition);assert.equal(ids.u16(),definitions.length);for(const d of definitions)d.id=ids.u16();ids.end();
        const fields=[{field:'changeKey',tag:0x65e20102},{field:'predecessorChangeList',tag:0x65e30102},{field:'changeNumber',tag:0x67a40014},{field:'flagStatus',tag:0x10900003},{field:'toDoFlags',tag:0x0e2b0003},{field:'flagCompleteTime',tag:0x10910040},...definitions.filter(d=>d.id).map(d=>({field:d.field,tag:d.id*65536+d.type}))],request=new Writer().u16(32768).u16(1).u16(fields.length);for(const {tag}of fields)request.u32(tag);
        const r=await rop(7,1,request),flagged=r.u8();assert.ok([0,1].includes(flagged));const values={};
        for(const {field,tag}of fields) {
            const flag=flagged?r.u8():0,type=tag&0xffff;
            if(flag===10){assert.equal(r.u32(),0x8004010f);values[field]=null;}
            else {
                assert.equal(flag,0);
                if(type===3)values[field]=r.u32();else if(type===5)values[field]=r.take(8).readDoubleLE();else if(type===11)values[field]=!!r.u8();else if(type===64||type===20)values[field]=r.u64().toString();else if(type===258){const bytes=r.take(r.u16());assert.ok(bytes.length<=256);values[field+'Sha256']=crypto.createHash('sha256').update(bytes).digest('hex');}
                else {assert.equal(type,0x101f);const count=r.u32();assert.ok(count<=20);values[field]=Array.from({length:count},()=>r.string(true,256));}
            }
        }
        r.end();return {...values,categoryTag:definitions[0].id?(definitions[0].id*65536+0x101f).toString(16):null};
    } finally {try{if(connected)await call('Disconnect',new Writer().u32(0).finish());}finally{await fs.rm(directory,{recursive:true});}}
};
