'use strict';
// Pinned synthetic-lab TLS transport. Credentials and cookies never leave private temporary files.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises'),path=require('node:path'),{spawn}=require('node:child_process');
const {Reader,Writer,pack,unpack}=require('../../server/coremx/mapi-binary');
const {dn}=require('../../server/coremx/mapi-identifiers');
module.exports=async credential=>{
    assert.equal(credential.synthetic,true);assert.equal(credential.email,'admin@alpha.coremx.test');
    const box={id:credential.mailbox},requestId=crypto.randomUUID();let sequence=0,handles=Array(16).fill(0xffffffff);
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
    const rop=async(id,input,body=new Writer(),expected=0)=>{const r=await execute(new Writer().u8(id).u8(0).u8(input).bytes(body.finish()).finish());if(id===1){r.end();return r;}assert.equal(r.u8(),id);r.u8();const code=r.u32();if(expected===null)return {r,code};assert.equal(code,expected,'Read-only lab MAPI operation '+id.toString(16));return r;};
    const notificationProbe=async(seconds=35)=>new Promise((resolve,reject)=>{
        assert.ok([35,75].includes(seconds),'Bounded notification observation period');
        const started=Date.now(),chunks=[];
        const child=spawn('curl',['--silent','--show-error','--no-buffer','--max-time',String(seconds),'--socks5-hostname','127.0.0.1:10991',
            '--cacert',path.resolve('.cache/live-acceptance/lab-ca.pem'),'--header','@'+headers,'--header','X-RequestType: NotificationWait',
            '--header','X-RequestId: '+requestId+':'+(++sequence),'--cookie',cookies,'--data-binary','@-','https://mail.coremx.test/mapi/emsmdb/'],{stdio:['pipe','pipe','pipe']});
        // Record framing/timing only. No response headers, cookies or raw bytes.
        child.stdout.on('data',bytes=>{chunks.push({atMs:Date.now()-started,bytes:bytes.length,
            processing:bytes.includes(Buffer.from('PROCESSING\r\n')),pending:bytes.includes(Buffer.from('PENDING\r\n')),done:bytes.includes(Buffer.from('DONE\r\n'))});if(chunks.length>100)child.kill();});
        child.stderr.resume();child.on('error',reject);child.on('close',code=>[0,18,28,52,56].includes(code)
            ?resolve({elapsedMs:Date.now()-started,exitCode:code,chunks}):reject(new Error('Notification stream probe failed: '+code)));
        child.stdin.on('error',()=>{});child.stdin.end(new Writer().u32(0).u32(0).finish());
    });
    let connected=false;
    const close=async()=>{try{if(connected)await call('Disconnect',new Writer().u32(0).finish());}finally{connected=false;await fs.rm(directory,{recursive:true});}};
    try {
        await call('Connect',new Writer().string(dn(box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish());connected=true;
        const essdn=Buffer.from(dn(box)+'\0');const login=await execute(new Writer().u8(0xfe).u8(0).u8(0).u8(1).u32(4).u32(0).u16(essdn.length).bytes(essdn).finish());assert.equal(login.u8(),0xfe);login.u8();assert.equal(login.u32(),0);
        return {box,rop,execute,close,notificationProbe};
    } catch(error){await close();throw error;}
};
