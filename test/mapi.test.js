'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fixture = require('./helpers/mail');
const { createHttpHandler } = require('../server/coremx/http');
const { Reader, Writer, pack, unpack } = require('../server/coremx/mapi-binary');
const { dn, fid } = require('../server/coremx/mapi-rops');
async function client(t,existingFixture) {
    const f = existingFixture || await fixture(t);
    const credential = await f.mail.issueDevice(f.box, 'MAPI test', 'mapi');
    const handler = createHttpHandler({}, f.mail, {
        publicOrigin: 'https://mail.test',
        experimentalMAPI: true
    });
    let cookies = '',
        index = 0;
    const authorization = 'Basic ' + Buffer.from(f.box.email + ':' + credential.secret).toString('base64');
    async function call(type, bytes = Buffer.alloc(0), overrides = {}) {
        const request = {
            method: 'POST',
            target: '/mapi/emsmdb/',
            peer: 'local-test',
            signal: new AbortController().signal,
            headers: [
                ['authorization', authorization],
                ['content-type', 'application/mapi-http'],
                ['x-requesttype', type],
                ['x-requestid', 'test:' + ++index],
                ['cookie', cookies]
            ],
            body: Readable.from([bytes]),
            ...overrides
        };
        const response = await handler(request),
            chunks = [];
        for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks),
            headers = Object.fromEntries(response.headers || []);
        const returned = response.headers
            ?.filter(([k]) => k === 'set-cookie')
            .map(([, v]) => v.split(';')[0])
            .join('; ');
        if (returned) {
            const values = new Map(cookies.split('; ').filter(Boolean).map(value=>value.split('=')));
            for (const value of returned.split('; ')) {const [name,token]=value.split('=');values.set(name,token);}
            cookies=[...values].map(([name,value])=>name+'='+value).join('; ');
        }
        const boundary = raw.indexOf('\r\n\r\n');
        return {
            status: response.status,
            headers,
            raw,
            body: boundary < 0 ? raw : raw.subarray(boundary + 4),
            request
        };
    }
    const connect = () =>
        call('Connect', new Writer().string(dn(f.box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish());
    return { f, call, connect, handler, authorization };
}
function executeBody(ops, handles, max = 65535) {
    const w = new Writer().u16(ops.length + 2).bytes(ops);
    for (const h of handles) w.u32(h);
    return new Writer().u32(3).sized(pack(w.finish())).u32(max).u32(0).finish();
}
function logon(box) {
    const essdn = Buffer.from(dn(box) + '\0');
    return new Writer().u8(0xfe).u8(0).u8(0).u8(1).u32(4).u32(0).u16(essdn.length).bytes(essdn).finish();
}
function ropResponse(body) {
    const r = new Reader(body);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    const result = new Reader(unpack(r.sized()));
    assert.equal(r.u32(), 0);
    r.end();
    const size = result.u16(),
        operations = new Reader(result.take(size - 2)),
        handles = [];
    while (result.offset < result.bytes.length) handles.push(result.u32());
    return { operations, handles };
}
async function mailboxSession(t,existingFixture) {
    const c = await client(t,existingFixture);
    await c.connect();
    let handles = ropResponse(
        (await c.call('Execute', executeBody(logon(c.f.box), Array(16).fill(0xffffffff)))).body
    ).handles;
    async function rop(id, input, fields = new Writer(), expected = 0) {
        const bytes = new Writer().u8(id).u8(0).u8(input).bytes(fields.finish()).finish();
        const wire = executeBody(bytes, handles);
        const response = await c.call('Execute', wire);
        const decoded = ropResponse(response.body);
        handles = decoded.handles;
        if (id === 1) {
            decoded.operations.end();
            return { r: decoded.operations, wire, response };
        }
        assert.equal(decoded.operations.u8(), id);
        decoded.operations.u8();
        assert.equal(decoded.operations.u32(), expected, 'ROP ' + id.toString(16));
        return { r: decoded.operations, wire, response };
    }
    return {
        ...c,
        rop,
        get handles() {
            return handles;
        },
        async draft() {
            const folder = c.f.scope.list('folders', (f) => f.type === 3)[0];
            await rop(6, 0, new Writer().u8(1).u16(1252).u64(fid(c.f.box, folder.id)).u8(0));
        },
        async save() {
            return rop(12, 0, new Writer().u8(1).u8(2));
        }
    };
}
function setProperties(entries) {
    const properties = new Writer().u16(entries.length);
    for (const [tag, value] of entries) {
        properties.u32(tag);
        if ((tag & 0xffff) === 31) properties.string(value, true);
        else if ([251,258].includes(tag & 0xffff)) properties.u16(value.length).bytes(value);
        else if ((tag & 0xffff)===11) properties.u8(value ? 1 : 0);
        else if ((tag & 0xffff)===0x1102) {
            properties.u32(value.length);
            for(const item of value)properties.u16(item.length).bytes(item);
        } else if ((tag & 0xffff)===0x101f) {
            properties.u32(value.length);
            for(const item of value)properties.string(item,true);
        }
        else if ((tag&0xffff)===0x1003) {properties.u32(value.length);for(const item of value)properties.u32(item);}
        else if ([20,64].includes(tag&0xffff)) properties.u64(value);
        else properties.u32(value);
    }
    const bytes = properties.finish();
    return new Writer().u16(bytes.length).bytes(bytes);
}
function nameRequest(names, flags = 2) {
    const w = new Writer().u8(flags).u16(names.length);
    for (const name of names) {
        w.u8(name.nameKind).bytes(Buffer.from(name.guid, 'hex'));
        if (name.nameKind === 0) w.u32(name.lid);
        else {
            const bytes = Buffer.from(name.name + '\0', 'utf16le');
            w.u8(bytes.length).bytes(bytes);
        }
    }
    return w;
}

test('Outlook address types advertise actual transports and a rejected subscription does not fail adjacent ROPs', async t => {
    const c = await mailboxSession(t);
    const types = await c.rop(0x49,0);
    assert.equal(types.r.u16(),2); const size = types.r.u16();
    assert.deepEqual(types.r.take(size),Buffer.from('SMTP\0EX\0')); types.r.end();
    const ops = new Writer().u8(0x29).u8(0).u8(0).u8(1).u16(0x610).u8(0).u8(1)
        .u8(0x7b).u8(0).u8(0).finish();
    const result = ropResponse((await c.call('Execute',executeBody(ops,c.handles))).body);
    assert.equal(result.operations.u8(),0x29); assert.equal(result.operations.u8(),1);
    assert.equal(result.operations.u32(),0x80070057);
    assert.equal(result.operations.u8(),0x7b); assert.equal(result.operations.u8(),0);
    assert.equal(result.operations.u32(),0); assert.equal(result.operations.u32(),0); result.operations.end();
    assert.equal(result.handles[1],0xffffffff,'No acknowledged but nonfunctional subscription');
});

test('Outlook scalar table sorting orders actual messages, resets the cursor, pages and seeks consistently', async t => {
    const c = await mailboxSession(t);
    for (const [subject,day] of [['Zulu',2],['alpha',3],['Alpha',1],['Beta',4]])
        await c.f.deliver(subject,new Date(`2026-10-0${day}T12:00:00Z`));
    const folder = c.f.scope.list('folders',f => f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(5,1,new Writer().u8(2).u8(0));
    await c.rop(0x12,2,new Writer().u8(1).u16(1).u32(0x0037001f));
    const sort = orders => {
        const w = new Writer().u8(1).u16(orders.length).u16(0).u16(0);
        for (const [tag,direction] of orders) w.u32(tag).u8(direction);
        return w;
    };
    const read = async count => {
        const {r} = await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(count));
        r.u8(); const length=r.u16(), rows=[];
        for (let i=0;i<length;i++) { assert.equal(r.u8(),1);assert.equal(r.u8(),0);rows.push(r.string(true)); }
        r.end(); return rows;
    };
    const sorted = await c.rop(0x13,2,sort([[0x0037001f,0],[0x00390040,1]]));
    assert.equal(sorted.r.u8(),0); sorted.r.end();
    assert.deepEqual(await read(2),['alpha','Alpha']);
    const position = await c.rop(0x17,2); assert.equal(position.r.u32(),2);assert.equal(position.r.u32(),4);
    assert.deepEqual(await read(10),['Beta','Zulu']);
    await c.rop(0x13,2,sort([[0x00390040,1]]));
    assert.deepEqual(await read(1),['Beta']);
    await c.rop(0x18,2,new Writer().u8(0).u32(2).u8(1));
    assert.deepEqual(await read(10),['Zulu','Alpha']);
    await c.rop(0x13,2,sort([[0x00390040,0]]));
    assert.deepEqual(await read(10),['Alpha','Zulu','alpha','Beta']);
});

test('Outlook rejected sorts preserve the previous sort and cursor without changing mailbox data', async t => {
    const c = await mailboxSession(t);
    await c.f.deliver('b'); await c.f.deliver('a');
    const folder=c.f.scope.list('folders',f => f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(5,1,new Writer().u8(2).u8(0));
    await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(0x0037001f).u8(0));
    await c.rop(0x18,2,new Writer().u8(0).u32(1).u8(1));
    const sequence=c.f.store.sequence;
    await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(1).u16(2).u32(0x0037001f).u8(0),0x80070057);
    await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(0x0037000a).u8(0),0x80070057);
    const position=await c.rop(0x17,2);assert.equal(position.r.u32(),1);assert.equal(position.r.u32(),2);
    assert.equal(c.f.store.sequence,sequence);
});

test('Outlook store, owner and special-folder entry IDs identify real mailbox objects and survive restart', async t => {
    const c = await mailboxSession(t);
    const get = async (client,input,tags) => {
        const w=new Writer().u16(32768).u16(1).u16(tags.length);
        for (const tag of tags) w.u32(tag);
        const {r}=await client.rop(7,input,w);assert.equal(r.u8(),1);
        return tags.map(tag => {assert.equal(r.u8(),0);return (tag&0xffff)===258 ? Buffer.from(r.take(r.u16())) : r.string(true);});
    };
    const [store,owner,name,map]=await get(c,0,[0x0fff0102,0x661b0102,0x661c001f,0x66380102]);
    const s=new Reader(store);assert.equal(s.u32(),0);
    assert.equal(s.take(16).toString('hex'),'38a1bb1005e5101aa1bb08002b2a56c2');
    assert.equal(s.u8(),0);assert.equal(s.u8(),0);assert.equal(s.take(14).toString('ascii'),'EMSMDB.DLL\0\0\0\0');
    assert.equal(s.u32(),0);assert.equal(s.take(16).toString('hex'),'1b55fa20aa6611cd9bc800aa002fc45a');
    assert.equal(s.u32(),12);assert.equal(s.string(),'COREMX');assert.equal(s.string(),dn(c.f.box));s.end();
    const a=new Reader(owner);assert.equal(a.u32(),0);assert.equal(a.take(16).toString('hex'),'dca740c8c042101ab4b908002b2fe182');
    assert.equal(a.u32(),1);assert.equal(a.u32(),0);assert.equal(a.string(),dn(c.f.box));a.end();
    assert.equal(name,c.f.box.email);assert.equal(map.length,36);assert.equal(map.readUInt16LE(),1);assert.equal(map.readUInt16LE(18),3);assert.deepEqual(map.subarray(20),require('../server/coremx/mapi-binary').guid(require('../server/coremx/mapi-change-tracking').namespace(c.f.box)));
    const inbox=c.f.scope.list('folders',f => f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const [entry,storeAgain,calendar]=await get(c,1,[0x0fff0102,0x0ffb0102,0x36d00102]);
    assert.equal(entry.length,46);assert.equal(entry.readUInt16LE(20),1);assert.equal(entry.readUInt16LE(44),0);
    assert.deepEqual(entry.subarray(38,44),new Writer().u64(fid(c.f.box,inbox.id)).finish().subarray(2));
    assert.deepEqual(storeAgain,store);assert.deepEqual(entry.subarray(4,20),entry.subarray(22,38));
    const calendarFolder=c.f.scope.list('folders',f => f.type===8)[0];
    assert.deepEqual(calendar.subarray(38,44),new Writer().u64(fid(c.f.box,calendarFolder.id)).finish().subarray(2));
    await c.f.restart();
    const current=c.f.mail.mailbox(c.f.box.email);
    assert.deepEqual(require('../server/coremx/mapi-identifiers').folderEntryId(current,inbox.id),entry);
});

test('Outlook notification waits allow concurrent Execute and report committed new-mail details exactly once with replay', async t => {
    const c=await mailboxSession(t);
    await c.rop(0x29,0,new Writer().u8(1).u16(2).u8(1));
    const abort=new AbortController();t.after(()=>abort.abort());
    const waiting=c.call('NotificationWait',new Writer().u32(123).u32(0).finish(),{signal:abort.signal});
    await new Promise(setImmediate);
    await c.rop(0x7b,0);
    const message=await c.f.deliver('Notify me');
    const wait=await waiting,body=new Reader(wait.body);
    assert.equal(wait.headers['x-accel-buffering'],'no','Notification keepalives must bypass proxy response buffering');
    assert.equal(body.u32(),0);assert.equal(body.u32(),0);assert.equal(body.u32(),1);assert.equal(body.u32(),0);body.end();
    const wire=executeBody(Buffer.alloc(0),c.handles);
    const result=await c.call('Execute',wire),decoded=ropResponse(result.body),r=decoded.operations;
    assert.equal(r.u8(),0x2a);assert.equal(r.u32(),c.handles[1]);assert.equal(r.u8(),0);
    assert.equal(r.u16(),0x8002);assert.equal(r.u64(),fid(c.f.box,message.folder));assert.equal(r.u64(),fid(c.f.box,message.id));
    assert.equal(r.u32(),0);assert.equal(r.u8(),1);assert.equal(r.string(true),'IPM.Note');r.end();
    const replay=await c.handler({...result.request,body:Readable.from([wire])}),chunks=[];
    for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks),result.raw);
    ropResponse((await c.call('Execute',wire)).body).operations.end();
});

test('Outlook notification scopes and released handles cannot expose other folders or mailboxes', async t => {
    const c=await mailboxSession(t);
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(0x29,0,new Writer().u8(1).u16(2).u8(0).u64(fid(c.f.box,inbox.id)).u64(0));
    const foreign=await c.f.mail.createMailbox({email:'foreign@example.test',owner:'foreign'});
    await c.f.deliver('Foreign',new Date(),'Private',foreign.email);
    ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations.end();
    await c.rop(1,1);
    await c.f.deliver('After release');
    ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations.end();
});

test('Outlook Release never returns a response for stale, repeated, wrong-logon or invalid indices and preserves following operations',async t=>{
    const c=await mailboxSession(t),sequence=c.f.store.sequence;
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const ops=new Writer().u8(1).u8(1).u8(0) // Wrong logon cannot release the real logon.
        .u8(1).u8(0).u8(1).u8(1).u8(0).u8(1).u8(1).u8(0).u8(255)
        .u8(0x7b).u8(0).u8(0).finish();
    const result=ropResponse((await c.call('Execute',executeBody(ops,c.handles))).body),r=result.operations;
    assert.equal(r.u8(),0x7b);assert.equal(r.u8(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),0);r.end();
    assert.equal(result.handles.length,c.handles.length);assert.equal(result.handles[0],c.handles[0]);assert.equal(result.handles[1],0xffffffff);
    assert.equal(c.f.store.sequence,sequence);
    await c.rop(0x7b,0);
});

test('Outlook releasing a logon silently retires its handles and subscriptions',async t=>{
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    await c.rop(0x29,0,new Writer().u8(2).u16(2).u8(1));
    await c.rop(1,0);
    await c.rop(7,1,new Writer().u16(128).u16(1).u16(1).u32(0x3001001f),0x8004010f);
    await c.f.deliver('After logon release');
    ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations.end();
});

test('Outlook cancelled and revoked waits release resources and stale context PING cannot conceal a restart', async t => {
    const c=await mailboxSession(t);
    const abort=new AbortController();
    const waiting=c.call('NotificationWait',new Writer().u32(0).u32(0).finish(),{signal:abort.signal});
    await new Promise(setImmediate);abort.abort();await waiting;
    await c.rop(0x7b,0);
    const currentAbort=new AbortController();t.after(()=>currentAbort.abort());
    const revoked=c.call('NotificationWait',new Writer().u32(0).u32(0).finish(),{signal:currentAbort.signal});
    await new Promise(setImmediate);
    const credentialId=Buffer.from(c.authorization.slice(6),'base64').toString().split(':')[1].split('.')[0];
    await c.f.mail.revokeDevice(credentialId);
    const result=await revoked;assert.match(result.raw.toString(),/DONE\r\nX-ResponseCode: 10/);
    assert.equal((await c.call('PING')).status,401);
    const d=await mailboxSession(t);await d.call('Disconnect',new Writer().u32(0).finish());
    assert.equal((await d.call('PING')).headers['x-responsecode'],'10');
});

test('Outlook notification output pressure retains events and signals pending without consuming an unreturned event', async t => {
    const c=await mailboxSession(t);
    await c.rop(0x29,0,new Writer().u8(1).u16(2).u8(1));
    await c.f.deliver('Pending event');
    const pending=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles,100))).body).operations;
    assert.equal(pending.u8(),0x6e);assert.equal(pending.u16(),0);pending.end();
    const event=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(event.u8(),0x2a);assert.equal(event.u32(),c.handles[1]);
    ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations.end();
});

test('Outlook event overflow forces context refresh while preserving every durably accepted message', async t => {
    const c=await mailboxSession(t);
    await c.rop(0x29,0,new Writer().u8(1).u16(0x1fe).u8(1));
    for(let i=0;i<90;i++) await c.f.deliver('Overflow '+i);
    assert.equal(c.f.scope.list('messages').length,90);
    assert.equal((await c.call('PING')).headers['x-responsecode'],'10');
    assert.equal((await c.connect()).headers['x-responsecode'],'0');
    assert.equal(c.f.store.failed,false);
});

function createFolderFields(name,existing=1,output=2,type=1) {
    return new Writer().u8(output).u8(type).u8(1).u8(existing).u8(0).string(name,true).string('Client folder',true);
}
test('Outlook folder creation persists nested Unicode folders and reopens existing siblings without duplicates', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Réservé'));
    const id=created.r.u64();assert.equal(created.r.u8(),0);created.r.end();
    const record=c.f.scope.list('folders',f=>f.name==='Réservé')[0];
    assert.equal(id,fid(c.f.box,record.id));assert.equal(record.parent,'0');assert.equal(record.comment,'Client folder');
    const opened=await c.rop(0x1c,1,createFolderFields('réservé'));
    assert.equal(opened.r.u64(),id);assert.equal(opened.r.u8(),1);assert.equal(opened.r.u8(),0);assert.equal(opened.r.u8(),0);opened.r.end();
    await c.rop(0x1c,1,createFolderFields('Réservé',0),0x80040604);
    await c.rop(0x1c,2,createFolderFields('Child',1,3));
    const child=c.f.scope.list('folders',f=>f.name==='Child')[0];assert.equal(child.parent,record.id);
    await c.f.restart();assert.equal(c.f.scope.get('folders',child.id).parent,record.id);
    assert.equal(c.f.scope.list('folders',f=>f.name==='Réservé').length,1);
});

test('Outlook folder creation reserves reply space and enforces folder limits before changing durable state', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const count=c.f.scope.list('folders').length,sequence=c.f.store.sequence;
    const op=new Writer().u8(0x1c).u8(0).u8(1).bytes(createFolderFields('Too little reply').finish()).finish();
    const r=new Reader((await c.call('Execute',executeBody(op,c.handles,32))).body);
    assert.equal(r.u32(),0);assert.equal(r.u32(),0x8007007a);
    assert.equal(c.f.scope.list('folders').length,count);assert.equal(c.f.store.sequence,sequence);
    await c.f.scope.transaction('seed-folder-quota',()=>Array.from({length:512-count-9},(_,i)=>({collection:'folders',id:'quota_'+i,value:{name:'Quota '+i,parent:'0',type:12}})));
    const before=c.f.store.sequence;
    await c.rop(0x1c,1,createFolderFields('Over quota'),0x8007000e);
    assert.equal(c.f.store.sequence,before);
});

test('Outlook create and property-read batches reserve the bounded row size without rejecting a normal reply buffer', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const w=new Writer().u8(0x1c).u8(0).u8(1).bytes(createFolderFields('Batch created').finish())
        .u8(7).u8(0).u8(2).u16(0).u16(1).u16(32);
    for(let i=0;i<32;i++)w.u32(0x3001001f);
    const {operations:r}=ropResponse((await c.call('Execute',executeBody(w.finish(),c.handles))).body);
    assert.equal(r.u8(),0x1c);assert.equal(r.u8(),2);assert.equal(r.u32(),0);r.u64();assert.equal(r.u8(),0);
    assert.equal(r.u8(),7);assert.equal(r.u8(),2);assert.equal(r.u32(),0);assert.equal(r.u8(),1);
    for(let i=0;i<32;i++){assert.equal(r.u8(),0);assert.equal(r.string(true),'Batch created');}r.end();
});

test('Outlook new-folder class, name and comment persist while service-owned counters reject changes', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Initial name'));
    const result=await c.rop(0x0a,2,setProperties([[0x3613001f,'IPF.Note.Client'],[0x3001001f,'Renamed'],[0x3004001f,'Persisted comment'],[0x36020003,999]]));
    assert.equal(result.r.u16(),1);assert.equal(result.r.u16(),3);assert.equal(result.r.u32(),0x36020003);assert.equal(result.r.u32(),0x80040102);result.r.end();
    const folder=c.f.scope.list('folders',f=>f.name==='Renamed')[0];
    assert.equal(folder.containerClass,'IPF.Note.Client');assert.equal(folder.comment,'Persisted comment');
    const read=await c.rop(7,2,new Writer().u16(32768).u16(1).u16(2).u32(0x3613001f).u32(0x36020003));
    assert.equal(read.r.u8(),1);assert.equal(read.r.u8(),0);assert.equal(read.r.string(true),'IPF.Note.Client');assert.equal(read.r.u8(),0);assert.equal(read.r.u32(),0);read.r.end();
    await c.f.restart();assert.equal(c.f.scope.get('folders',folder.id).containerClass,'IPF.Note.Client');
});

test('Outlook empty-folder deletion distinguishes recoverable soft deletion, hard deletion and protected system folders', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Recoverable'));const folderId=created.r.u64();
    const folder=c.f.scope.list('folders',f=>f.name==='Recoverable')[0];
    const removed=await c.rop(0x1d,1,new Writer().u8(0).u64(folderId));assert.equal(removed.r.u8(),0);removed.r.end();
    assert.equal(c.f.scope.get('folders',folder.id),null);assert.equal(c.handles[2],0xffffffff);
    assert.equal(c.f.scope.get('mapiDeletedFolders',folder.id).parent,'0');
    const hard=await c.rop(0x1c,1,createFolderFields('Hard deleted'));const hardId=hard.r.u64();
    const hardFolder=c.f.scope.list('folders',f=>f.name==='Hard deleted')[0];
    await c.rop(0x1d,1,new Writer().u8(0x10).u64(hardId));
    assert.equal(c.f.scope.get('mapiDeletedFolders',hardFolder.id),null);
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    const denied=await c.rop(0x1d,1,new Writer().u8(0).u64(fid(c.f.box,inbox.id)),0x80070005);
    assert.equal(denied.r.u8(),0);denied.r.end();
    await c.f.restart();assert.ok(c.f.scope.get('mapiDeletedFolders',folder.id));assert.ok(c.f.scope.get('folders',inbox.id));
});

test('Outlook folder deletion cannot lose nonempty contents or publish behind an undersized reply', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Parent'));const folderId=created.r.u64();
    const before=c.f.store.sequence;
    const op=new Writer().u8(0x1d).u8(0).u8(1).u8(0).u64(folderId).finish();
    const failed=new Reader((await c.call('Execute',executeBody(op,c.handles,32))).body);
    assert.equal(failed.u32(),0);assert.equal(failed.u32(),0x8007007a);assert.equal(c.f.store.sequence,before);
    await c.rop(0x1c,2,createFolderFields('Child',1,3));
    const partial=await c.rop(0x1d,1,new Writer().u8(0).u64(folderId));assert.equal(partial.r.u8(),1);partial.r.end();
    await c.rop(0x1d,1,new Writer().u8(4).u64(folderId),0x80040102);
    assert.ok(c.f.scope.list('folders',f=>f.name==='Parent').length);assert.ok(c.f.scope.list('folders',f=>f.name==='Child').length);
});

test('Outlook compact and long-term IDs round-trip across restart without accepting another mailbox replica', async t => {
    const c=await mailboxSession(t);
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0],compact=fid(c.f.box,inbox.id);
    const encoded=await c.rop(0x43,0,new Writer().u64(compact));
    const long=Buffer.from(encoded.r.take(24));encoded.r.end();assert.equal(long.readUInt16LE(22),0);
    const decoded=await c.rop(0x44,0,new Writer().bytes(long));assert.equal(decoded.r.u64(),compact);decoded.r.end();
    const allocation=await c.rop(0x7f,0,new Writer().u32(512));
    const local=allocation.r.take(16),counter=allocation.r.take(6);
    const localLong=new Writer().bytes(local).bytes(counter).u16(0).finish();
    const localCompact=(await c.rop(0x44,0,new Writer().bytes(localLong))).r.u64();
    assert.equal(Number(localCompact&0xffffn),2);
    assert.deepEqual((await c.rop(0x43,0,new Writer().u64(localCompact))).r.take(24),localLong);
    const unknown=Buffer.alloc(24);unknown[0]=7;
    await c.rop(0x44,0,new Writer().bytes(unknown),0x8004010f);
    const invalid=Buffer.from(long);invalid[23]=1;
    await c.rop(0x44,0,new Writer().bytes(invalid),0x80070057);
    await c.f.store.checkpoint();await c.f.restart();
    const current=await mailboxSession(t,c.f);
    assert.deepEqual((await current.rop(0x43,0,new Writer().u64(localCompact))).r.take(24),localLong);
    assert.equal((await current.rop(0x44,0,new Writer().bytes(long))).r.u64(),compact);
});

test('Outlook special-folder links and multivalue client properties retain exact types and reject foreign links', async t => {
    const c=await mailboxSession(t),ids=require('../server/coremx/mapi-identifiers');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0],calendar=c.f.scope.list('folders',f=>f.type===8)[0],junk=c.f.scope.list('folders',f=>f.name==='Junk')[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const links=[Buffer.alloc(0),Buffer.alloc(0),Buffer.alloc(0),Buffer.alloc(0),ids.folderEntryId(c.f.box,junk.id)];
    const set=await c.rop(0x0a,1,setProperties([[0x36d00102,ids.folderEntryId(c.f.box,calendar.id)],[0x36d81102,links]]));
    assert.equal(set.r.u16(),0);set.r.end();
    const read=await c.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x36d81102));
    assert.equal(read.r.u8(),1);assert.equal(read.r.u8(),0);assert.equal(read.r.u32(),5);
    for(const link of links)assert.deepEqual(read.r.take(read.r.u16()),link);read.r.end();
    const bob=await c.f.mail.createMailbox({email:'bob@example.test',owner:'bob'}),bobFolder=c.f.store.forMailbox(bob.id).list('folders')[0];
    const rejected=await c.rop(0x0a,1,setProperties([[0x36d00102,ids.folderEntryId(bob,bobFolder.id)]]));
    assert.equal(rejected.r.u16(),1);rejected.r.u16();rejected.r.u32();assert.equal(rejected.r.u32(),0x8004010f);
    const name=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}]));
    assert.equal(name.r.u16(),1);const propertyId=name.r.u16(),tag=propertyId*65536+0x101f;
    const categories=['Green','Résumé',''];await c.rop(0x0a,1,setProperties([[tag,categories]]));
    await c.f.store.checkpoint();await c.f.restart();
    const props=require('../server/coremx/mapi-object-properties');
    assert.deepEqual(props.read(c.f.scope,{type:'folder',id:inbox.id},tag),categories);
    assert.deepEqual(props.read(c.f.scope,{type:'folder',id:inbox.id},0x36d81102),links);
    assert.deepEqual(props.read(c.f.scope,{type:'folder',id:inbox.id},0x36d00102),ids.folderEntryId(c.f.box,calendar.id));
});

test('Outlook large multivalue properties obey row reply limits and malformed counts never publish changes', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const names=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'2903020000000000c000000000000046',name:'LargeValues'}]));names.r.u16();
    const tag=names.r.u16()*65536+0x1102;
    await c.rop(0x0a,1,setProperties([[tag,Array.from({length:40},()=>Buffer.alloc(1300,7))]]));
    const read=await c.rop(7,1,new Writer().u16(65535).u16(1).u16(2).u32(tag).u32(0x3001001f));
    assert.equal(read.r.u8(),1);assert.equal(read.r.u8(),10);assert.equal(read.r.u32(),0x8007000e);
    assert.equal(read.r.u8(),0);assert.equal(read.r.string(true),'Inbox');read.r.end();
    const sequence=c.f.store.sequence;
    const data=new Writer().u16(1).u32(tag).u32(257).finish();
    const op=new Writer().u8(0x0a).u8(0).u8(1).u16(data.length).bytes(data).finish();
    assert.equal((await c.call('Execute',executeBody(op,c.handles))).headers['x-responsecode'],'12');
    assert.equal(c.f.store.sequence,sequence);
});

test('Outlook hidden configuration folders persist and stay out of ordinary webmail folder navigation', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Hidden config'));
    const set=await c.rop(0x0a,2,setProperties([[0x10f4000b,true]]));assert.equal(set.r.u16(),0);
    const folder=c.f.scope.list('folders',f=>f.name==='Hidden config')[0];assert.equal(folder.hidden,true);
    const read=await c.rop(7,2,new Writer().u16(100).u16(0).u16(1).u32(0x10f4000b));
    assert.equal(read.r.u8(),1);assert.equal(read.r.u8(),0);assert.equal(read.r.u8(),1);read.r.end();
    const web=new (require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    assert.equal((await web.overview()).folders.some(f=>f.id===folder.id),false);
    await c.rop(0x0a,2,setProperties([[0x10f4000b,false]]));
    assert.equal((await web.overview()).folders.some(f=>f.id===folder.id),true);
});

function findFields(restriction,origin=0,flags=0) {
    return new Writer().u8(flags).u16(restriction.length).bytes(restriction).u8(origin).u16(0);
}
function equalsString(tag,text) {return new Writer().u8(4).u8(4).u32(tag).u32(tag).string(text,true).finish();}
test('Outlook FindRow locates actual sibling folders and positions subsequent row reads on the match', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Résumé'));
    await c.rop(4,1,new Writer().u8(3).u8(0));
    await c.rop(0x12,3,new Writer().u8(0).u16(1).u32(0x3001001f));
    const found=await c.rop(0x4f,3,findFields(equalsString(0x3001001f,'Résumé')));
    assert.equal(found.r.u8(),0);assert.equal(found.r.u8(),1);assert.equal(found.r.u8(),1);assert.equal(found.r.u8(),0);assert.equal(found.r.string(true),'Résumé');found.r.end();
    const rows=await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(1));rows.r.u8();assert.equal(rows.r.u16(),1);
    assert.equal(rows.r.u8(),1);assert.equal(rows.r.u8(),0);assert.equal(rows.r.string(true),'Résumé');rows.r.end();
    const reverse=await c.rop(0x4f,3,findFields(equalsString(0x3001001f,'Résumé'),2,1));
    reverse.r.u8();reverse.r.u8();reverse.r.u8();reverse.r.u8();assert.equal(reverse.r.string(true),'Résumé');
    await c.rop(0x4f,3,findFields(equalsString(0x3001001f,'Absent')),0x8004010f);
});

test('Outlook restrictions filter actual message rows and table counts, clear cleanly and reject deeply nested expressions', async t => {
    const c=await mailboxSession(t);
    await c.f.deliver('Alpha one');await c.f.deliver('Beta');const read=await c.f.deliver('alpha two');
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).mutate({ids:[read.id],action:'read',value:true});
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(5,1,new Writer().u8(2).u8(0));await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x0037001f));
    const restriction=new Writer().u8(0).u16(2).u8(3).u32(0x10002).u32(0x0037001f).u32(0x0037001f).string('ALPHA',true)
        .u8(6).u8(0).u32(0x0e070003).u32(1).finish();
    await c.rop(0x14,2,new Writer().u8(1).u16(restriction.length).bytes(restriction));
    const position=await c.rop(0x17,2);assert.equal(position.r.u32(),0);assert.equal(position.r.u32(),1);
    const result=await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(10));result.r.u8();assert.equal(result.r.u16(),1);
    assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);assert.equal(result.r.string(true),'Alpha one');result.r.end();
    await c.rop(0x14,2,new Writer().u8(0).u16(0));
    const reset=await c.rop(0x17,2);assert.equal(reset.r.u32(),0);assert.equal(reset.r.u32(),3);
    const deep=new Writer().bytes(Buffer.alloc(18,2)).u8(8).u32(0x0037001f).finish(),sequence=c.f.store.sequence;
    const op=new Writer().u8(0x14).u8(0).u8(2).u8(0).u16(deep.length).bytes(deep).finish();
    const denied=new Reader((await c.call('Execute',executeBody(op,c.handles))).body);assert.equal(denied.u32(),0);assert.equal(denied.u32(),0x80070057);
    assert.equal(c.f.store.sequence,sequence);
});

function searchFields(bytes,ids,flags=0x20002) {
    const w=new Writer().u16(bytes.length).bytes(bytes).u16(ids.length);
    for(const id of ids)w.u64(id);return w.u32(flags);
}
test('Outlook compact parent identities make native special-folder exclusions find real active follow-ups',async t=>{
    const c=await mailboxSession(t),first=await c.f.deliver('Active Inbox'),second=await c.f.deliver('Active Deleted');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0],deleted=c.f.scope.list('folders',f=>f.type===4)[0];
    const web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    await web.mutate({ids:[first.id,second.id],action:'star',value:true});await web.mutate({ids:[second.id],action:'move',folder:deleted.id});
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Active follow-ups',1,2,2));
    const target=new Writer().u8(1).u64(fid(c.f.box,deleted.id)).u64(0).u32(0).finish();
    const bytes=new Writer().u8(0).u16(2).u8(4).u8(5).u32(0x0e0900fb).u32(0x0e0900fb).u16(target.length).bytes(target)
        .u8(4).u8(4).u32(0x10900003).u32(0x10900003).u32(2).finish();
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,'mapi_ipm')],0x26));
    const table=await c.rop(5,2,new Writer().u8(3).u8(0));assert.equal(table.r.u32(),1);
    await c.rop(0x12,3,new Writer().u8(0).u16(2).u32(0x674a0014).u32(0x0037001f));
    const rows=(await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(10))).r;rows.u8();assert.equal(rows.u16(),1);
    assert.equal(rows.u8(),1);assert.equal(rows.u8(),0);assert.equal(rows.u64(),fid(c.f.box,first.id));assert.equal(rows.u8(),0);assert.equal(rows.string(true),'Active Inbox');
});

test('Outlook compact entry and parent variants identify the same objects as full entry IDs and follow moves',async t=>{
    const c=await mailboxSession(t),item=await c.f.deliver('Identity variants'),inbox=c.f.scope.list('folders',f=>f.type===2)[0],deleted=c.f.scope.list('folders',f=>f.type===4)[0];
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,inbox.id)).u8(1).u64(fid(c.f.box,item.id)));
    const read=async(input,tags)=>{
        const w=new Writer().u16(32768).u16(1).u16(tags.length);for(const tag of tags)w.u32(tag);
        const r=(await c.rop(7,input,w)).r;assert.equal(r.u8(),1);
        return tags.map(()=>{assert.equal(r.u8(),0);return Buffer.from(r.take(r.u16()));});
    };
    const own=(folder,message)=>new Writer().u8(1).u64(fid(c.f.box,folder)).u64(message?fid(c.f.box,message):0n).u32(0).finish();
    const [entry,parent,binaryParent]=await read(1,[0x0fff00fb,0x0e0900fb,0x0e090102]);
    assert.deepEqual(entry,own(inbox.id,item.id));assert.deepEqual(parent,own(inbox.id));
    assert.deepEqual(binaryParent,require('../server/coremx/mapi-identifiers').folderEntryId(c.f.box,inbox.id));
    const denied=(await c.rop(0x0a,1,setProperties([[0x0e0900fb,parent]]))).r;assert.equal(denied.u16(),1);
    await new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).mutate({ids:[item.id],action:'move',folder:deleted.id});
    assert.deepEqual((await read(1,[0x0e0900fb]))[0],own(inbox.id),'An already opened transaction retains its original parent');
    await c.rop(3,0,new Writer().u8(2).u16(1252).u64(fid(c.f.box,deleted.id)).u8(0).u64(fid(c.f.box,item.id)));
    assert.deepEqual((await read(2,[0x0e0900fb]))[0],own(deleted.id));
    await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,'mapi_root')).u8(0));
    const [rootEntry,rootParent]=await read(2,[0x0fff00fb,0x0e0900fb]);assert.deepEqual(rootEntry,own('mapi_root'));assert.deepEqual(rootParent,rootEntry);
});

test('Outlook opaque full entry-ID restrictions agree with compact identities and associated parents reject spoofing',async t=>{
    const c=await mailboxSession(t),item=await c.f.deliver('Opaque identity'),ids=require('../server/coremx/mapi-identifiers'),r=require('../server/coremx/mapi-restrictions');
    const parent=ids.folderEntryId(c.f.box,item.folder),opaque=Buffer.concat([Buffer.from([0]),parent]);
    const node={type:4,relop:4,tag:0x0e0900fb,value:opaque};
    assert.equal(await r.matches(node,tag=>require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:item.id},tag)),true);
    const foreign=await c.f.mail.createMailbox({email:'other-identity@example.test',owner:'other'});
    assert.equal(await r.matches({...node,value:Buffer.concat([Buffer.from([0]),ids.folderEntryId(foreign,item.folder)])},tag=>require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:item.id},tag)),false);
    const associated=require('../server/coremx/mapi-associated'),object=associated.create(item.folder);
    const problems=associated.set(c.f.scope,object,[{tag:0x0e0900fb,value:ids.serverId(c.f.box,item.folder)}]);assert.equal(problems.length,1);
    object.values.set(0x0e09,Buffer.from('legacy spoof'));object.propertyTypes.set(0x0e09,258);
    assert.deepEqual(associated.property(c.f.scope,c.f.box,object,0x0e090102),parent);
    assert.deepEqual(associated.property(c.f.scope,c.f.box,object,0x0e0900fb),new Writer().u8(1).u64(fid(c.f.box,item.folder)).u64(0).u32(0).finish());
});

test('Outlook count search restrictions bound the whole matching set across paging and restart', async t => {
    const c=await mailboxSession(t),restriction=require('../server/coremx/mapi-restrictions');
    await c.f.deliver('Miss');await c.f.deliver('Match');await c.f.deliver('Match');await c.f.deliver('Match');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const made=await c.rop(0x1c,1,createFolderFields('Count search',1,2,2)),id=made.r.u64();
    const count=n=>new Writer().u8(11).u32(n).bytes(equalsString(0x0037001f,'Match')).finish();
    await c.rop(0x30,2,searchFields(count(2),[fid(c.f.box,inbox.id)]));
    const criteria=await c.rop(0x31,2,new Writer().u8(1).u8(1).u8(1));
    assert.deepEqual(criteria.r.take(criteria.r.u16()),count(2));
    const table=await c.rop(5,2,new Writer().u8(3).u8(0));assert.equal(table.r.u32(),2);
    await c.rop(0x12,3,new Writer().u8(0).u16(1).u32(0x0037001f));
    for(let i=0;i<2;i++) {
        const row=await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(1));row.r.u8();assert.equal(row.r.u16(),1);
        assert.equal(row.r.u8(),1);assert.equal(row.r.u8(),0);assert.equal(row.r.string(true),'Match');
    }
    const end=await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(1));end.r.u8();assert.equal(end.r.u16(),0);
    await c.f.store.checkpoint();await c.f.restart();
    const again=await mailboxSession(t,c.f);await again.rop(2,0,new Writer().u8(1).u64(id).u8(0));
    assert.equal((await again.rop(5,1,new Writer().u8(2).u8(0))).r.u32(),2);
    await again.rop(0x30,1,searchFields(count(0),[fid(c.f.box,inbox.id)]));
    assert.equal((await again.rop(0x17,2)).r.u32(),0);
    const empty=await again.rop(0x17,2);empty.r.u32();assert.equal(empty.r.u32(),0);
    await again.rop(0x30,1,searchFields(count(0xffffffff),[fid(c.f.box,inbox.id)]));
    const all=await again.rop(0x17,2);all.r.u32();assert.equal(all.r.u32(),3);
    assert.equal(c.f.scope.list('messages').length,4);
    assert.throws(()=>restriction.parse(count(1).subarray(0,4)));
});

test('Outlook nested count restrictions limit their own child sets without Boolean short-circuit dependence',async()=>{
    const r=require('../server/coremx/mapi-restrictions'),items=[{name:'one',group:'a'},{name:'two',group:'b'},{name:'three',group:'a'}];
    const truth={type:8,tag:0x0037001f},count={type:11,count:2,child:truth};
    const inA={type:4,relop:4,tag:0x3001001f,value:'a'},get=(item,tag)=>tag===0x0037001f?item.name:item.group;
    const names=async node=>(await r.select(node,items,get)).map(item=>item.name);
    assert.deepEqual(await names({type:0,children:[inA,count]}),['one']);
    assert.deepEqual(await names({type:0,children:[count,inA]}),['one']);
    assert.deepEqual(await names({type:1,children:[inA,count]}),['one','two','three']);
    assert.deepEqual(await names({type:2,child:count}),['three']);
    assert.deepEqual(await names({type:11,count:1,child:{type:10,child:count}}),['one']);
    await assert.rejects(r.matches(count,()=>true),e=>e.mapiCode===0x80040102);
});

async function searchNotification(c){
    const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),3000);timer.unref();
    try{
        const response=await c.call('NotificationWait',new Writer().u32(0).u32(0).finish(),{signal:abort.signal});
        const r=new Reader(response.body);assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),1);assert.equal(r.u32(),0);r.end();
    }finally{clearTimeout(timer);abort.abort();}
}
test('Outlook background searches notify the exact subscription after evaluation, including same-batch registration',async t=>{
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const id=(await c.rop(0x1c,1,createFolderFields('Completion search',1,2,2))).r.u64();
    const register=new Writer().u8(0x29).u8(0).u8(0).u8(3).u16(0x80).u8(0).u64(id).u64(0).finish();
    const set=new Writer().u8(0x30).u8(0).u8(2).bytes(searchFields(equalsString(0x0037001f,'Absent'),[fid(c.f.box,inbox.id)]).finish()).finish();
    const result=ropResponse((await c.call('Execute',executeBody(Buffer.concat([register,set]),c.handles))).body),r=result.operations;
    assert.equal(r.u8(),0x29);assert.equal(r.u8(),3);assert.equal(r.u32(),0);
    assert.equal(r.u8(),0x30);assert.equal(r.u8(),2);assert.equal(r.u32(),0);
    // Outlook must first consume the successful start reply. Completing in that
    // same reply makes the actual client finish before opening its results view.
    r.end();
    await searchNotification(c);
    const finished=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(finished.u8(),0x2a);assert.equal(finished.u32(),result.handles[3]);assert.equal(finished.u8(),0);
    assert.equal(finished.u16(),0x80);assert.equal(finished.u64(),id);finished.end();
    assert.ok(c.f.scope.list('folders',f=>f.searchFolder)[0].searchCriteria);
    // Independent observers receive one completion from the committed change.
    const observer=await mailboxSession(t,c.f);
    await observer.rop(0x29,0,new Writer().u8(1).u16(0x80).u8(0).u64(id).u64(0));
    await observer.rop(0x29,0,new Writer().u8(2).u16(0x80).u8(0).u64(fid(c.f.box,inbox.id)).u64(0));
    await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Still absent'),[fid(c.f.box,inbox.id)]));
    await searchNotification(observer);
    const event=ropResponse((await observer.call('Execute',executeBody(Buffer.alloc(0),observer.handles))).body).operations;
    assert.equal(event.u8(),0x2a);assert.equal(event.u32(),observer.handles[1]);event.u8();assert.equal(event.u16(),0x80);assert.equal(event.u64(),id);event.end();
    await c.rop(0x30,2,searchFields(Buffer.alloc(0),[],1));
    ropResponse((await observer.call('Execute',executeBody(Buffer.alloc(0),observer.handles))).body).operations.end();
    await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Rejected'),[1n]),0x8004010f);
    ropResponse((await observer.call('Execute',executeBody(Buffer.alloc(0),observer.handles))).body).operations.end();
});

test('Outlook background search completion precedes opening a view and retains the actual matching rows',async t=>{
    const c=await mailboxSession(t);await c.f.deliver('Found');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const id=(await c.rop(0x1c,1,createFolderFields('Result completion',1,2,2))).r.u64();
    await c.rop(0x29,0,new Writer().u8(3).u16(0x80).u8(0).u64(id).u64(0));
    await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Found'),[fid(c.f.box,inbox.id)]));
    await searchNotification(c);
    const finished=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(finished.u8(),0x2a);assert.equal(finished.u32(),c.handles[3]);finished.u8();assert.equal(finished.u16(),0x80);assert.equal(finished.u64(),id);finished.end();
    const table=await c.rop(5,2,new Writer().u8(4).u8(0));assert.equal(table.r.u32(),1);table.r.end();
    const columns=await c.rop(0x12,4,new Writer().u8(0).u16(1).u32(0x0037001f));columns.r.u8();columns.r.end();
    const rows=(await c.rop(0x15,4,new Writer().u8(0).u8(1).u16(10))).r;
    rows.u8();assert.equal(rows.u16(),1);assert.equal(rows.u8(),1);assert.equal(rows.u8(),0);assert.equal(rows.string(true),'Found');
    rows.end();
    await c.rop(0x30,2,searchFields(Buffer.alloc(0),[],1));
    const end=(await c.rop(0x15,4,new Writer().u8(0).u8(1).u16(10))).r;end.u8();assert.equal(end.u16(),0);end.end();
});

test('Outlook background evaluation cancels in-flight reads and never announces failed evaluation as complete',async t=>{
    const f=await fixture(t),item=await f.deliver('Job fixture',new Date(),'Background proof'),inbox=f.scope.list('folders',folder=>folder.type===2)[0];
    const bytes=new Writer().u8(3).u32(0x10001).u32(0x1000001f).u32(0x1000001f).string('proof',true).finish();
    await f.scope.transaction('job-search',()=>[{collection:'folders',id:'job-search',value:{name:'Job search',type:12,parent:'0',searchFolder:true,
        searchCriteria:{folders:[inbox.id],restriction:bytes.toString('base64'),recursive:false,generation:'one'}}}]);
    const events=[];f.store.on('mapi-search-complete',event=>events.push(event));
    const session={mailbox:f.box.id},sessions=new Map([['client',session]]);let diagnosed;
    const jobs=new (require('../server/coremx/mapi-search-jobs'))(f.mail,sessions,(event,data)=>diagnosed(data));
    const raw=await f.store.getBlob(item.blob),original=f.store.getBlob;let release,started;
    const gate=new Promise(resolve=>release=resolve),reading=new Promise(resolve=>started=resolve);
    f.store.getBlob=async()=>{started();await gate;return raw;};t.after(()=>{release();f.store.getBlob=original;});
    const begin=()=>{session.searchRequests=new Map([['job-search','one']]);jobs.schedule(f.auth,session);};
    let finished=new Promise(resolve=>diagnosed=resolve);begin();await reading;
    session.cancelSearches=new Set(['job-search']);jobs.schedule(f.auth,session);release();
    assert.equal((await finished).cancelled,true);assert.equal(events.length,0);
    f.store.getBlob=async()=>{throw new Error('Injected search read failure');};
    finished=new Promise(resolve=>diagnosed=resolve);begin();assert.equal((await finished).code,0x80004005);assert.equal(events.length,0);
    f.store.getBlob=original;finished=new Promise(resolve=>diagnosed=resolve);begin();assert.equal((await finished).code,0);
    assert.equal(events.length,1);assert.deepEqual(events[0].items.map(message=>message.id),[item.id]);
});

test('Outlook search result folder display is computed from each actual folder and cannot persist as message metadata',async t=>{
    const c=await mailboxSession(t),first=await c.f.deliver('Found'),second=await c.f.deliver('Found');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0],sent=c.f.scope.list('folders',f=>f.type===5)[0];
    await c.f.scope.transaction('search-folder-display',current=>[{collection:'messages',id:second.id,value:{...current.get('messages',second.id),folder:sent.id,
        mapiProperties:{3589:{type:31,value:'Spoofed folder'}}}}]);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Display search',1,2,2));
    await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Found'),[fid(c.f.box,inbox.id),fid(c.f.box,sent.id)]));
    await c.rop(5,2,new Writer().u8(3).u8(0));
    await c.rop(0x12,3,new Writer().u8(0).u16(3).u32(0x0e05001f).u32(0x67480014).u32(0x674a0014));
    const result=await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(10));result.r.u8();assert.equal(result.r.u16(),2);
    for(const [item,folder]of [[first,inbox],[second,sent]]) {
        assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);assert.equal(result.r.string(true),folder.name);
        assert.equal(result.r.u8(),0);assert.equal(result.r.u64(),fid(c.f.box,folder.id));assert.equal(result.r.u8(),0);assert.equal(result.r.u64(),fid(c.f.box,item.id));
    }
    await c.f.scope.transaction('rename-result-folder',current=>[{collection:'folders',id:sent.id,value:{...current.get('folders',sent.id),name:'Sent renamed'}}]);
    await c.rop(0x18,3,new Writer().u8(0).u32(0).u8(0));
    await c.rop(0x12,3,new Writer().u8(0).u16(1).u32(0x0e05001e));
    const ansi=await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(10));ansi.r.u8();assert.equal(ansi.r.u16(),2);
    for(const name of [inbox.name,'Sent renamed']){assert.equal(ansi.r.u8(),1);assert.equal(ansi.r.u8(),0);assert.equal(ansi.r.string(),name);}
    await c.rop(3,0,new Writer().u8(5).u16(1252).u64(fid(c.f.box,sent.id)).u8(0).u64(fid(c.f.box,second.id)));
    await c.rop(0x69,5,ftFields(0x69,[0x0e05001f],1,8,0,6));
    assert.equal(ftEvents(await ftAll(c,6)).some(event=>event.tag===0x0e05001f),false);
    await c.rop(3,0,new Writer().u8(4).u16(1252).u64(fid(c.f.box,inbox.id)).u8(1).u64(fid(c.f.box,first.id)));
    const denied=await c.rop(0x0a,4,setProperties([[0x0e05001f,'Spoofed folder']]));assert.equal(denied.r.u16(),1);
    const ordinary=await c.rop(7,4,new Writer().u16(32768).u16(1).u16(1).u32(0x0e05001f));
    assert.equal(ordinary.r.u8(),1);assert.equal(ordinary.r.u8(),10);assert.equal(ordinary.r.u32(),0x8004010f);
});

test('Outlook dynamic search folders return real matching mail, persist criteria and notify open views on new matches', async t => {
    const c=await mailboxSession(t);
    await c.f.deliver('Keep');await c.f.deliver('Discard');
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Search matches',1,2,2)),searchId=created.r.u64();
    await c.rop(0x31,2,new Writer().u8(1).u8(1).u8(1),0x80040605);
    const bytes=equalsString(0x0037001f,'Keep');
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x26));
    const criteria=await c.rop(0x31,2,new Writer().u8(1).u8(1).u8(1));
    assert.deepEqual(criteria.r.take(criteria.r.u16()),bytes);assert.equal(criteria.r.u8(),0);assert.equal(criteria.r.u16(),1);
    assert.equal(criteria.r.u64(),fid(c.f.box,inbox.id));assert.equal(criteria.r.u32(),0x08001004);criteria.r.end();
    const ansi=await c.rop(0x31,2,new Writer().u8(0).u8(1).u8(0));
    const expression=require('../server/coremx/mapi-restrictions').parse(ansi.r.take(ansi.r.u16()));
    assert.equal(expression.tag,0x0037001e);assert.equal(expression.value,'Keep');
    const state=await c.rop(0x7b,0);assert.equal(state.r.u32(),0x01000000);
    const table=await c.rop(5,2,new Writer().u8(3).u8(0));assert.equal(table.r.u32(),1);
    await c.rop(0x12,3,new Writer().u8(0).u16(1).u32(0x0037001f));
    await c.f.deliver('Keep');
    const position=await c.rop(0x17,3);assert.equal(position.r.u32(),0);assert.equal(position.r.u32(),2);
    assert.equal(position.r.u8(),0x2a);assert.equal(position.r.u32(),c.handles[3]);assert.equal(position.r.u8(),0);assert.equal(position.r.u16(),0x8100);assert.equal(position.r.u16(),1);position.r.end();
    const counts=await c.rop(7,2,new Writer().u16(100).u16(0).u16(1).u32(0x36020003));
    assert.equal(counts.r.u8(),1);assert.equal(counts.r.u8(),0);assert.equal(counts.r.u32(),2);counts.r.end();
    await c.f.store.checkpoint();await c.f.restart();
    const current=await mailboxSession(t,c.f);
    await current.rop(2,0,new Writer().u8(1).u64(searchId).u8(0));
    const reopened=await current.rop(5,1,new Writer().u8(2).u8(0));assert.equal(reopened.r.u32(),2);
});

test('Outlook recursive search scopes include actual child folders and deleting a search never deletes its linked messages', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(0x1c,1,createFolderFields('Nested scope',1,4));
    const nested=c.f.scope.list('folders',f=>f.name==='Nested scope')[0];
    const first=await c.f.deliver('Match'),second=await c.f.deliver('Match');
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).mutate({ids:[second.id],action:'move',folder:nested.id});
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Recursive view',1,2,2)),id=created.r.u64();
    const bytes=equalsString(0x0037001f,'Match');
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x2000a));
    assert.equal((await c.rop(5,2,new Writer().u8(3).u8(0))).r.u32(),1);
    await c.rop(1,3);
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x20006));
    assert.equal((await c.rop(5,2,new Writer().u8(3).u8(0))).r.u32(),2);
    await c.rop(0x1d,1,new Writer().u8(0x10).u64(id));
    assert.ok(c.f.scope.get('messages',first.id));assert.ok(c.f.scope.get('messages',second.id));
    assert.equal((await c.rop(0x7b,0)).r.u32(),0);
});

test('Outlook search-folder criteria reject foreign/self scopes, invalid flags and undersized replies without publication', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Guarded search',1,2,2)),id=created.r.u64();
    const bob=await c.f.mail.createMailbox({email:'bob@example.test',owner:'bob'}),foreign=c.f.store.forMailbox(bob.id).list('folders')[0];
    const bytes=equalsString(0x0037001f,'Test'),sequence=c.f.store.sequence;
    await c.rop(0x30,2,searchFields(bytes,[fid(bob,foreign.id)]),0x8004010f);
    await c.rop(0x30,2,searchFields(bytes,[id]),0x490);
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x20003),0x80070057);
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x20036),0x80070057);
    await c.rop(0x30,2,searchFields(bytes,[fid(c.f.box,inbox.id)],0x40002),0x80040102);
    const op=new Writer().u8(0x30).u8(0).u8(2).bytes(searchFields(bytes,[fid(c.f.box,inbox.id)]).finish()).finish();
    const result=new Reader((await c.call('Execute',executeBody(op,c.handles,32))).body);
    assert.equal(result.u32(),0);assert.equal(result.u32(),0x8007007a);assert.equal(c.f.store.sequence,sequence);
});

function deletePropertyFields(tags) {const w=new Writer().u16(tags.length);for(const tag of tags)w.u32(tag);return w;}
test('Outlook local property deletion persists absence, suppresses derived defaults and protects authoritative values', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(0x0a,1,setProperties([[0x7c040102,Buffer.from('remove me')]]));
    const removed=await c.rop(0x7a,1,deletePropertyFields([0x7c040102,0x36d00000,0x36020000]));
    assert.equal(removed.r.u16(),1);assert.equal(removed.r.u16(),2);assert.equal(removed.r.u32(),0x36020000);assert.equal(removed.r.u32(),0x80040102);removed.r.end();
    const journal=await c.f.store.kv.get('coremx:v2:journal:'+c.f.store.sequence);assert.equal(journal.changes[0].mapiNoReplicate,true);
    const read=await c.rop(7,1,new Writer().u16(32768).u16(1).u16(2).u32(0x7c040102).u32(0x36d00102));
    assert.equal(read.r.u8(),1);for(let i=0;i<2;i++){assert.equal(read.r.u8(),10);assert.equal(read.r.u32(),0x8004010f);}read.r.end();
    await c.f.store.checkpoint();await c.f.restart();
    const fresh=await mailboxSession(t,c.f);
    await fresh.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const missing=await fresh.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x36d00102));
    assert.equal(missing.r.u8(),1);assert.equal(missing.r.u8(),10);assert.equal(missing.r.u32(),0x8004010f);
    const retry=await fresh.rop(0x7a,1,deletePropertyFields([0x7c040000,0x36d00000]));assert.equal(retry.r.u16(),0);
    assert.equal(fresh.f.scope.get('folders',inbox.id).name,'Inbox');
});

test('Outlook property deletion ignores missing values and rejects undersized replies before changing state', async t => {
    const c=await mailboxSession(t);
    const result=await c.rop(0x0b,0,deletePropertyFields([0x0fff0000,0x7ddd0000]));
    assert.equal(result.r.u16(),1);assert.equal(result.r.u16(),0);assert.equal(result.r.u32(),0x0fff0000);assert.equal(result.r.u32(),0x80040102);result.r.end();
    const sequence=c.f.store.sequence;
    const op=new Writer().u8(0x7a).u8(0).u8(0).bytes(deletePropertyFields([0x36d00000,0x7c040000]).finish()).finish();
    const denied=new Reader((await c.call('Execute',executeBody(op,c.handles,32))).body);assert.equal(denied.u32(),0);assert.equal(denied.u32(),0x8007007a);
    assert.equal(c.f.store.sequence,sequence);
});

test('Outlook permission tables report actual owner rights and deny default/anonymous access', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    (await c.rop(0x3e,1,new Writer().u8(2).u8(0))).r.end();
    await c.rop(0x12,2,new Writer().u8(0).u16(4).u32(0x66710014).u32(0x6672001f).u32(0x0fff0102).u32(0x66730003));
    const rows=await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(10));rows.r.u8();assert.equal(rows.r.u16(),3);
    const values=[];
    for(let i=0;i<3;i++) {
        assert.equal(rows.r.u8(),1);assert.equal(rows.r.u8(),0);const id=rows.r.u64();
        assert.equal(rows.r.u8(),0);const name=rows.r.string(true);
        assert.equal(rows.r.u8(),0);const entry=Buffer.from(rows.r.take(rows.r.u16()));
        assert.equal(rows.r.u8(),0);const rights=rows.r.u32();values.push({id,name,entry,rights});
    }
    rows.r.end();assert.equal(values[0].id,1n);assert.equal(values[0].name,c.f.box.email);assert.equal(values[0].rights,0x7fb);
    assert.ok(values[0].entry.includes(Buffer.from(dn(c.f.box))));
    assert.deepEqual(values.slice(1),[{id:0n,name:'',entry:Buffer.alloc(0),rights:0},{id:0xffffffffffffffffn,name:'Anonymous',entry:Buffer.alloc(0),rights:0}]);
    const rights=await c.rop(7,1,new Writer().u16(100).u16(0).u16(1).u32(0x66390003));
    assert.equal(rights.r.u8(),1);assert.equal(rights.r.u8(),0);assert.equal(rights.r.u32(),0x7fb);rights.r.end();
    await c.rop(0x3e,1,new Writer().u8(3).u8(2),0x80070057);
});

test('Outlook folder property streams retain exact opened bytes across concurrent metadata changes', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0],bytes=Buffer.from(Array.from({length:40000},(_,i)=>i%251));
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(0x0a,1,setProperties([[0x7c040102,bytes]]));
    const opened=await c.rop(0x2b,1,new Writer().u8(2).u32(0x7c040102).u8(0));assert.equal(opened.r.u32(),bytes.length);
    await c.rop(0x0a,1,setProperties([[0x7c040102,Buffer.from('replacement')]]));
    const chunks=[];
    for(let i=0;i<2;i++){const part=await c.rop(0x2c,2,new Writer().u16(32768));chunks.push(Buffer.from(part.r.take(part.r.u16())));part.r.end();}
    assert.deepEqual(Buffer.concat(chunks),bytes);
    await c.rop(0x2d,2,new Writer().u16(1).bytes(Buffer.from('x')),0x80030005);
    const newer=await c.rop(0x2b,1,new Writer().u8(3).u32(0x7c040102).u8(0));assert.equal(newer.r.u32(),11);
    const content=await c.rop(0x2c,3,new Writer().u16(100));assert.equal(content.r.take(content.r.u16()).toString(),'replacement');
    await c.rop(0x2b,1,new Writer().u8(4).u32(0x0e6a001f).u8(0),0x80040102);
});

test('Outlook mixed mutation/read batches use actual reply sizes rather than rejecting two small property rows', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const ops=new Writer().u8(0x1c).u8(0).u8(1).bytes(createFolderFields('Actual sizes').finish());
    for(let i=0;i<2;i++) {
        ops.u8(7).u8(0).u8(2).u16(0).u16(1).u16(32);
        for(let j=0;j<32;j++)ops.u32(0x3001001f);
    }
    const {operations:r}=ropResponse((await c.call('Execute',executeBody(ops.finish(),c.handles))).body);
    assert.equal(r.u8(),0x1c);r.u8();assert.equal(r.u32(),0);r.u64();assert.equal(r.u8(),0);
    for(let i=0;i<2;i++) {
        assert.equal(r.u8(),7);r.u8();assert.equal(r.u32(),0);assert.equal(r.u8(),1);
        for(let j=0;j<32;j++){assert.equal(r.u8(),0);assert.equal(r.string(true),'Actual sizes');}
    }
    r.end();assert.equal(c.f.scope.list('folders',f=>f.name==='Actual sizes').length,1);
});

test('Outlook partial replies acknowledge a durable prefix and resume the unexecuted read with exact replay', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0],value=Buffer.alloc(20000,17);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const set=new Writer().u8(0x0a).u8(0).u8(1).bytes(setProperties([[0x7c040102,value]]).finish()).finish();
    const read=new Writer().u8(7).u8(0).u8(1).u16(0).u16(1).u16(1).u32(0x7c040102).finish();
    const wire=executeBody(Buffer.concat([set,read]),c.handles,100),response=await c.call('Execute',wire),{operations:r}=ropResponse(response.body);
    assert.equal(r.u8(),0x0a);r.u8();assert.equal(r.u32(),0);assert.equal(r.u16(),0);
    assert.equal(r.u8(),0xff);const needed=r.u16();assert.ok(needed>20000);assert.deepEqual(r.take(r.bytes.length-r.offset),read);
    const sequence=c.f.store.sequence;
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];
    for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);assert.equal(c.f.store.sequence,sequence);
    const resumed=ropResponse((await c.call('Execute',executeBody(read,c.handles,needed))).body).operations;
    assert.equal(resumed.u8(),7);resumed.u8();assert.equal(resumed.u32(),0);assert.equal(resumed.u8(),1);assert.equal(resumed.u8(),0);
    assert.deepEqual(resumed.take(resumed.u16()),value);resumed.end();
});

test('Outlook output continuation remains the final response and preserves pending notifications', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(0x0a,1,setProperties([[0x7c040102,Buffer.alloc(20000,17)]]));
    await c.rop(0x29,0,new Writer().u8(2).u16(2).u8(1));
    const message=await c.f.deliver('Notification behind continuation');
    const read=new Writer().u8(7).u8(0).u8(1).u16(0).u16(1).u16(1).u32(0x7c040102).finish();
    const r=ropResponse((await c.call('Execute',executeBody(read,c.handles,1000))).body).operations;
    assert.equal(r.u8(),0xff);assert.ok(r.u16()>20000);assert.deepEqual(r.take(r.bytes.length-r.offset),read);
    const event=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(event.u8(),0x2a);assert.equal(event.u32(),c.handles[2]);assert.equal(event.u8(),0);
    assert.equal(event.u16(),0x8002);assert.equal(event.u64(),fid(c.f.box,message.folder));assert.equal(event.u64(),fid(c.f.box,message.id));
    event.u32();event.u8();event.string(true);event.end();
});

test('Outlook output continuation rolls back an unreturned stream write and accepts empty notification Execute buffers', async t => {
    const c=await mailboxSession(t);await c.draft();
    await c.rop(0x2b,1,new Writer().u8(2).u32(0x1000001f).u8(2));
    const op=new Writer().u8(0x2d).u8(0).u8(2).u16(2).bytes(Buffer.from('X\0')).finish();
    const frame=10+c.handles.length*4;
    const partial=ropResponse((await c.call('Execute',executeBody(op,c.handles,frame+7))).body).operations;
    assert.equal(partial.u8(),0xff);assert.ok(partial.u16()>frame+7);
    assert.equal((await c.rop(0x5e,2)).r.u32(),0);
    const empty=new Writer().u32(3).u32(0).u32(65535).u32(0).finish();
    ropResponse((await c.call('Execute',empty)).body).operations.end();
});

async function associatedMessage(c,folder,output=2) {
    const created=await c.rop(6,0,new Writer().u8(output).u16(0xfff).u64(fid(c.f.box,folder.id)).u8(1));
    assert.equal(created.r.u8(),0);created.r.end();
}
test('Outlook associated configuration messages use a separate durable contents table and never become outgoing mail', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.f.deliver('Ordinary mail');
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await associatedMessage(c,inbox);
    const binary=Buffer.from([0,255,1,0,37,128]);
    const set=await c.rop(0x0a,2,setProperties([[0x001a001f,'IPM.Microsoft.FolderDesign.NamedView'],[0x0e1d001f,'Saved view'],[0x684c0102,binary],[0x68490003,17]]));
    assert.equal(set.r.u16(),0);assert.equal(c.f.scope.list('mapiAssociatedMessages').length,0);
    const saved=await c.rop(0x0c,1,new Writer().u8(2).u8(8));assert.equal(saved.r.u8(),2);const mid=saved.r.u64();saved.r.end();
    assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.list('mapiAssociatedMessages').length,1);
    const ordinary=await c.rop(5,1,new Writer().u8(3).u8(0));assert.equal(ordinary.r.u32(),1);
    const configs=await c.rop(5,1,new Writer().u8(4).u8(2));assert.equal(configs.r.u32(),1);
    await c.rop(0x12,4,new Writer().u8(0).u16(2).u32(0x001a001f).u32(0x0037001f));
    const rows=await c.rop(0x15,4,new Writer().u8(0).u8(1).u16(10));rows.r.u8();assert.equal(rows.r.u16(),1);assert.equal(rows.r.u8(),1);
    assert.equal(rows.r.u8(),0);assert.equal(rows.r.string(true),'IPM.Microsoft.FolderDesign.NamedView');assert.equal(rows.r.u8(),0);assert.equal(rows.r.string(true),'Saved view');rows.r.end();
    await c.rop(0x32,2,new Writer().u8(0),0x80040102);assert.equal(c.f.scope.list('outbox').length,0);
    await c.rop(0x23,2,new Writer().u8(5),0x80040102);
    await c.f.store.checkpoint();await c.f.restart();
    const current=await mailboxSession(t,c.f);
    await current.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,inbox.id)).u8(1).u64(mid));
    const reopened=await current.rop(7,1,new Writer().u16(4096).u16(1).u16(1).u32(0x684c0102));
    assert.equal(reopened.r.u8(),1);assert.equal(reopened.r.u8(),0);assert.deepEqual(reopened.r.take(reopened.r.u16()),binary);reopened.r.end();
});

test('Outlook associated property streams and deletions obey the owning message save boundary', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await associatedMessage(c,inbox);
    await c.rop(0x0a,2,setProperties([[0x684c0102,Buffer.from('initial')]]));
    const saved=await c.rop(0x0c,0,new Writer().u8(2).u8(2));saved.r.u8();const mid=saved.r.u64();
    await c.rop(0x0b,2,deletePropertyFields([0x684c0000]));
    const missing=await c.rop(7,2,new Writer().u16(100).u16(0).u16(1).u32(0x684c0102));missing.r.u8();assert.equal(missing.r.u8(),10);assert.equal(missing.r.u32(),0x8004010f);
    const before=c.f.scope.list('mapiAssociatedMessages')[0];assert.equal(before.properties[0x684c].value,Buffer.from('initial').toString('base64'));
    await c.rop(0x2b,2,new Writer().u8(3).u32(0x684c0102).u8(2));
    const bytes=Buffer.from([0,13,255,0,64]);await c.rop(0x2d,3,new Writer().u16(bytes.length).bytes(bytes));await c.rop(0x5d,3);
    assert.equal(c.f.scope.get('mapiAssociatedMessages',before.id).properties[0x684c].value,before.properties[0x684c].value);
    await c.rop(0x0c,0,new Writer().u8(2).u8(2));
    await c.f.restart();const current=await mailboxSession(t,c.f);
    await current.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,inbox.id)).u8(0).u64(mid));
    const result=await current.rop(7,1,new Writer().u16(100).u16(0).u16(1).u32(0x684c0102));result.r.u8();assert.equal(result.r.u8(),0);assert.deepEqual(result.r.take(result.r.u16()),bytes);
});

test('Outlook associated edits detect conflicts, honor explicit ForceSave and cannot bypass read-only handles', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await associatedMessage(c,inbox);
    await c.rop(0x0a,2,setProperties([[0x68490003,1]]));const saved=await c.rop(0x0c,0,new Writer().u8(2).u8(2));saved.r.u8();const mid=saved.r.u64();
    await c.rop(3,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,inbox.id)).u8(1).u64(mid));
    await c.rop(0x0a,2,setProperties([[0x68490003,2]]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
    await c.rop(0x0a,3,setProperties([[0x68490003,3]]));await c.rop(0x0c,0,new Writer().u8(3).u8(2),0x80040109);
    assert.equal(c.f.scope.list('mapiAssociatedMessages')[0].properties[0x6849].value,2);
    await c.rop(0x0c,0,new Writer().u8(3).u8(14));assert.equal(c.f.scope.list('mapiAssociatedMessages')[0].properties[0x6849].value,3);
    await c.rop(0x0a,3,setProperties([[0x68490003,4]]));await c.rop(0x0c,0,new Writer().u8(3).u8(6));
    assert.equal(c.f.scope.list('mapiAssociatedMessages')[0].properties[0x6849].value,4);
    await c.rop(3,0,new Writer().u8(4).u16(1252).u64(fid(c.f.box,inbox.id)).u8(0).u64(mid));
    await c.rop(0x0a,4,setProperties([[0x68490003,99]]),0x80070005);await c.rop(0x0c,0,new Writer().u8(4).u8(4),0x80070005);
});

test('Outlook packed-row permission flags preserve cursor semantics and small outputs never invent an empty table', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.f.deliver('Packed row one');await c.f.deliver('Packed row two');
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(5,1,new Writer().u8(2).u8(0));await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x0037001f));
    const read=new Writer().u8(0x15).u8(0).u8(2).u8(2).u8(1).u16(1).finish();
    const tiny=ropResponse((await c.call('Execute',executeBody(read,c.handles,10+c.handles.length*4+10))).body).operations;
    assert.equal(tiny.u8(),0xff);const required=tiny.u16();assert.ok(required>10+c.handles.length*4+10);
    assert.equal((await c.rop(0x17,2)).r.u32(),0);
    const peek=await c.rop(0x15,2,new Writer().u8(3).u8(1).u16(1));assert.equal(peek.r.u8(),1);assert.equal(peek.r.u16(),1);
    assert.equal((await c.rop(0x17,2)).r.u32(),0);
    const first=ropResponse((await c.call('Execute',executeBody(read,c.handles,required))).body).operations;
    assert.equal(first.u8(),0x15);first.u8();assert.equal(first.u32(),0);assert.equal(first.u8(),1);assert.equal(first.u16(),1);
    assert.equal((await c.rop(0x17,2)).r.u32(),1);
    const last=await c.rop(0x15,2,new Writer().u8(2).u8(1).u16(1));assert.equal(last.r.u8(),2);assert.equal(last.r.u16(),1);
});

test('Outlook associated-message quotas reject oversized properties and mailbox publication without losing earlier values', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await associatedMessage(c,inbox);
    const value=Buffer.alloc(60000,7);await c.rop(0x0a,2,setProperties([[0x684c0102,value]]));
    const rejected=await c.rop(0x0a,2,setProperties([[0x684d0102,value]]));assert.equal(rejected.r.u16(),1);rejected.r.u16();rejected.r.u32();assert.equal(rejected.r.u32(),0x8007000e);
    await c.rop(0x0c,0,new Writer().u8(2).u8(2));const record=c.f.scope.list('mapiAssociatedMessages')[0];assert.ok(record.properties[0x684c]);assert.equal(record.properties[0x684d],undefined);
    for(let batch=0;batch<2;batch++)await c.f.scope.transaction('associated-quota:'+batch,()=>Array.from({length:16},(_,i)=>({collection:'mapiAssociatedMessages',id:'quota_'+batch+'_'+i,value:{folder:inbox.id,associated:true,subject:'Quota',properties:{1:{type:258,encoding:'base64',value:'A'.repeat(131000)}}}})));
    await associatedMessage(c,inbox,3);await c.rop(0x0a,3,setProperties([[0x684c0102,Buffer.alloc(2048)]]));
    const before=c.f.store.sequence;await c.rop(0x0c,0,new Writer().u8(3).u8(2),0x8007000e);assert.equal(c.f.store.sequence,before);assert.equal(c.f.scope.list('mapiAssociatedMessages').length,33);
});

test('Outlook named-property IDs survive restart and reverse correctly without changing native property IDs', async t => {
    const c = await mailboxSession(t);
    const common = '0820060000000000c000000000000046';
    const a = { nameKind: 0, guid: common, lid: 0x8501 };
    const b = { nameKind: 1, guid: common, name: 'Résumé' };
    const headers = { nameKind: 1, guid: '8603020000000000c000000000000046', name: 'X-Lab-Header' };
    const native = { nameKind: 0, guid: '2803020000000000c000000000000046', lid: 0x3001 };
    const unmapped = await c.rop(0x56, 0, nameRequest([a], 0));
    assert.equal(unmapped.r.u16(), 1); assert.equal(unmapped.r.u16(), 0); unmapped.r.end();
    const result = await c.rop(0x56, 0, nameRequest([a, b, headers, { ...headers, name: 'x-lab-header' }, native, a]));
    assert.equal(result.r.u16(), 6);
    const ids = Array.from({ length: 6 }, () => result.r.u16()); result.r.end();
    assert.ok(ids[0] > 0x8000 && ids[0] < 0xffff);
    assert.equal(new Set(ids.slice(0,3)).size, 3);
    assert.equal(ids[2], ids[3]); assert.equal(ids[4], 0x3001); assert.equal(ids[5], ids[0]);
    const reverse = await c.rop(0x55, 0, new Writer().u16(4).u16(ids[0]).u16(ids[1]).u16(0x3001).u16(0xfffe));
    assert.equal(reverse.r.u16(), 4);
    assert.equal(reverse.r.u8(), 0); assert.equal(reverse.r.take(16).toString('hex'), common); assert.equal(reverse.r.u32(), a.lid);
    assert.equal(reverse.r.u8(), 1); assert.equal(reverse.r.take(16).toString('hex'), common);
    const text = new Reader(reverse.r.take(reverse.r.u8())); assert.equal(text.string(true), 'Résumé'); text.end();
    assert.equal(reverse.r.u8(), 0); assert.equal(reverse.r.take(16).toString('hex'), native.guid); assert.equal(reverse.r.u32(), 0x3001);
    assert.equal(reverse.r.u8(), 255); reverse.r.end();
    const listed = await c.rop(0x56, 0, nameRequest([], 0));
    assert.equal(listed.r.u16(), 3); assert.deepEqual([listed.r.u16(),listed.r.u16(),listed.r.u16()], ids.slice(0,3)); listed.r.end();
    await c.f.store.checkpoint();
    await c.f.restart();
    const named = require('../server/coremx/mapi-names');
    assert.deepEqual(await named.ids(c.f.scope, [b,a], false), [ids[1],ids[0]]);
    assert.equal(c.f.scope.list('mapiNamedProperties').length, 3);
});

test('Outlook named-property registration is mailbox-scoped and serializes concurrent creation', async t => {
    const f = await fixture(t), named = require('../server/coremx/mapi-names');
    const a = { nameKind: 0, guid: '0820060000000000c000000000000046', lid: 1 };
    const b = { ...a, lid: 2 };
    const [first, second] = await Promise.all([named.ids(f.scope, [a,b], true), named.ids(f.scope, [b,a], true)]);
    assert.deepEqual(first, second.slice().reverse());
    assert.equal(f.scope.list('mapiNamedProperties').length, 2);
    const box = await f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const other = f.store.forMailbox(box.id);
    assert.equal((await named.ids(other, [b], true))[0], first[0]);
    assert.equal(named.names(f.scope, [first[0]])[0].lid, 1);
    assert.equal(named.names(other, [first[0]])[0].lid, 2);
});

test('Outlook named-property creation rejects undersized replies and malformed names before durable mutation', async t => {
    const c = await mailboxSession(t);
    const name = { nameKind: 0, guid: '0820060000000000c000000000000046', lid: 0x8501 };
    const op = new Writer().u8(0x56).u8(0).u8(0).bytes(nameRequest([name]).finish()).finish();
    const response = await c.call('Execute', executeBody(op, c.handles, 32));
    const r = new Reader(response.body); assert.equal(r.u32(), 0); assert.equal(r.u32(), 0x8007007a);
    assert.equal(c.f.scope.list('mapiNamedProperties').length, 0);
    const malformed = new Writer().u8(0x56).u8(0).u8(0).u8(2).u16(1).u8(1).bytes(Buffer.alloc(16)).u8(3).bytes(Buffer.from([65,0,0])).finish();
    const bad = await c.call('Execute', executeBody(malformed, c.handles));
    const error = new Reader(bad.body); assert.equal(error.u32(), 0); assert.equal(error.u32(), 0x80070057);
    assert.equal(c.f.scope.list('mapiNamedProperties').length, 0);
    const valid = await c.rop(0x56, 0, nameRequest([name]));
    assert.equal(valid.r.u16(), 1); assert.ok(valid.r.u16() > 0x8000);
});

test('Outlook Disconnect consumes only its auxiliary buffer and invalidates the mailbox context', async t => {
    const c = await client(t);
    await c.connect();
    const response = await c.call('Disconnect', new Writer().u32(0).finish());
    assert.equal(response.headers['x-responsecode'], '0');
    assert.equal((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).headers['x-responsecode'], '10');
});

test('Outlook named-property exhaustion never partially registers a request', async t => {
    const f = await fixture(t), named = require('../server/coremx/mapi-names');
    const crypto = require('node:crypto');
    const guid = '0820060000000000c000000000000046';
    for (let start = 0; start < 4095; start += 500) {
        await f.scope.transaction('named-quota-fixture:' + start, () => Array.from({ length: Math.min(500,4095-start) }, (_,offset) => {
            const name = { nameKind: 0, guid, lid: start+offset };
            return { collection:'mapiNamedProperties', id:crypto.createHash('sha256').update(JSON.stringify(name)).digest('hex'), value:{ ...name, propertyId:0x8001+start+offset } };
        }));
    }
    await assert.rejects(named.ids(f.scope, [{ nameKind:0,guid,lid:5000 },{ nameKind:0,guid,lid:5001 }],true), error => error.mapiCode === 0x8007000e);
    assert.equal(f.scope.list('mapiNamedProperties').length,4095);
    assert.equal(f.store.failed,false);
});

test('Outlook named-property writes require a durable acknowledgement and recheck credential revocation', async t => {
    const f = await fixture(t), named = require('../server/coremx/mapi-names');
    const name = { nameKind:0,guid:'0820060000000000c000000000000046',lid:0x8501 };
    await f.mail.revokeDevice(f.auth.device.id);
    await assert.rejects(f.store.withContext({ auth:f.auth }, () => named.ids(f.scope,[name],true)), /Device unavailable/);
    assert.equal(f.scope.list('mapiNamedProperties').length,0);
    f.store.kv.setDurable = async () => { throw new Error('Synthetic durable write failure'); };
    await assert.rejects(named.ids(f.scope,[name],true), /Synthetic durable write failure/);
    assert.equal(f.store.failed,true);
    assert.equal(f.scope.list('mapiNamedProperties').length,0);
});

test('Opt-in MAPI diagnostics contain operation metadata without credentials, DNs or property-name strings', async t => {
    const c = await mailboxSession(t);
    const lines = [], original = console.error;let message,openedHandle;
    console.error = (...args) => lines.push(args.join(' '));
    try {
        c.f.mail.configuration = { mapiDiagnostics:true };
        const name = { nameKind:1,guid:'0820060000000000c000000000000046',name:'Private field name' };
        await c.rop(0x56, 0, nameRequest([name]));
        await c.call('PrivateSecretMethod');
        await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));
        const body=Buffer.from('Private unsupported transfer body');await uploadPut(c,new Writer().u32(0x10090102).u32(body.length).bytes(body).finish(),0x80040102);
        await c.draft();await c.rop(0x23,1,new Writer().u8(2));
        await c.rop(10,2,setProperties([[0x3707001f,'Private attachment filename.bin']]));
        await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.rop(0x21,1,new Writer().u8(3).u8(0));
        await c.rop(0x12,3,new Writer().u8(0).u16(2).u32(0x3707001f).u32(0x1234001f));
        await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(10));
        await c.save();message=c.f.scope.list('messages')[0];
        await c.rop(3,0,openMessageFields(c,message,5));openedHandle=c.handles[5];await c.rop(1,5);
        await c.rop(0x29,0,new Writer().u8(4).u16(0x10).u8(0).u64(fid(c.f.box,message.folder)).u64(fid(c.f.box,message.id)));
        await c.f.scope.transaction('private-diagnostic-change',scope=>[{collection:'messages',id:message.id,value:{...scope.get('messages',message.id),subject:'Private diagnostic subject'}}]);
        await c.rop(0x7b,0);
    } finally { console.error = original; }
    const text = lines.join('\n');
    assert.match(text,/"rop":"56"/);
    assert.match(text,/"nameCount":1/);
    assert.match(text,/"transferPropertyTag":"10090102"/);
    assert.match(text,/"event":"attachment-row-properties"/);assert.match(text,/"missingTags":\["1234001f"\]/);
    const events=lines.filter(line=>line.startsWith('[coremx-mapi] ')).map(line=>JSON.parse(line.slice('[coremx-mapi] '.length)));
    assert.ok(events.some(event=>event.rop==='3'&&event.outputInstance?.handle===openedHandle&&event.outputInstance.type==='message'));
    assert.ok(events.some(event=>event.rop==='1'&&event.inputInstance?.handle===openedHandle&&event.inputInstance.type==='message'));
    assert.ok(events.some(event=>event.event==='notification-delivery'&&event.targets?.some(target=>/^[a-f0-9]{12}$/.test(target.message))));
    for (const forbidden of [c.authorization,dn(c.f.box),message.id,fid(c.f.box,message.id).toString(),'Private field name','PrivateSecretMethod','Private unsupported transfer body','Private attachment filename.bin','Private diagnostic subject']) assert.equal(text.includes(forbidden),false);
});

test('Outlook folder client metadata commits durably, reads back exactly and cannot replace service-owned properties', async t => {
    const c = await mailboxSession(t);
    const inbox = c.f.scope.list('folders', f => f.type === 2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const payload = Buffer.from([0,255,128,1,2,3,0]);
    const set = await c.rop(10,1,setProperties([[0x7c040102,payload],[0x36020003,999]]));
    assert.equal(set.r.u16(),1); assert.equal(set.r.u16(),1); assert.equal(set.r.u32(),0x36020003); assert.equal(set.r.u32(),0x80040102); set.r.end();
    const read = await c.rop(7,1,new Writer().u16(4096).u16(1).u16(2).u32(0x7c040102).u32(0x36020003));
    assert.equal(read.r.u8(),1); assert.equal(read.r.u8(),0); assert.deepEqual(read.r.take(read.r.u16()),payload);
    assert.equal(read.r.u8(),0); assert.equal(read.r.u32(),0); read.r.end();
    await c.f.store.checkpoint(); await c.f.restart();
    const props = require('../server/coremx/mapi-object-properties');
    assert.deepEqual(props.read(c.f.scope,{ type:'folder',id:inbox.id },0x7c040102),payload);
    const bob = await c.f.mail.createMailbox({ email:'bob@example.test',owner:'bob' });
    assert.equal(props.read(c.f.store.forMailbox(bob.id),{ type:'folder',id:inbox.id },0x7c040102),undefined);
});

test('Outlook folder-property writes reserve reply space and reject stale objects without publication', async t => {
    const c = await mailboxSession(t);
    const inbox = c.f.scope.list('folders', f => f.type === 2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const properties = setProperties([[0x7c040102,Buffer.from('private client metadata')]]);
    const wire = new Writer().u8(10).u8(0).u8(1).bytes(properties.finish()).finish();
    const rejected = await c.call('Execute',executeBody(wire,c.handles,32));
    const r = new Reader(rejected.body); assert.equal(r.u32(),0); assert.equal(r.u32(),0x8007007a);
    assert.equal(c.f.scope.list('mapiObjectProperties').length,0);
    const props = require('../server/coremx/mapi-object-properties');
    await assert.rejects(props.set(c.f.scope,{ type:'folder',id:'deleted-folder' },[{ tag:0x7c040102,value:Buffer.from('x') }],()=>false),error=>error.mapiCode===0x8004010f);
    assert.equal(c.f.scope.list('mapiObjectProperties').length,0);
});

test('Outlook folder client metadata enforces per-object bounds and collects removed folder state', async t => {
    const f = await fixture(t), props = require('../server/coremx/mapi-object-properties');
    const root = { type:'folder',id:'mapi_root' }, old = { type:'folder',id:'removed-folder' };
    const payload = Buffer.alloc(65500,7);
    const [namedId] = await require('../server/coremx/mapi-names').ids(f.scope,[{ nameKind:0,guid:'0820060000000000c000000000000046',lid:0x8501 }],true);
    const secondTag = namedId * 65536 + 258;
    assert.deepEqual(await props.set(f.scope,old,[{ tag:0x7c040102,value:payload }],()=>true),[]);
    const problems = await props.set(f.scope,root,[{ tag:0x7c040102,value:payload },{ tag:secondTag,value:payload }],(_,o)=>o.id!=='removed-folder');
    assert.equal(problems.length,1); assert.equal(problems[0].tag,secondTag); assert.equal(problems[0].code,0x8007000e);
    assert.equal(f.scope.list('mapiObjectProperties').length,1);
    assert.equal(props.read(f.scope,old,0x7c040102),undefined);
    assert.deepEqual(props.read(f.scope,root,0x7c040102),payload);
});

test('Outlook local replica ranges use big-endian counters, replay exactly and remain reserved after restart', async t => {
    const c = await mailboxSession(t);
    const first = await c.rop(0x7f,0,new Writer().u32(65536));
    const replica = first.r.take(16);
    assert.notDeepEqual(replica,require('../server/coremx/mapi-binary').guid(c.f.box.id));
    assert.equal(first.r.take(6).toString('hex'),'000000000001'); first.r.end();
    const before = c.f.scope.get('mapiReplicaState','local');
    const replay = await c.call('Execute',first.wire,{ ...first.response.request,body:Readable.from([first.wire]) });
    assert.deepEqual(replay.raw,first.response.raw);
    assert.deepEqual(c.f.scope.get('mapiReplicaState','local'),before);
    await c.f.store.checkpoint(); await c.f.restart();
    const next = await require('../server/coremx/mapi-replicas').allocate(c.f.scope,512);
    assert.deepEqual(require('../server/coremx/mapi-binary').guid(next.guid),replica);
    assert.equal(next.first,65537); assert.equal(next.globalCount.toString('hex'),'000000010001');
});

test('Outlook replica ranges serialize concurrent allocation and never wrap or consume rejected requests', async t => {
    const f = await fixture(t), replicas = require('../server/coremx/mapi-replicas');
    const ranges = await Promise.all([replicas.allocate(f.scope,512),replicas.allocate(f.scope,65536)]);
    assert.equal(ranges[0].guid,ranges[1].guid); assert.equal(ranges[1].first,ranges[0].first+512);
    const prior = f.scope.get('mapiReplicaState','local');
    for (const count of [0,65537,-1]) await assert.rejects(replicas.allocate(f.scope,count),error=>error.mapiCode===0x80070057);
    assert.deepEqual(f.scope.get('mapiReplicaState','local'),prior);
    await f.scope.transaction('replica-exhaustion-fixture',()=>[{ collection:'mapiReplicaState',id:'local',value:{ guid:prior.guid,next:0xffffffffffff } }]);
    await assert.rejects(replicas.allocate(f.scope,2),error=>error.mapiCode===0x8007000e);
    assert.equal((await replicas.allocate(f.scope,1)).globalCount.toString('hex'),'ffffffffffff');
    await assert.rejects(replicas.allocate(f.scope,1),error=>error.mapiCode===0x8007000e);
    assert.equal(f.store.failed,false);
});

test('Outlook replica allocation cannot reuse a range after an uncertain durable head acknowledgement', async t => {
    const f = await fixture(t), replicas = require('../server/coremx/mapi-replicas');
    const write = f.store.kv.setDurable.bind(f.store.kv);
    f.store.kv.setDurable = async (key,value) => { await write(key,value); if (key==='coremx:v2:head') throw new Error('Synthetic lost head acknowledgement'); };
    await assert.rejects(replicas.allocate(f.scope,512),/Synthetic lost head acknowledgement/);
    assert.equal(f.store.failed,true); assert.equal(f.scope.get('mapiReplicaState','local'),null);
    f.store.kv.setDurable = write;
    await f.restart();
    const next = await replicas.allocate(f.scope,512);
    assert.equal(next.first,513);
});
test('MAPI Connect, Logon and folder property reads use binary wire formats and mailbox data', async (t) => {
    const c = await client(t);
    const connected = await c.connect();
    assert.equal(connected.headers['x-responsecode'], '0');
    assert.match(connected.headers['x-serverapplication'], /^Exchange\/15\.\d{2}\.\d{4}\.\d{3}$/);
    assert.match(connected.raw.toString('latin1').split('\r\n\r\n')[0], /X-StartTime: [A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT/);
    const connect = new Reader(connected.body);
    assert.equal(connect.u32(), 0);
    assert.equal(connect.u32(), 0);
    connect.take(12);
    assert.equal(connect.string(), '/o=CoreMX/ou=Mail/cn=Recipients/');
    assert.equal(connect.string(true), c.f.box.email);
    assert.equal(connect.u32(), 0);
    connect.end();
    const result = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    assert.equal(result.operations.u8(), 0xfe);
    assert.equal(result.operations.u8(), 0);
    assert.equal(result.operations.u32(), 0);
    const inbox = c.f.scope.list('folders', (folder) => folder.type === 2)[0];
    const ops = new Writer()
        .u8(2)
        .u8(0)
        .u8(0)
        .u8(1)
        .u64(fid(c.f.box, inbox.id))
        .u8(0)
        .u8(7)
        .u8(0)
        .u8(1)
        .u16(4096)
        .u16(1)
        .u16(1)
        .u32(0x3001001f)
        .finish();
    const read = ropResponse(
        (await c.call('Execute', executeBody(ops, [...result.handles, 0xffffffff]))).body
    );
    assert.deepEqual(read.operations.take(8), Buffer.from('0201000000000000', 'hex'));
    assert.deepEqual(read.operations.take(8), Buffer.from('0701000000000100', 'hex'));
    assert.equal(read.operations.string(true), 'Inbox');
    read.operations.end();
});
test('MAPI reconnect replaces only its authenticated endpoint context without exhausting the device limit', async t => {
    const c = await client(t);
    const first = await c.connect();
    assert.match(first.headers['set-cookie'], /Path=\/mapi\/emsmdb\//);
    const second = await c.connect();
    const originalCookies = second.request.headers.find(([key]) => key === 'cookie')[1];
    for (let index = 0; index < 8; index++) assert.equal((await c.connect()).headers['x-responsecode'], '0');
    const stale = await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]), {
        headers: first.request.headers.map(([key, value]) => [key, key === 'cookie' ? originalCookies : key === 'x-requesttype' ? 'Execute' : value])
    });
    assert.equal(stale.headers['x-responsecode'], '10');
    const directory = await c.call('Bind', new Writer().u32(0).u8(0).u32(0).finish(), { target: '/mapi/nspi/' });
    assert.match(directory.headers['set-cookie'], /Path=\/mapi\/nspi\//);
    const malformed = await c.call('Bind', Buffer.alloc(0), { target: '/mapi/nspi/' });
    assert.equal(malformed.headers['x-responsecode'], '12');
    assert.equal((await c.call('DNToMId', new Writer().u32(0).u8(0).u32(0).finish(), { target: '/mapi/nspi/' })).headers['x-responsecode'], '0');
});

test('Outlook restart contexts remain usable within bounded per-device and global capacity', async t => {
    const f=await fixture(t),{Mapi}=require('../server/coremx/mapi'),mapi=new Mapi(f.mail);
    const devices=await Promise.all(['first','second','third'].map(name=>f.mail.issueDevice(f.box,name,'mapi')));
    let serial=0;
    const call=async(device,type='Connect',cookie='',endpoint='mail')=>{
        const bytes=type==='PING'?Buffer.alloc(0):endpoint==='mail'
            ?new Writer().string(dn(f.box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish()
            :new Writer().u32(0).u8(0).u32(0).finish();
        return mapi.handle({method:'POST',target:'/mapi/'+(endpoint==='mail'?'emsmdb':'nspi')+'/',peer:'local-test'},
            {authorization:'Basic '+Buffer.from(f.box.email+':'+device.secret).toString('base64'),
                'content-type':'application/mapi-http','x-requesttype':type,'x-requestid':'capacity:'+ ++serial,cookie},bytes);
    };
    const cookie=response=>response.headers.filter(([name])=>name==='set-cookie').map(([,value])=>value.split(';')[0]).join('; ');
    const first=[];
    for(let i=0;i<16;i++) {
        const response=await call(devices[0],i%2?'Bind':'Connect','',i%2?'directory':'mail');
        assert.equal(response.status,200);assert.equal(Object.fromEntries(response.headers)['x-responsecode'],'0');first.push(response);
    }
    assert.equal(mapi.sessions.size,16);
    assert.equal((await call(devices[0])).status,503,'Do not evict live contexts to admit another');
    assert.equal(Object.fromEntries((await call(devices[0],'PING',cookie(first[0]))).headers)['x-responsecode'],'0');
    const replacement=await call(devices[0],'Connect',cookie(first[0]));
    assert.equal(replacement.status,200);assert.equal(mapi.sessions.size,16,'Authenticated replacement needs no extra slot');
    assert.equal(Object.fromEntries((await call(devices[0],'PING',cookie(first[0]))).headers)['x-responsecode'],'10');
    assert.equal(Object.fromEntries((await call(devices[0],'PING',cookie(first[1]),'directory')).headers)['x-responsecode'],'0');
    for(let i=0;i<16;i++)assert.equal((await call(devices[1])).status,200);
    assert.equal(mapi.sessions.size,32);assert.equal((await call(devices[2])).status,503,'Global bound remains enforced');
    const expired=[...mapi.sessions.values()].find(session=>session.device===devices[0].id&&session.endpoint==='mail');
    expired.expires=Date.now()-1;
    assert.equal((await call(devices[2])).status,200,'Only expired idle contexts are reclaimed');
    assert.equal(mapi.sessions.size,32);assert.equal(mapi.sessions.has(expired.id),false);
    for(const session of [...mapi.sessions.values()])mapi.drop(session);
});

test('MAPI retries replay exact responses and changed bodies cannot reuse old sequence cookies', async (t) => {
    const c = await client(t);
    await c.connect();
    const first = await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]));
    const replay = await c.call('Execute', Buffer.alloc(0), {
        ...first.request,
        body: Readable.from([executeBody(logon(c.f.box), [0xffffffff])])
    });
    assert.deepEqual(replay.raw, first.raw);
    const bad = await c.call('Execute', Buffer.alloc(0), {
        ...first.request,
        body: Readable.from([Buffer.alloc(1)])
    });
    assert.equal(bad.headers['x-responsecode'], '15');
});
test('MAPI rejects foreign mailbox logons, revoked credentials and malformed ROP batches', async (t) => {
    const c = await client(t);
    await c.connect();
    const other = await c.f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    const response = ropResponse((await c.call('Execute', executeBody(logon(other), [0xffffffff]))).body);
    response.operations.take(2);
    assert.equal(response.operations.u32(), 0x80070005);
    const malformed = await c.call('Execute', executeBody(Buffer.from([2, 0, 0]), [0xffffffff]));
    assert.equal(malformed.headers['x-responsecode'], '12');
    const device = c.f.store.list('devices', (d) => d.protocol === 'mapi')[0];
    await c.f.mail.revokeDevice(device.id);
    assert.equal((await c.call('PING')).status, 401);
});
test('MAPI stays disabled by default and ActiveSync credentials cannot access it', async (t) => {
    const c = await client(t);
    const disabled = createHttpHandler({}, c.f.mail, { publicOrigin: 'https://mail.test' });
    const response = await disabled({
        method: 'POST',
        target: '/mapi/emsmdb/',
        headers: [],
        body: Readable.from([]),
        signal: new AbortController().signal
    });
    assert.equal(response.status, 503);
    for await (const chunk of response.body) {
    }
    const eas = await c.f.mail.issueDevice(c.f.box, 'phone');
    const auth = 'Basic ' + Buffer.from(c.f.box.email + ':' + eas.secret).toString('base64');
    const denied = await c.call('PING', Buffer.alloc(0), {
        headers: [
            ['authorization', auth],
            ['content-type', 'application/mapi-http'],
            ['x-requesttype', 'PING'],
            ['x-requestid', '1']
        ]
    });
    assert.equal(denied.status, 401);
});
test('MAPI discovery advertises scoped mailbox and address-book endpoints only with an explicit capability', async (t) => {
    const c = await client(t);
    const body = Buffer.from(
        `<Autodiscover><Request><EMailAddress>${c.f.box.email}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`
    );
    const response = await c.call('Connect', body, {
        target: '/Autodiscover/Autodiscover.xml',
        headers: [
            ['authorization', c.authorization],
            ['x-mapihttpcapability', '1']
        ]
    });
    assert.equal(response.status, 200);
    assert.match(response.raw.toString(), /Protocol Type="mapiHttp"/);
    assert.match(response.raw.toString(), /\/mapi\/emsmdb\//);
    assert.match(response.raw.toString(), /\/mapi\/nspi\//);
});

test('MAPI creates, saves and submits a draft with SMTP recipients through the durable outbox', async (t) => {
    const c = await client(t);
    await c.connect();
    const initial = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    const folder = c.f.scope.list('folders', (f) => f.type === 3)[0];
    const recipient = new Writer().u16(0x020b).string('bob@example.test', true).u16(0).u8(0).finish();
    const props = new Writer()
        .u16(2)
        .u32(0x0037001f)
        .string('MAPI draft', true)
        .u32(0x1000001f)
        .string('MAPI body', true)
        .finish();
    const ops = new Writer()
        .u8(6)
        .u8(0)
        .u8(0)
        .u8(1)
        .u16(1252)
        .u64(fid(c.f.box, folder.id))
        .u8(0)
        .u8(10)
        .u8(0)
        .u8(1)
        .u16(props.length)
        .bytes(props)
        .u8(14)
        .u8(0)
        .u8(1)
        .u16(0)
        .u16(1)
        .u32(0)
        .u8(1)
        .u16(recipient.length)
        .bytes(recipient)
        .u8(12)
        .u8(0)
        .u8(1)
        .u8(1)
        .u8(2)
        .finish();
    const tooSmall = new Reader(
        (await c.call('Execute', executeBody(ops, [...initial.handles, 0xffffffff], 16))).body
    );
    assert.equal(tooSmall.u32(), 0);
    assert.equal(tooSmall.u32(), 0x8007007a);
    assert.equal(c.f.scope.list('messages', (m) => m.draft).length, 0);
    const saved = ropResponse(
        (await c.call('Execute', executeBody(ops, [...initial.handles, 0xffffffff]))).body
    );
    const draft = c.f.scope.list('messages', (m) => m.draft)[0];
    assert.equal(draft.subject, 'MAPI draft');
    assert.equal(draft.folder, folder.id);
    assert.equal(draft.to, 'bob@example.test');
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(draft.blob))).text.trim(), 'MAPI body');
    const submit = Buffer.from([0x32, 0, 1, 0]);
    const sent = ropResponse((await c.call('Execute', executeBody(submit, saved.handles))).body);
    assert.deepEqual(sent.operations.take(6), Buffer.from('320100000000', 'hex'));
    assert.equal(c.f.scope.list('outbox').length, 1);
    assert.equal(c.f.scope.get('messages', draft.id), null);
    await c.f.mail.flushOutbox({
        sendMail: async (message) => {
            assert.deepEqual(message.envelope.to, ['bob@example.test']);
            return { accepted: ['bob@example.test'], rejected: [] };
        }
    });
    assert.equal(c.f.scope.list('messages', (m) => m.subject === 'MAPI draft').length, 1);
});

test('MAPI strings preserve Windows-1252 and UTF-16 values', () => {
    const text = 'Price €10 — café';
    for (const unicode of [false, true]) {
        const encoded = new Writer().string(text, unicode).finish();
        assert.equal(new Reader(encoded).string(unicode), text);
        if (!unicode) assert.equal(encoded[6], 0x80);
    }
});

test('MAPI repeated oversized properties stay bounded and parse the MIME only once', async (t) => {
    const c = await client(t);
    const message = await c.f.deliver('large', new Date(), 'x'.repeat(100000));
    await c.connect();
    const initial = ropResponse((await c.call('Execute', executeBody(logon(c.f.box), [0xffffffff]))).body);
    const ops = new Writer()
        .u8(3)
        .u8(0)
        .u8(0)
        .u8(1)
        .u16(1252)
        .u64(fid(c.f.box, message.folder))
        .u8(0)
        .u64(fid(c.f.box, message.id))
        .u8(7)
        .u8(0)
        .u8(1)
        .u16(4096)
        .u16(1)
        .u16(100);
    for (let index = 0; index < 100; index++) ops.u32(0x1000001f);
    const parse = c.f.mail.parse.bind(c.f.mail);
    let reads = 0;
    c.f.mail.parse = async (bytes) => {
        reads++;
        return parse(bytes);
    };
    const response = await c.call('Execute', executeBody(ops.finish(), [...initial.handles, 0xffffffff]));
    ropResponse(response.body);
    assert.equal(reads, 1);
    assert.ok(response.body.length < 1024);
});

test('MAPI NSPI Bind and QueryRows return the visible organization directory', async (t) => {
    const c = await client(t);
    const bind = new Writer().u32(0).u8(0).u32(0).finish();
    assert.equal((await c.call('Bind', bind, { target: '/mapi/nspi/' })).headers['x-responsecode'], '0');
    const query = new Writer()
        .u32(0)
        .u8(0)
        .u32(0)
        .u32(10)
        .u8(1)
        .u32(2)
        .u32(0x3001001f)
        .u32(0x39fe001f)
        .u32(0)
        .finish();
    const response = await c.call('QueryRows', query, { target: '/mapi/nspi/' });
    assert.equal(response.headers['x-responsecode'], '0');
    const r = new Reader(response.body);
    assert.equal(r.u32(), 0);
    assert.equal(r.u32(), 0);
    assert.equal(r.u8(), 255);
    r.take(36);
    assert.equal(r.u8(), 255);
    assert.equal(r.u32(), 2);
    r.take(8);
    assert.equal(r.u32(), 1);
    assert.equal(r.u8(), 1);
    for (let i = 0; i < 2; i++) {
        assert.equal(r.u8(), 0);
        assert.equal(r.u8(), 255);
        assert.equal(r.string(true), c.f.box.email);
    }
    assert.equal(r.u32(), 0);
    r.end();
});

function templateRequest({flags=1,type=0,dn=null,codepage=1252,locale=2057}={}) {
    const w=new Writer().u32(flags).u32(type).u8(dn===null?0:255);if(dn!==null)w.string(dn);return w.u32(codepage).u32(locale).u32(0).finish();
}
function templateResponse(bytes) {
    const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32(),codepage=r.u32(),properties=[];
    if(r.u8())for(let i=0,n=r.u32();i<n;i++){const tag=r.u32();assert.equal(r.u8(),255);properties.push({tag,value:(tag&0xffff)===258?Buffer.from(r.take(r.u32())):r.string()});}
    assert.equal(r.u32(),0);r.end();return {error,codepage,properties};
}
test('Outlook directory details template has bounded independent offsets, read-only fields and real Unicode property bindings',async t=>{
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const wire=templateRequest(),response=await c.call('GetTemplateInfo',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const parsed=templateResponse(response.body);assert.equal(parsed.error,0);assert.equal(parsed.codepage,1252);assert.equal(parsed.properties.length,1);assert.equal(parsed.properties[0].tag,0x00010102);
    const data=parsed.properties[0].value,r=new Reader(data);assert.equal(r.u32(),1);const count=r.u32();assert.equal(count,15);const fields=[],strings=[];
    for(let i=0;i<count;i++) {
        const row=Array.from({length:9},()=>r.u32()),[x,width,y,height,type,flags,tag,size,offset]=row;assert.ok(offset>=8+count*36&&offset<data.length);const end=data.indexOf(0,offset);assert.ok(end>=offset);const text=data.subarray(offset,end).toString('latin1');strings.push(text);
        if(i===0){assert.equal(type,8);assert.equal(text,'General');continue;}
        assert.ok(x+width<=400&&y+height<=200);
        if(type===1){assert.equal(flags&2,0);assert.equal(flags&8,0);assert.equal(size,8192);assert.equal(text,'*');assert.equal(tag&0xffff,31);fields.push(tag);assert.equal(typeof require('../server/coremx/mapi-directory').property({id:c.f.box.id,email:c.f.box.email,name:'Zoë — café'},tag).value,'string');}
        else{assert.equal(type,0);assert.equal(tag,0);assert.ok(text.endsWith(':'));}
    }
    assert.equal(r.offset,8+count*36);assert.deepEqual(fields,[0x3001001f,0x39fe001f,0x3a00001f,0x3a06001f,0x3a11001f,0x3a16001f,0x3a08001f]);assert.ok(data.length<4096);
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);
});
test('Outlook directory templates reject unsupported locales, codepages, scripts and hidden DNs without publishing a row',async t=>{
    const c=await client(t),hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});await c.f.store.transaction('hide-template-dn',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,hiddenFromAddressBook:true}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const {dn}=require('../server/coremx/mapi-identifiers');
    for(const [options,code] of [[{codepage:1200},0x8004011e],[{locale:1041},0x8004011f],[{type:1},0x8004011f],[{dn:dn(hidden)},0x8004011f],[{dn:'/unknown'},0x8004011f],[{flags:5},0x80040102]]) {
        const response=await c.call('GetTemplateInfo',templateRequest(options),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=templateResponse(response.body);assert.equal(result.error,code);assert.deepEqual(result.properties,[]);
    }
    const byDn=templateResponse((await c.call('GetTemplateInfo',templateRequest({dn:dn(c.f.box).toUpperCase(),type:123,locale:123}),{target:'/mapi/nspi/'})).body);assert.equal(byDn.error,0);assert.equal(byDn.properties.length,1);
    const ignored=templateResponse((await c.call('GetTemplateInfo',templateRequest({flags:0x80000011}),{target:'/mapi/nspi/'})).body);assert.equal(ignored.error,0);assert.equal(ignored.properties[1].tag,0x3002001e);assert.equal(ignored.properties[1].value,'EX');
    assert.equal((await c.call('GetTemplateInfo',new Writer().u32(1).finish(),{target:'/mapi/nspi/'})).headers['x-responsecode'],'12');
    const directory=require('../server/coremx/mapi-directory'),entry={id:c.f.box.id,email:c.f.box.email,name:'Zoë — café'};assert.deepEqual(directory.property(entry,0x39020102).value,directory.property(entry,0x0fff0102).value);assert.equal(directory.property(entry,0x3f080003).value,0);assert.equal(directory.property(entry,0x39ff001f).value,entry.name);
});
function seekRequest(target,{stat=[0,0,0,0,0,0,1252,2057,1033],ids=null,columns=[0x39fe001f],tag=0x3001001f}={}) {
    const w=new Writer().u32(0).u8(255);for(const n of stat)w.u32(n>>>0);w.u8(target===null?0:255);if(target!==null){w.u32(tag);if((tag&0xffff)===3)w.u32(target);else w.u8(255).string(target,(tag&0xffff)===31);}
    w.u8(ids===null?0:255);if(ids!==null){w.u32(ids.length);for(const id of ids)w.u32(id);}w.u8(columns===null?0:255);if(columns!==null){w.u32(columns.length);for(const column of columns)w.u32(column);}return w.u32(0).finish();
}
function seekResponse(bytes) {
    const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32();assert.equal(r.u8(),255);const stat=Array.from({length:9},()=>r.u32());let rows=null;
    if(r.u8()){assert.equal(r.u32(),1);assert.equal(r.u32(),0x39fe001f);rows=Array.from({length:r.u32()},()=>{assert.equal(r.u8(),1);assert.equal(r.u8(),0);assert.equal(r.u8(),255);return r.string(true);});}
    assert.equal(r.u32(),0);r.end();return {error,stat,rows};
}
test('Outlook NSPI SeekEntries returns sorted lower-bound rows while leaving the cursor on the qualifying record',async t=>{
    const c=await client(t),a=await c.f.mail.createMailbox({email:'aaron@example.test',owner:'aaron'}),b=await c.f.mail.createMailbox({email:'bob@example.test',owner:'bob'}),z=await c.f.mail.createMailbox({email:'zoe@example.test',owner:'zoe'});await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const mid=require('../server/coremx/mapi-directory').mid,stat=[0,0,2,77,800,999,1252,2057,1033],wire=seekRequest('BOB',{stat}),response=await c.call('SeekEntries',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=seekResponse(response.body);assert.equal(result.error,0);assert.deepEqual(result.stat,[0,0,mid(b),77,2,4,1252,2057,1033]);assert.deepEqual(result.rows,[b.email,z.email]);
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);
    const between=seekResponse((await c.call('SeekEntries',seekRequest('baz'),{target:'/mapi/nspi/'})).body);assert.equal(between.stat[2],mid(b));assert.deepEqual(between.rows,[b.email,z.email]);
    const first=seekResponse((await c.call('SeekEntries',seekRequest('',{columns:null,tag:0x3001001e}),{target:'/mapi/nspi/'})).body);assert.equal(first.stat[2],mid(a));assert.equal(first.rows,null);
});
test('Outlook NSPI SeekEntries respects explicit table membership and accurate positions without advancing past returned rows',async t=>{
    const c=await client(t),a=await c.f.mail.createMailbox({email:'aaron@example.test',owner:'aaron'}),b=await c.f.mail.createMailbox({email:'bob@example.test',owner:'bob'}),z=await c.f.mail.createMailbox({email:'zoe@example.test',owner:'zoe'});await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const mid=require('../server/coremx/mapi-directory').mid,ids=[a,b,z].map(mid),result=seekResponse((await c.call('SeekEntries',seekRequest('alice',{ids}),{target:'/mapi/nspi/'})).body);assert.equal(result.error,0);assert.equal(result.stat[2],mid(b));assert.equal(result.stat[4],1);assert.equal(result.stat[5],3);assert.deepEqual(result.rows,[b.email,z.email]);
});
test('Outlook NSPI SeekEntries errors retain STAT and never leak hidden or invalid explicit-table entries',async t=>{
    const c=await client(t),hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});await c.f.store.transaction('hide-seek',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,hiddenFromAddressBook:true}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const mid=require('../server/coremx/mapi-directory').mid,base=[0,0,2,1,2,5,1252,2057,1033];
    for(const [target,options,code] of [['zzzz',{},0x8004010f],['a',{ids:[]},0x8004010f],['a',{ids:[mid(hidden)]},0x80040405],['a',{ids:[mid(c.f.box),mid(c.f.box)]},0x80040405],['a',{stat:base.map((n,i)=>i===6?1200:n)},0x8004011e],['a',{stat:base.map((n,i)=>i===1?99:n)},0x80040405],['a',{stat:base.map((n,i)=>i===0?999:n)},0x80004005],[42,{tag:0x30000003},0x80004005],[null,{},0x80004005]]) {
        const stat=options.stat||base,response=await c.call('SeekEntries',seekRequest(target,{...options,stat}),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=seekResponse(response.body);assert.equal(result.error,code);assert.deepEqual(result.stat,stat);assert.equal(result.rows,null);
    }
    assert.equal((await c.call('SeekEntries',new Writer().u32(0).u8(0).u8(255).u32(0x3001001f).u8(2).finish(),{target:'/mapi/nspi/'})).headers['x-responsecode'],'12');
});
test('Outlook NSPI QueryRows consumes negative movement when returning rows and cannot repeat the GAL at end',async t=>{
    const c=await client(t);for(const name of ['aaron','bob','zoe'])await c.f.mail.createMailbox({email:name+'@example.test',owner:name});await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const request=stat=>{const w=new Writer().u32(2).u8(255);for(const n of stat)w.u32(n>>>0);return w.u32(0).u32(20).u8(255).u32(1).u32(0x39fe001f).u32(0).finish();};
    const stat=[0,0,2,-4,4,4,1252,2057,1033],first=seekResponse((await c.call('QueryRows',request(stat),{target:'/mapi/nspi/'})).body);assert.equal(first.error,0);assert.equal(first.rows.length,4);assert.equal(first.stat[2],2);assert.equal(first.stat[3],0);assert.equal(first.stat[4],4);assert.equal(first.stat[5],4);
    const next=seekResponse((await c.call('QueryRows',request(first.stat),{target:'/mapi/nspi/'})).body);assert.equal(next.error,0);assert.deepEqual(next.rows,[]);assert.equal(next.stat[3],0);assert.equal(next.stat[2],2);
    const overshoot=seekResponse((await c.call('QueryRows',request([0,0,2,-28,4,4,1252,2057,1033]),{target:'/mapi/nspi/'})).body);assert.equal(overshoot.rows.length,4);assert.equal(overshoot.stat[3],0);assert.equal(overshoot.stat[4],4);assert.equal(overshoot.stat[5],4);
});
function updateStatRequest(stat,delta=true) {
    const w=new Writer().u32(12345).u8(stat?255:0);if(stat)for(const n of stat)w.u32(n>>>0);return w.u8(delta?255:0).u32(0).finish();
}
function updateStatResponse(bytes) {
    const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32(),stat=r.u8()?Array.from({length:9},()=>r.u32()):null,delta=r.u8()?(r.u32()|0):null;assert.equal(r.u32(),0);r.end();return {error,stat,delta};
}
test('Outlook NSPI UpdateStat positions sorted visible GAL entries, clamps signed movement and replays exactly',async t=>{
    const c=await client(t),a=await c.f.mail.createMailbox({email:'aaron@example.test',owner:'aaron'}),z=await c.f.mail.createMailbox({email:'zoe@example.test',owner:'zoe'}),hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});
    await c.f.store.transaction('hide-update-stat',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,hiddenFromAddressBook:true}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const mid=require('../server/coremx/mapi-directory').mid,stat=[0,0,0,1,999,999,1252,2057,1033],wire=updateStatRequest(stat),response=await c.call('UpdateStat',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');
    const result=updateStatResponse(response.body);assert.equal(result.error,0);assert.deepEqual(result.stat,[0,0,mid(c.f.box),0,1,3,1252,2057,1033]);assert.equal(result.delta,1);
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);
    const end=updateStatResponse((await c.call('UpdateStat',updateStatRequest([0,0,mid(z),99,2,3,1252,1033,1033]),{target:'/mapi/nspi/'})).body);assert.equal(end.stat[2],2);assert.equal(end.stat[4],3);assert.equal(end.delta,1);
    const back=updateStatResponse((await c.call('UpdateStat',updateStatRequest([0,0,2,-2,3,3,1252,1033,1033]),{target:'/mapi/nspi/'})).body);assert.equal(back.stat[2],mid(c.f.box));assert.equal(back.delta,-2);
    const begin=updateStatResponse((await c.call('UpdateStat',updateStatRequest([0,0,mid(a),-99,0,3,1252,1033,1033],false),{target:'/mapi/nspi/'})).body);assert.equal(begin.stat[2],mid(a));assert.equal(begin.stat[4],0);assert.equal(begin.delta,null);
});
test('Outlook NSPI fractional positioning scales with table changes and invalid operations preserve the original STAT',async t=>{
    const c=await client(t);for(const name of ['aaron','bob','carol'])await c.f.mail.createMailbox({email:name+'@example.test',owner:name});await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const fractional=updateStatResponse((await c.call('UpdateStat',updateStatRequest([0,0,1,0,1,2,1252,1041,1033]),{target:'/mapi/nspi/'})).body);assert.equal(fractional.error,0);assert.equal(fractional.stat[4],2);assert.equal(fractional.stat[5],4);assert.equal(fractional.delta,0);
    const mid=require('../server/coremx/mapi-directory').mid;assert.equal(fractional.stat[2],mid(c.f.mail.mailbox('bob@example.test')));
    for(const [index,value,code] of [[1,99,0x80040405],[2,0x12345678,0x8004010f],[6,1200,0x8004011e],[0,999,0x80040102]]) {
        const input=[0,0,0,0,0,0,1252,1033,1033];input[index]=value;const response=await c.call('UpdateStat',updateStatRequest(input),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=updateStatResponse(response.body);assert.equal(result.error,code);assert.deepEqual(result.stat,input);assert.equal(result.delta,null);
    }
    const malformed=await c.call('UpdateStat',new Writer().u32(0).u8(255).u32(0).finish(),{target:'/mapi/nspi/'});assert.equal(malformed.headers['x-responsecode'],'12');
    assert.equal(updateStatResponse((await c.call('UpdateStat',updateStatRequest(null),{target:'/mapi/nspi/'})).body).error,0);
});
test('Outlook NSPI QueryRows shares absolute GAL ordering and preserves explicit missing/hidden row positions',async t=>{
    const c=await client(t),a=await c.f.mail.createMailbox({email:'aaron@example.test',owner:'aaron'}),hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});await c.f.store.transaction('hide-explicit-row',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,enabled:false}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const mid=require('../server/coremx/mapi-directory').mid,input=[0,0,mid(c.f.box),0,0,99,1252,1033,1033];
    const request=(stat,ids=[],requested=100)=>{const w=new Writer().u32(0).u8(255);for(const n of stat)w.u32(n>>>0);w.u32(ids.length);for(const id of ids)w.u32(id);return w.u32(requested).u8(255).u32(1).u32(0x39fe001f).u32(0).finish();};
    const parse=bytes=>{const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32();assert.equal(r.u8(),255);const stat=Array.from({length:9},()=>r.u32());assert.equal(r.u8(),255);assert.equal(r.u32(),1);assert.equal(r.u32(),0x39fe001f);const rows=[];for(let i=0,n=r.u32();i<n;i++){assert.equal(r.u8(),1);const flag=r.u8();if(flag===10){assert.equal(r.u32(),0x8004010f);rows.push(null);}else{assert.equal(flag,0);assert.equal(r.u8(),255);rows.push(r.string(true));}}assert.equal(r.u32(),0);r.end();return {error,stat,rows};};
    const implicit=parse((await c.call('QueryRows',request(input),{target:'/mapi/nspi/'})).body);assert.deepEqual(implicit.rows,[c.f.box.email]);assert.equal(implicit.stat[2],2);assert.equal(implicit.stat[4],2);assert.equal(implicit.stat[5],2);
    const explicitInput=[0,12345,0,99,9,40,1252,1033,1033],explicit=parse((await c.call('QueryRows',request(explicitInput,[mid(c.f.box),mid(hidden),0x12345678,mid(a)]),{target:'/mapi/nspi/'})).body);assert.deepEqual(explicit.rows,[c.f.box.email,null,null,a.email]);assert.deepEqual(explicit.stat,explicitInput);
});

test('Outlook DNToMId resolves visible DNs in order, hides unavailable entries and replays exactly', async t => {
    const c = await client(t);
    const bob = await c.f.mail.createMailbox({ email: 'bob@example.test', owner: 'bob' });
    await c.call('Bind', new Writer().u32(0).u8(0).u32(0).finish(), { target: '/mapi/nspi/' });
    const names = [dn(c.f.box).toUpperCase(), dn(bob), '/o=unknown/cn=missing', dn(c.f.box)];
    const query = new Writer().u32(0).u8(255).u32(names.length);
    for (const name of names) query.string(name);
    query.u32(0);
    const wire = query.finish();
    const first = await c.call('DNToMId', wire, { target: '/mapi/nspi/' });
    assert.equal(first.headers['x-responsecode'], '0');
    const r = new Reader(first.body);
    assert.equal(r.u32(), 0); assert.equal(r.u32(), 0);
    assert.equal(r.u8(), 255); assert.equal(r.u32(), 4);
    const ids = [r.u32(), r.u32(), r.u32(), r.u32()];
    assert.ok(ids[0] > 2); assert.ok(ids[1] > 2);
    assert.notEqual(ids[0], ids[1]); assert.equal(ids[2], 0); assert.equal(ids[3], ids[0]);
    assert.equal(r.u32(), 0); r.end();
    const replay = await c.call('DNToMId', wire, { ...first.request, body: Readable.from([wire]) });
    assert.deepEqual(replay.raw, first.raw);
    await c.f.store.transaction('hide-bob-directory', () => [{ collection: 'mailboxes', id: bob.id, value: { ...bob, hiddenFromAddressBook: true } }]);
    const hidden = await c.call('DNToMId', new Writer().u32(123).u8(1).u32(1).string(dn(bob)).u32(0).finish(), { target: '/mapi/nspi/' });
    const h = new Reader(hidden.body); h.take(9); assert.equal(h.u32(), 1); assert.equal(h.u32(), 0); assert.equal(h.u32(), 0); h.end();
    const oversized = await c.call('DNToMId', new Writer().u32(0).u8(1).u32(1001).u32(0).finish(), { target: '/mapi/nspi/' });
    assert.equal(oversized.headers['x-responsecode'], '12');
});

test('Outlook NSPI GetProps preserves typed order, Unicode, missing-property errors and 32-bit binary lengths', async t => {
    const c = await client(t);
    await c.f.store.transaction('directory-display-name', () => [{ collection: 'mailboxes', id: c.f.box.id, value: { ...c.f.box, displayName: 'Jörg €' } }]);
    await c.call('Bind', new Writer().u32(0).u8(0).u32(0).finish(), { target: '/mapi/nspi/' });
    const ids = await c.call('DNToMId', new Writer().u32(0).u8(1).u32(1).string(dn(c.f.box)).u32(0).finish(), { target: '/mapi/nspi/' });
    const id = new Reader(ids.body.subarray(13)).u32();
    const request = (current, tags, flags = 0) => {
        const w = new Writer().u32(flags).u8(1);
        for (const value of [0, 0, current, 0, 0, 1, 1252, 1033, 1033]) w.u32(value);
        w.u8(1).u32(tags.length);
        for (const tag of tags) w.u32(tag);
        return w.u32(0).finish();
    };
    const response = await c.call('GetProps', request(id, [0x30010000, 0x39fe001f, 0x0fff0102, 0x1234001f, 0x39fe001f]), { target: '/mapi/nspi/' });
    assert.equal(response.headers['x-responsecode'], '0');
    const r = new Reader(response.body);
    assert.equal(r.u32(), 0); assert.equal(r.u32(), 0x00040380); assert.equal(r.u32(), 1252);
    assert.equal(r.u8(), 255); assert.equal(r.u32(), 5);
    assert.equal(r.u32(), 0x3001001f); assert.equal(r.u8(), 255); assert.equal(r.string(true), 'Jörg €');
    assert.equal(r.u32(), 0x39fe001f); assert.equal(r.u8(), 255); assert.equal(r.string(true), c.f.box.email);
    assert.equal(r.u32(), 0x0fff0102); assert.equal(r.u8(), 255);
    const entry = new Reader(r.take(r.u32()));
    assert.equal(entry.u32(), 0);
    assert.equal(entry.take(16).toString('hex'), 'dca740c8c042101ab4b908002b2fe182');
    assert.equal(entry.u32(), 1); assert.equal(entry.u32(), 0); assert.equal(entry.string(), dn(c.f.box)); entry.end();
    assert.equal(r.u32(), 0x1234000a); assert.equal(r.u32(), 0x8004010f);
    assert.equal(r.u32(), 0x39fe001f); assert.equal(r.u8(), 255); assert.equal(r.string(true), c.f.box.email);
    assert.equal(r.u32(), 0); r.end();
    const ephemeral = await c.call('GetProps', request(id, [0x0fff0102], 2), { target: '/mapi/nspi/' });
    const e = new Reader(ephemeral.body); e.take(17); assert.equal(e.u32(), 0x0fff0102); assert.equal(e.u8(), 255);
    assert.equal(e.u32(), 32); assert.equal(e.u32(), 0x87); e.take(16); assert.equal(e.u32(), 1); assert.equal(e.u32(), 0); assert.equal(e.u32(), id); assert.equal(e.u32(), 0); e.end();
    const unknown = await c.call('GetProps', request(0, [0x39fe001f]), { target: '/mapi/nspi/' });
    const u = new Reader(unknown.body); assert.equal(u.u32(), 0); assert.equal(u.u32(), 0x40380); u.take(9); assert.equal(u.u32(), 0x39fe000a); assert.equal(u.u32(), 0x8004010f); assert.equal(u.u32(), 0); u.end();
});

test('Outlook folder message-status reads do not require an open message and preserve scope and response IDs', async t => {
    let c=await mailboxSession(t);
    const f=c.f,message=await f.deliver('Status fixture'),inbox=f.scope.get('folders',message.folder);
    const status=0xa5000008;
    await c.f.scope.transaction('status-fixture',()=>[{collection:'messages',id:message.id,value:{...message,mapiProperties:{[0x0e17]:{type:3,value:status}}}}]);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const read=async(input,id,expected=0)=>{
        const ops=new Writer().u8(0x1f).u8(0).u8(input).u64(id).u8(0x7b).u8(0).u8(0).finish();
        const result=ropResponse((await c.call('Execute',executeBody(ops,c.handles))).body).operations;
        assert.equal(result.u8(),0x20,'Specified GetMessageStatus response ID');assert.equal(result.u8(),input);assert.equal(result.u32(),expected);
        const value=expected?undefined:result.u32();assert.equal(result.u8(),0x7b);assert.equal(result.u8(),0);assert.equal(result.u32(),0);result.u32();result.end();return value;
    };
    assert.equal(await read(1,fid(c.f.box,message.id)),status);
    const plain=await c.f.deliver('Default status');assert.equal(await read(1,fid(c.f.box,plain.id)),0);
    await read(0,fid(c.f.box,message.id),0x4b9);
    const draftFolder=c.f.scope.list('folders',folder=>folder.type===3)[0];
    await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,draftFolder.id)).u8(0));
    await read(2,fid(c.f.box,message.id),0x8004010f);
    await read(1,0xffffffffffffffffn,0x8004010f);
    await c.rop(2,0,new Writer().u8(4).u64(fid(c.f.box,'mapi_root')).u8(0));
    const search=(await c.rop(0x1c,4,createFolderFields('Status search',1,5,2))).r.u64();
    await c.rop(0x30,5,searchFields(equalsString(0x0037001f,'Status fixture'),[fid(c.f.box,inbox.id)]));
    assert.equal(await read(5,fid(c.f.box,message.id)),status);
    await read(5,fid(c.f.box,plain.id),0x8004010f,'Only actual search links are visible');
    const other=await c.f.mail.createMailbox({email:'status-other@example.test',owner:'status-other'});
    await read(1,fid(other,message.id),0x8004010f);
    await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,inbox.id)).u8(1));
    await c.rop(10,3,setProperties([[0x0e170003,0x10000]]));
    await c.rop(12,0,new Writer().u8(3).u8(2));
    const associated=c.f.scope.list('mapiAssociatedMessages')[0];
    assert.equal(await read(1,fid(c.f.box,associated.id)),0x10000);
    await f.restart();c=await mailboxSession(t,f);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    assert.equal(await read(1,fid(c.f.box,message.id)),status);
    await c.rop(2,0,new Writer().u8(5).u64(search).u8(0));
    assert.equal(await read(5,fid(c.f.box,message.id)),status);
    await c.rop(0x1e,1,new Writer().u8(0).u8(0).u16(1).u64(fid(c.f.box,message.id)));
    await read(1,fid(c.f.box,message.id),0x8004010f);
});

async function attachmentKeys(c,handle) {
    const r=(await c.rop(7,handle,new Writer().u16(0).u16(1).u16(2).u32(0x0ff90102).u32(0x0ff60102))).r;
    assert.equal(r.u8(),1);
    const keys=[];
    for(let i=0;i<2;i++){assert.equal(r.u8(),0);const key=Buffer.from(r.take(r.u16()));assert.equal(key.length,32);keys.push(key);}
    r.end();return keys;
}
async function attachmentParentMid(c,handle) {
    const r=(await c.rop(7,handle,new Writer().u16(0).u16(1).u16(1).u32(0x674a0014))).r;
    assert.equal(r.u8(),1);assert.equal(r.u8(),0);const mid=r.u64();r.end();return mid;
}
async function attachmentMimeTag(c,handle) {
    const r=(await c.rop(7,handle,new Writer().u16(0).u16(1).u16(1).u32(0x370a0102))).r;
    assert.equal(r.u8(),1);assert.equal(r.u8(),0);const oid=Buffer.from(r.take(r.u16()));r.end();
    assert.deepEqual(oid,Buffer.from([42,134,72,134,247,20,3,10,4]));return oid;
}

test('Outlook attachment display flags and extension persist at save and copy boundaries',async t=>{
    let c=await mailboxSession(t);
    const f=c.f;
    const read=async handle=>{
        const r=(await c.rop(7,handle,new Writer().u16(0).u16(1).u16(5).u32(0x7ffe000b).u32(0x7fff000b).u32(0x7ffa0003).u32(0x7ffd0003).u32(0x3703001f))).r;
        assert.equal(r.u8(),1);const values=[];
        for(let i=0;i<5;i++){assert.equal(r.u8(),0);values.push(i<2?!!r.u8():i<4?r.u32():r.string(true));}r.end();return values;
    };
    await c.draft();await c.rop(0x23,1,new Writer().u8(2));
    const defaults=(await c.rop(7,2,new Writer().u16(0).u16(1).u16(4).u32(0x7ffe000b).u32(0x7fff000b).u32(0x7ffa0003).u32(0x7ffd0003))).r;
    assert.equal(defaults.u8(),1);for(let i=0;i<4;i++){assert.equal(defaults.u8(),0);assert.equal(i<2?defaults.u8():defaults.u32(),0);}defaults.end();
    const values=[true,true,0x80000000,1,'.bin'];
    const set=await c.rop(10,2,setProperties([[0x7ffe000b,values[0]],[0x7fff000b,values[1]],[0x7ffa0003,values[2]],[0x7ffd0003,values[3]],[0x3703001f,values[4]],[0x3707001f,'display.bin']]));
    assert.equal(set.r.u16(),0);assert.deepEqual(await read(2),values);
    await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();
    const original=f.scope.list('messages')[0];
    await c.rop(3,0,openMessageFields(c,original,5));await c.rop(0x22,5,new Writer().u8(6).u8(0).u32(0));assert.deepEqual(await read(6),values);
    await c.draft();await c.rop(0x23,1,new Writer().u8(2));
    const copied=await c.rop(0x39,6,new Writer().u8(2).u8(0).u8(0).u8(0).u16(0));assert.equal(copied.r.u16(),0);
    await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();assert.deepEqual(await read(2),values);
    const copy=f.scope.list('messages').find(item=>item.id!==original.id);
    await f.restart();c=await mailboxSession(t,f);await c.rop(3,0,openMessageFields(c,copy));await c.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));
    assert.deepEqual(await read(2),values);
});

test('Outlook attachment record and table instance keys survive legacy reopen, restart and copying without identity collisions',async t=>{
    let c=await mailboxSession(t);
    const f=c.f,content=Buffer.from('Exact repeated attachment bytes'),message=await deliverRecipientFixture(c,{to:f.box.email,
        attachments:[{filename:'same.bin',content},{filename:'same.bin',content}]});
    await c.rop(3,0,openMessageFields(c,message));
    await c.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));
    await c.rop(0x22,1,new Writer().u8(3).u8(0).u32(1));
    const first=await attachmentKeys(c,2),second=await attachmentKeys(c,3);
    await attachmentMimeTag(c,2);
    assert.equal(await attachmentParentMid(c,2),fid(f.box,message.id));
    assert.equal(await attachmentParentMid(c,3),fid(f.box,message.id),'MID names the containing message, not the attachment number');
    assert.deepEqual(first[0],first[1]);assert.notDeepEqual(first[0],second[0],'Identical parts remain different attachment objects');
    await c.rop(0x21,1,new Writer().u8(4).u8(0));
    await c.rop(0x12,4,new Writer().u8(0).u16(3).u32(0x674a0014).u32(0x0ff90102).u32(0x0ff60102));
    const table=(await c.rop(0x15,4,new Writer().u8(0).u8(1).u16(10))).r;
    assert.equal(table.u8(),2);assert.equal(table.u16(),2);
    for(const keys of [first,second]){assert.equal(table.u8(),1);assert.equal(table.u8(),0);assert.equal(table.u64(),fid(f.box,message.id));for(const key of keys){assert.equal(table.u8(),0);assert.deepEqual(table.take(table.u16()),key);}}table.end();
    await c.rop(1,1);await c.rop(3,0,openMessageFields(c,message));await c.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));
    assert.deepEqual(await attachmentKeys(c,2),first,'Opening a legacy MIME part must not allocate a fresh identity');
    await f.restart();c=await mailboxSession(t,f);
    await c.rop(3,0,openMessageFields(c,message));await c.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));
    assert.deepEqual(await attachmentKeys(c,2),first);
    assert.equal(await attachmentParentMid(c,2),fid(f.box,message.id));
    await c.rop(3,0,openMessageFields(c,message,5));await c.draft();
    const copied=await c.rop(0x39,5,new Writer().u8(1).u8(0).u8(1).u8(0).u16(0));assert.equal(copied.r.u16(),0);
    await c.save();await c.rop(0x22,1,new Writer().u8(6).u8(0).u32(0));
    assert.notDeepEqual((await attachmentKeys(c,6))[0],first[0],'A copied attachment is a new object');
    const copy=f.scope.list('messages').find(item=>item.id!==message.id);
    assert.equal(await attachmentParentMid(c,6),fid(f.box,copy.id));
    await attachmentMimeTag(c,6);
});

test('MAPI attachment saves, binary streams, table reads and restart preserve the exact content', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    const created = await c.rop(0x23, 1, new Writer().u8(2));
    assert.equal(created.r.u32(), 0);
    created.r.end();
    const keys=await attachmentKeys(c,2);
    const mimeTag=await attachmentMimeTag(c,2);
    assert.equal((await c.rop(10,2,setProperties([[0x370a0102,mimeTag]]))).r.u16(),0);
    assert.equal((await c.rop(10,2,setProperties([[0x370a0102,Buffer.from([1,2,3])]]))).r.u16(),1);
    await attachmentMimeTag(c,2);
    assert.deepEqual(keys[0],keys[1]);
    const protectedKey=await c.rop(10,2,setProperties([[0x0ff90102,Buffer.from('spoof')]]));
    assert.equal(protectedKey.r.u16(),1);assert.deepEqual(await attachmentKeys(c,2),keys);
    const props = await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'binary.dat'],
            [0x370e001f, 'application/octet-stream']
        ])
    );
    assert.equal(props.r.u16(), 0);
    await c.rop(0x2b, 2, new Writer().u8(3).u32(0x37010102).u8(2));
    const original = Buffer.from(Array.from({ length: 8192 }, (_, i) => i % 256));
    const written = await c.rop(0x2d, 3, new Writer().u16(original.length).bytes(original));
    assert.equal(written.r.u16(), original.length);
    await c.save();
    let message = c.f.scope.list('messages')[0];
    assert.equal(message.hasAttachments, false, 'attachment must be saved before its parent');
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(message.blob))).attachments.length, 0);
    await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    assert.equal(
        c.f.scope.get('messages', message.id).hasAttachments,
        false,
        'attachment save alone is not durable'
    );
    await c.save();
    message = c.f.scope.get('messages', message.id);
    const parsed = await c.f.mail.parse(await c.f.store.getBlob(message.blob));
    assert.equal(parsed.attachments[0].filename, 'binary.dat');
    assert.deepEqual(parsed.attachments[0].content, original);
    assert.deepEqual(message.mapiAttachmentNumbers, [0]);
    await c.rop(0x21, 1, new Writer().u8(4).u8(0x40));
    await c.rop(0x12, 4, new Writer().u8(0).u16(2).u32(0x0e210003).u32(0x3707001f));
    const row = (await c.rop(0x15, 4, new Writer().u8(0).u8(1).u16(10))).r;
    assert.equal(row.u8(), 2);
    assert.equal(row.u16(), 1);
    assert.equal(row.u8(), 1);
    assert.equal(row.u8(), 0);
    assert.equal(row.u32(), 0);
    assert.equal(row.u8(), 0);
    assert.equal(row.string(true), 'binary.dat');
    row.end();
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, message.folder)).u8(0).u64(fid(c.f.box, message.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(0).u32(0));
    assert.deepEqual(await attachmentKeys(c,6),keys);
    assert.equal(await attachmentParentMid(c,6),fid(c.f.box,message.id));
    await c.rop(0x2b, 6, new Writer().u8(7).u32(0x37010102).u8(0));
    const read = (await c.rop(0x2c, 7, new Writer().u16(10000))).r;
    assert.equal(read.u16(), original.length);
    assert.deepEqual(read.take(original.length), original);
    read.end();
    const denied = (await c.rop(0x2d, 7, new Writer().u16(1).u8(0), 0x80030005)).r;
    assert.equal(denied.u16(), 0);
    denied.end();
    await c.f.restart();
    assert.deepEqual(
        (await c.f.mail.parse(await c.f.store.getBlob(c.f.scope.get('messages', message.id).blob)))
            .attachments[0].content,
        original
    );
    const reopened=await mailboxSession(t,c.f);
    await reopened.rop(3,0,openMessageFields(reopened,message));
    await reopened.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));
    assert.deepEqual(await attachmentKeys(reopened,2),keys);
    await attachmentMimeTag(reopened,2);
});

test('MAPI stream seek, resize, response rollback and replay do not corrupt staged bytes', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x10130102).u8(2));
    const first = await c.rop(0x2d, 3, new Writer().u16(4).bytes(Buffer.from('abcd')));
    const replay = await c.call('Execute', Buffer.alloc(0), {
        ...first.response.request,
        body: Readable.from([first.wire])
    });
    assert.deepEqual(replay.raw, first.response.raw);
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 4);
    const seek = await c.rop(0x2e, 3, new Writer().u8(2).u64(BigInt.asUintN(64, -2n)));
    assert.equal(seek.r.u64(), 2n);
    await c.rop(0x2d, 3, new Writer().u16(1).bytes(Buffer.from('X')));
    await c.rop(0x2f, 3, new Writer().u64(6));
    await c.rop(0x2e, 3, new Writer().u8(0).u64(0));
    const mutation = new Writer().u8(0x2d).u8(0).u8(3).u16(1).bytes(Buffer.from('Z')).finish();
    const small = new Reader((await c.call('Execute', executeBody(mutation, c.handles, 8))).body);
    assert.equal(small.u32(), 0);
    assert.equal(small.u32(), 0x8007007a);
    const read = (await c.rop(0x2c, 3, new Writer().u16(10))).r;
    assert.equal(read.u16(), 6);
    assert.deepEqual(read.take(6), Buffer.from([97, 98, 88, 100, 0, 0]));
    await c.rop(0x2f, 3, new Writer().u64(1n << 63n), 0x80040305);
    await c.rop(0x2f, 3, new Writer().u64(2 * 1024 * 1024), 0x8007000e);
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 6);
    await c.rop(0x2e, 3, new Writer().u8(0).u64(BigInt.asUintN(64, -1n)), 0x80030019);
    await c.rop(0x2e, 3, new Writer().u8(3).u64(0), 0x80030057);
    await c.rop(0x2e, 3, new Writer().u8(0).u64(8));
    assert.equal((await c.rop(0x5e, 3)).r.u32(), 8);
    await c.rop(0x2e, 3, new Writer().u8(2).u64(BigInt.asUintN(64, -2n)));
    const zeros = (await c.rop(0x2c, 3, new Writer().u16(2))).r;
    assert.equal(zeros.u16(), 2);
    assert.deepEqual(zeros.take(2), Buffer.alloc(2));
});

test('large Outlook attachment streams use bounded encrypted chunks and survive save, local CopyTo, submission and restart',async t=>{
    const c=await mailboxSession(t),content=Buffer.from(Array.from({length:3*1024*1024},(_,i)=>i%256));await c.draft();
    await c.rop(10,1,setProperties([[0x0037001f,'Large stream proof'],[0x1000001f,'Complete body']]));
    const recipient=new Writer().u16(0x020b).string('bob@example.test',true).u16(0).u8(0).finish();await c.rop(14,1,new Writer().u16(0).u16(1).u32(0).u8(1).u16(recipient.length).bytes(recipient));
    await c.rop(0x23,1,new Writer().u8(2));await c.rop(10,2,setProperties([[0x3707001f,'large.bin']]));await c.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(2));
    const putBlob=c.f.store.putBlob.bind(c.f.store);let stagedBytes=0,maxChunk=0;
    c.f.store.putBlob=async bytes=>{stagedBytes+=bytes.length;maxChunk=Math.max(maxChunk,bytes.length);return putBlob(bytes);};
    for(let offset=0;offset<content.length;offset+=32768) {
        const bytes=content.subarray(offset,offset+32768),write=await c.rop(0x2d,3,new Writer().u16(bytes.length).bytes(bytes));assert.equal(write.r.u16(),bytes.length);
        if(offset===2*1024*1024) {
            const revision=c.f.scope.list('uploads')[0].revision,before=stagedBytes,replay=await c.handler({...write.response.request,body:Readable.from([write.wire])}),chunks=[];
            for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),write.response.raw);assert.equal(stagedBytes,before);assert.equal(c.f.scope.list('uploads')[0].revision,revision);
        }
    }
    c.f.store.putBlob=putBlob;assert.ok(stagedBytes<content.length*3);assert.ok(maxChunk<=65536);
    const lease=c.f.scope.list('uploads')[0];assert.equal(lease.size,content.length);assert.ok(lease.chunks.length<=48);assert.ok(lease.mapiContext);assert.equal(c.f.scope.list('messages').length,0);
    const descriptor={mapiSpool:true,mailbox:c.f.box.id,id:lease.id,size:lease.size,chunks:lease.chunks};assert.ok(require('../server/coremx/mapi-state').size(new Map([[1,{streamValues:new Map([[0x37010102,descriptor]])}]]))<32*1024);
    assert.equal((await c.rop(0x5e,3)).r.u32(),content.length);await c.rop(0x5d,3);await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();
    const original=c.f.scope.list('messages')[0];assert.deepEqual((await c.f.mail.parse(await c.f.store.getBlob(original.blob))).attachments[0].content,content);
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(4).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(0x39,1,new Writer().u8(4).u8(0).u8(1).u8(0).u16(0));await c.rop(12,0,new Writer().u8(4).u8(2));
    const copy=c.f.scope.list('messages',m=>m.id!==original.id)[0];assert.equal(copy.blob,original.blob);assert.notDeepEqual(copy.attachmentIds,original.attachmentIds);
    await c.rop(0x32,4,new Writer().u8(0));await c.f.mail.flushOutbox({sendMail:async()=>({accepted:['bob@example.test']})});
    const sent=c.f.scope.list('messages',m=>!m.draft)[0];assert.deepEqual((await c.f.mail.parse(await c.f.store.getBlob(sent.blob))).attachments[0].content,content);
    await c.rop(1,1);await c.rop(1,4);assert.equal(c.f.scope.list('uploads').length,0,'Release reclaims this context’s leases');
    const ciphertext=JSON.stringify([...c.f.store.kv.backend.values()]);assert.equal(ciphertext.includes(content.subarray(0,256).toString('base64')),false);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,sent));await next.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));await next.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(0));
    const read=[];for(let offset=0;offset<content.length;offset+=32768){const r=(await next.rop(0x2c,3,new Writer().u16(32768))).r;read.push(Buffer.from(r.take(r.u16())));}
    assert.deepEqual(Buffer.concat(read),content);await next.rop(1,3);assert.equal(c.f.scope.list('uploads').length,0);
});

test('encrypted attachment staging preserves immutable snapshots and zeros on shrink/extend and enforces mailbox and capacity boundaries',async t=>{
    const f=await fixture(t),spool=require('../server/coremx/mapi-spool'),bytes=Buffer.alloc(200000,0xa5);
    const original=await spool.write(f.mail,f.auth,bytes,bytes.length),changed=await spool.write(f.mail,f.auth,original,bytes.length,{position:65530,data:Buffer.from('changed across chunks')});
    assert.deepEqual(await spool.range(f.mail,f.auth,original,65530,21),Buffer.alloc(21,0xa5));assert.equal((await spool.range(f.mail,f.auth,changed,65530,21)).toString(),'changed across chunks');
    const shrunk=await spool.write(f.mail,f.auth,changed,65533),extended=await spool.write(f.mail,f.auth,shrunk,131072);
    assert.deepEqual(await spool.range(f.mail,f.auth,extended,65533,65539),Buffer.alloc(65539));
    await assert.rejects(spool.range(f.mail,{mailbox:{id:'foreign'}},extended,0,1),e=>e.mapiCode===0x80070005);
    await assert.rejects(spool.write(f.mail,f.auth,extended,spool.LIMIT+1),e=>e.mapiCode===0x80040305);
    const sparse=await spool.write(f.mail,f.auth,Buffer.alloc(0),spool.LIMIT);await spool.write(f.mail,f.auth,Buffer.alloc(0),spool.LIMIT);
    await assert.rejects(spool.write(f.mail,f.auth,Buffer.alloc(0),spool.LIMIT),e=>e.mapiCode===0x8007000e);
    assert.equal((await spool.range(f.mail,f.auth,sparse,spool.LIMIT-5,5)).equals(Buffer.alloc(5)),true);
    assert.equal(f.scope.list('messages').length,0);
    await f.restart(async store=>{await store.pruneRecords(Date.now()+3600001);await store.collectBlobs({before:Date.now()+3600001});});assert.equal(f.scope.list('uploads').length,0);
});

test('a failed attachment write cannot acknowledge a partial save or copy until explicit stream replacement',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x23,1,new Writer().u8(2));await c.rop(10,2,setProperties([[0x3707001f,'incomplete.bin']]));await c.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(2));
    for(let i=0;i<4;i++)await c.rop(0x2d,3,new Writer().u16(32768).bytes(Buffer.alloc(32768,0x5a)));
    const put=c.f.store.putBlob.bind(c.f.store);let calls=0;c.f.store.putBlob=async bytes=>{if(++calls===2)throw Object.assign(new Error('Staging I/O failure'),{mapiCode:0x8007000e});return put(bytes);};
    const failed=await c.rop(0x2d,3,new Writer().u16(32768).bytes(Buffer.alloc(32768,0x71)),0x8007000e);assert.equal(failed.r.u16(),0);c.f.store.putBlob=put;
    await c.rop(0x25,1,new Writer().u8(2).u8(2),0x80040109);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);await c.rop(0x32,1,new Writer().u8(0),0x80040109);
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(4).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(0x39,1,new Writer().u8(4).u8(0).u8(1).u8(0).u16(0),0x80040109);
    assert.equal(c.f.scope.list('messages').length,0);assert.equal(c.f.scope.list('outbox').length,0);
    await c.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(2));const replacement=Buffer.from('Complete replacement');await c.rop(0x2d,3,new Writer().u16(replacement.length).bytes(replacement));await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();
    const item=c.f.scope.list('messages')[0];assert.deepEqual((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).attachments[0].content,replacement);
});

test('spooled stream output continuation preserves prior bytes and retry/release leaves no active lease',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x23,1,new Writer().u8(2));await c.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(2));await c.rop(0x2f,3,new Writer().u64(300000));
    await c.rop(0x2d,3,new Writer().u16(4).bytes(Buffer.from('good')));await c.rop(0x2e,3,new Writer().u8(0).u64(0));
    const write=new Writer().u8(0x2d).u8(0).u8(3).u16(1).bytes(Buffer.from('X')).finish(),response=ropResponse((await c.call('Execute',executeBody(write,c.handles,10+c.handles.length*4+7))).body);
    assert.equal(response.operations.u8(),0xff);assert.deepEqual(response.handles,c.handles);
    const read=(await c.rop(0x2c,3,new Writer().u16(4))).r;assert.equal(read.u16(),4);assert.equal(read.take(4).toString(),'good');
    await c.rop(0x2f,3,new Writer().u64(65533));await c.rop(0x2e,3,new Writer().u8(2).u64(3));assert.equal((await c.rop(0x5e,3)).r.u32(),65536);
    await c.rop(0x2e,3,new Writer().u8(0).u64(65533));const zero=(await c.rop(0x2c,3,new Writer().u16(3))).r;assert.equal(zero.u16(),3);assert.deepEqual(zero.take(3),Buffer.alloc(3));
    await c.rop(1,1);assert.equal(c.f.scope.list('uploads').length,0);
});

test('explicitly deleting a failed unsaved attachment permits saving the intact message body',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x1000001f,'Keep this acknowledged body']]));await c.rop(0x23,1,new Writer().u8(2));await c.rop(0x2b,2,new Writer().u8(3).u32(0x37010102).u8(2));
    await c.rop(0x2f,3,new Writer().u64(200000));const put=c.f.store.putBlob.bind(c.f.store);c.f.store.putBlob=async()=>{throw Object.assign(new Error('Staging quota failure'),{mapiCode:0x8007000e});};
    await c.rop(0x2d,3,new Writer().u16(1).u8(255),0x8007000e);c.f.store.putBlob=put;await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);
    await c.rop(0x4d,1,ftFields(0x4d),0x80040109);await c.rop(0x24,1,new Writer().u32(0));assert.equal(c.f.scope.list('uploads').length,0);await c.save();
    const item=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.text.trim(),'Keep this acknowledged body');assert.equal(parsed.attachments.length,0);
});

test('MAPI incomplete Unicode stream cannot silently lose bytes on save', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x1000001f).u8(2));
    await c.rop(0x2d, 3, new Writer().u16(1).u8(65));
    await c.rop(12, 0, new Writer().u8(1).u8(2), 0x80004005);
    assert.equal(c.f.scope.list('messages').length, 0);
    await c.rop(0x2d, 3, new Writer().u16(1).u8(0));
    await c.save();
    const message = c.f.scope.list('messages')[0];
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(message.blob))).text.trim(), 'A');
});

test('MAPI Unicode body streams save without CommitStream and attachment deletion preserves remaining IDs', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    const body = Buffer.from('Hello 🌍 — café', 'utf16le');
    await c.rop(0x2b, 1, new Writer().u8(3).u32(0x1000001f).u8(2));
    for (const bytes of [body.subarray(0, 5), body.subarray(5)])
        await c.rop(0x2d, 3, new Writer().u16(bytes.length).bytes(bytes));
    for (const name of ['first.txt', 'second.txt']) {
        await c.rop(0x23, 1, new Writer().u8(2));
        await c.rop(
            10,
            2,
            setProperties([
                [0x3707001f, name],
                [0x37010102, Buffer.from(name)]
            ])
        );
        await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    }
    await c.save();
    let item = c.f.scope.list('messages')[0];
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).text.trim(), 'Hello 🌍 — café');
    const identity = item.attachmentIds[1];
    await c.rop(0x24, 1, new Writer().u32(0));
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).attachments.length, 2);
    await c.save();
    item = c.f.scope.get('messages', item.id);
    assert.deepEqual(item.mapiAttachmentNumbers, [1]);
    assert.deepEqual(item.attachmentIds, [identity]);
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(1).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(1).u32(1));
    assert.equal((await c.rop(0x23, 5, new Writer().u8(7))).r.u32(), 2, 'deleted numbers must not be reused');
    await c.rop(1, 5);
    await c.rop(7, 6, new Writer().u16(4096).u16(1).u16(1).u32(0x3707001f), 0x8004010f);
});

test('MAPI attachments survive durable submission and Sent creation without changing the SMTP bytes', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(
        10,
        1,
        setProperties([
            [0x0037001f, 'Attachment send'],
            [0x1000001f, 'See attached.']
        ])
    );
    const recipient = new Writer().u16(0x020b).string('bob@example.test', true).u16(0).u8(0).finish();
    await c.rop(14, 1, new Writer().u16(0).u16(1).u32(0).u8(1).u16(recipient.length).bytes(recipient));
    await c.rop(0x23, 1, new Writer().u8(2));
    const content = Buffer.from([0, 255, 1, 128, 10, 13]);
    await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'bytes.bin'],
            [0x37010102, content]
        ])
    );
    await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    await c.save();
    await c.rop(0x32, 1, new Writer().u8(0));
    assert.equal(c.f.scope.list('messages').length, 0);
    await c.f.mail.flushOutbox({
        sendMail: async (message) => {
            const parsed = await c.f.mail.parse(message.raw);
            assert.deepEqual(parsed.attachments[0].content, content);
            assert.deepEqual(message.envelope.to, ['bob@example.test']);
            return { accepted: ['bob@example.test'] };
        }
    });
    const sent = c.f.scope.list('messages')[0];
    assert.equal(sent.hasAttachments, true);
    assert.deepEqual(
        (await c.f.mail.parse(await c.f.store.getBlob(sent.blob))).attachments[0].content,
        content
    );
    await c.rop(10, 2, setProperties([[0x3707001f, 'after-send.bin']]), 0x80040102);
});

test('MAPI attachment edits enforce parent ownership, read-only saves and revision conflicts', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(0x23, 1, new Writer().u8(2));
    await c.rop(
        10,
        2,
        setProperties([
            [0x3707001f, 'original.txt'],
            [0x37010102, Buffer.from('original')]
        ])
    );
    await c.rop(0x25, 0, new Writer().u8(2).u8(2)); // Independent response reference; actual parent is server-owned.
    await c.rop(0x25, 1, new Writer().u8(2).u8(1));
    await c.rop(10, 2, setProperties([[0x3707001f, 'denied.txt']]), 0x80070005);
    await c.save();
    const item = c.f.scope.list('messages')[0];
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(1).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(1).u32(0));
    await c.rop(10, 6, setProperties([[0x3707001f, 'stale.txt']]));
    await c.rop(0x25, 5, new Writer().u8(6).u8(2));
    await c.rop(10, 1, setProperties([[0x0037001f, 'concurrent']]));
    await c.save();
    await c.rop(12, 0, new Writer().u8(5).u8(2), 0x80040109);
    const stored = await c.f.mail.parse(await c.f.store.getBlob(c.f.scope.get('messages', item.id).blob));
    assert.equal(stored.subject, 'concurrent');
    assert.equal(stored.attachments[0].filename, 'original.txt');
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail, c.f.auth).mutate({
        ids: [item.id],
        action: 'delete'
    });
    await c.rop(12, 0, new Writer().u8(1).u8(2), 0x80040109);
    assert.equal(
        c.f.scope.get('messages', item.id),
        null,
        'a stale MAPI handle must not recreate a deleted draft'
    );
});

test('MAPI inline part regrouping preserves attachment identities and MIME metadata after reopening', async (t) => {
    const c = await mailboxSession(t);
    await c.draft();
    await c.rop(10, 1, setProperties([[0x10130102, Buffer.from('<p><img src="cid:picture"></p>')]]));
    for (const [name, inline] of [
        ['file.dat', false],
        ['pixel.png', true]
    ]) {
        await c.rop(0x23, 1, new Writer().u8(2));
        await c.rop(
            10,
            2,
            setProperties([
                [0x3707001f, name],
                [0x37010102, Buffer.from(name)],
                [0x370e001f, inline ? 'image/png' : 'application/octet-stream'],
                [0x37140003, inline ? 4 : 0],
                [0x3712001f, inline ? 'picture' : ''],
                [0x370b0003, inline ? 1 : 0xffffffff]
            ])
        );
        await c.rop(0x25, 1, new Writer().u8(2).u8(2));
    }
    await c.save();
    const item = c.f.scope.list('messages')[0];
    const parsed = await c.f.mail.parse(await c.f.store.getBlob(item.blob));
    for (const [index, file] of parsed.attachments.entries())
        assert.equal(item.mapiAttachmentNumbers[index], file.filename === 'pixel.png' ? 1 : 0);
    await c.rop(
        3,
        0,
        new Writer().u8(5).u16(1252).u64(fid(c.f.box, item.folder)).u8(0).u64(fid(c.f.box, item.id))
    );
    await c.rop(0x22, 5, new Writer().u8(6).u8(0).u32(1));
    const read = (await c.rop(7, 6, new Writer().u16(4096).u16(1).u16(2).u32(0x3712001f).u32(0x370b0003))).r;
    assert.equal(read.u8(), 1);
    assert.equal(read.u8(), 0);
    assert.equal(read.string(true), 'picture');
    assert.equal(read.u8(), 0);
    assert.equal(read.u32(), 1);
    read.end();
});

test('Outlook configuration sorts use actual stored binary and missing values', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    for(const [subject,value] of [['Second',2],['First',1],['Missing',null]]) {
        await associatedMessage(c,inbox);
        await c.rop(0x0a,2,setProperties([[0x0037001f,subject],...(value===null?[]:[[0x684f0102,Buffer.from([value])]])]));
        await c.rop(0x0c,0,new Writer().u8(2).u8(14));
    }
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(5,1,new Writer().u8(2).u8(2));await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x0037001f));
    await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(0x684f0102).u8(0));
    const result=await c.rop(0x15,2,new Writer().u8(2).u8(1).u16(100));assert.equal(result.r.u8(),2);assert.equal(result.r.u16(),3);
    const names=[];for(let i=0;i<3;i++){assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);names.push(result.r.string(true));}
    assert.deepEqual(names,['Missing','First','Second']);result.r.end();
});

test('Outlook can subscribe to its saved associated message without advertising new mail', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await associatedMessage(c,inbox);
    const saved=await c.rop(0x0c,0,new Writer().u8(2).u8(14));saved.r.u8();const mid=saved.r.u64();
    await c.rop(0x29,0,new Writer().u8(3).u16(0x12).u8(0).u64(fid(c.f.box,inbox.id)).u64(mid));
    await c.rop(0x0a,2,setProperties([[0x68490003,42]]));
    const result=await c.rop(0x0c,0,new Writer().u8(2).u8(14));result.r.u8();assert.equal(result.r.u64(),mid);
    assert.equal(result.r.u8(),0x2a);assert.equal(result.r.u32(),c.handles[3]);assert.equal(result.r.u8(),0);
    assert.equal(result.r.u16(),0x8010);assert.equal(result.r.u64(),fid(c.f.box,inbox.id));assert.equal(result.r.u64(),mid);assert.equal(result.r.u16(),0);result.r.end();
    assert.equal(c.f.scope.list('messages').length,0);
});

test('Outlook recursive hierarchy tables include descendants, relative depth and changes below direct children', async t => {
    const c=await mailboxSession(t);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Hierarchy parent',1,2));const parent=c.f.scope.list('folders',f=>f.name==='Hierarchy parent')[0];
    await c.rop(0x1c,2,createFolderFields('Hierarchy child',1,3));const child=c.f.scope.list('folders',f=>f.name==='Hierarchy child')[0];
    const shallow=await c.rop(4,1,new Writer().u8(4).u8(0));const shallowCount=shallow.r.u32();
    const deep=await c.rop(4,1,new Writer().u8(5).u8(0x4c));assert.equal(deep.r.u32(),shallowCount+1);
    await c.rop(0x12,5,new Writer().u8(0).u16(2).u32(0x3001001f).u32(0x30050003));
    const result=await c.rop(0x15,5,new Writer().u8(2).u8(1).u16(100));result.r.u8();const count=result.r.u16(),rows=[];
    for(let i=0;i<count;i++){assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);const name=result.r.string(true);assert.equal(result.r.u8(),0);rows.push([name,result.r.u32()]);}
    const at=rows.findIndex(r=>r[0]==='Hierarchy parent');assert.deepEqual(rows.slice(at,at+2),[['Hierarchy parent',0],['Hierarchy child',1]]);
    const rename=await c.rop(0x0a,3,setProperties([[0x3001001f,'Hierarchy renamed']]));assert.equal(rename.r.u16(),0);
    assert.equal(rename.r.u8(),0x2a);assert.equal(rename.r.u32(),c.handles[5]);assert.equal(rename.r.u8(),0);assert.equal(rename.r.u16(),0x100);assert.equal(rename.r.u16(),1);rename.r.end();
    assert.equal(c.f.scope.get('folders',child.id).parent,parent.id);
    await c.rop(4,1,new Writer().u8(6).u8(0x20),0x80040102);
});

test('Outlook delivery time remains stable when reading a message updates its modification time', async t => {
    const c=await mailboxSession(t),message=await c.f.deliver('Stable received date',new Date('2026-05-01T12:00:00Z'));
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    const date=async()=>{const result=await c.rop(7,1,new Writer().u16(100).u16(0).u16(1).u32(0x0e060040));assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);return result.r.u64();};
    const before=await date();await c.rop(0x11,0,new Writer().u8(1).u8(0));assert.equal(await date(),before);
    assert.equal(before,(BigInt(Date.parse('2026-05-01T12:00:00Z'))+11644473600000n)*10000n);
});

test('Outlook large named-property requests preserve every ID and reject oversized registration atomically', async t => {
    const c=await mailboxSession(t),guid='12345678123456781234567812345678';
    const batch=Array.from({length:300},(_,lid)=>({nameKind:0,guid,lid}));
    const created=await c.rop(0x56,0,nameRequest(batch));assert.equal(created.r.u16(),300);
    const ids=Array.from({length:300},()=>created.r.u16());created.r.end();assert.equal(new Set(ids).size,300);
    const reverse=new Writer().u16(ids.length);for(const id of ids)reverse.u16(id);
    const result=await c.rop(0x55,0,reverse);assert.equal(result.r.u16(),300);
    for(let i=0;i<300;i++){assert.equal(result.r.u8(),0);assert.equal(result.r.take(16).toString('hex'),guid);assert.equal(result.r.u32(),i);}result.r.end();
    const before=c.f.store.sequence;
    await c.rop(0x56,0,nameRequest(Array.from({length:1001},(_,i)=>({nameKind:0,guid,lid:i+1000}))),0x8007000e);
    assert.equal(c.f.store.sequence,before);assert.equal(c.f.scope.list('mapiNamedProperties').length,300);
    await c.f.restart();const next=await mailboxSession(t,c.f),again=await next.rop(0x56,0,nameRequest(batch,0));assert.equal(again.r.u16(),300);
    assert.deepEqual(Array.from({length:300},()=>again.r.u16()),ids);again.r.end();
});

test('Outlook rules-table reads report the actual absence of Exchange rules and do not fabricate rule modification support', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));
    const opened=await c.rop(0x3f,1,new Writer().u8(2).u8(0x40));opened.r.end();
    await c.rop(0x12,2,new Writer().u8(0).u16(2).u32(0x66740014).u32(0x6682001f));
    const rows=await c.rop(0x15,2,new Writer().u8(2).u8(1).u16(100));assert.equal(rows.r.u8(),2);assert.equal(rows.r.u16(),0);rows.r.end();
    await c.rop(0x3f,1,new Writer().u8(3).u8(1),0x80070057);
    const wire=new Writer().u8(0x41).u8(0).u8(1).u8(0).u16(0).finish(),before=c.f.store.sequence;
    const rejected=new Reader((await c.call('Execute',executeBody(wire,c.handles))).body);assert.equal(rejected.u32(),0);assert.equal(rejected.u32(),0x80040102);assert.equal(c.f.store.sequence,before);
});

test('Outlook server-identifier restrictions preserve typed values and associated metadata after restart', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    const identifier=new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u64(0x12340001n).u32(0).finish();
    await associatedMessage(c,inbox);await c.rop(0x0a,2,setProperties([[0x674100fb,identifier]]));const saved=await c.rop(0x0c,0,new Writer().u8(2).u8(2));saved.r.u8();const mid=saved.r.u64();
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(5,1,new Writer().u8(3).u8(2));
    await c.rop(0x12,3,new Writer().u8(0).u16(1).u32(0x674100fb));
    const expression=new Writer().u8(4).u8(4).u32(0x674100fb).u32(0x674100fb).u16(identifier.length).bytes(identifier).finish();
    await c.rop(0x14,3,new Writer().u8(0).u16(expression.length).bytes(expression));
    const result=await c.rop(0x15,3,new Writer().u8(2).u8(1).u16(10));assert.equal(result.r.u8(),2);assert.equal(result.r.u16(),1);assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);assert.deepEqual(result.r.take(result.r.u16()),identifier);result.r.end();
    const parsed=require('../server/coremx/mapi-restrictions').parse(expression);assert.deepEqual(require('../server/coremx/mapi-restrictions').serialize(parsed,true,require('../server/coremx/mapi-rops').encodeValue),expression);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,inbox.id)).u8(0).u64(mid));
    const read=await next.rop(7,1,new Writer().u16(100).u16(0).u16(1).u32(0x674100fb));read.r.u8();assert.equal(read.r.u8(),0);assert.deepEqual(read.r.take(read.r.u16()),identifier);read.r.end();
});

test('Outlook malformed server identifiers cannot publish an earlier operation in the same request', async t => {
    const c=await mailboxSession(t);await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    for(const identifier of [Buffer.alloc(0),Buffer.from([2]),Buffer.from([1,0])]) {
        const create=new Writer().u8(0x1c).u8(0).u8(1).bytes(createFolderFields('Invalid identifier batch').finish());
        create.u8(0x0a).u8(0).u8(2).bytes(setProperties([[0x674100fb,identifier]]).finish());
        const before=c.f.store.sequence,r=new Reader((await c.call('Execute',executeBody(create.finish(),c.handles))).body);
        assert.equal(r.u32(),0);assert.equal(r.u32(),0x80070057);assert.equal(c.f.store.sequence,before);assert.equal(c.f.scope.list('folders',f=>f.name==='Invalid identifier batch').length,0);
    }
});

test('Outlook ordinary messages can save in a generic folder with exact subject parts and stay in that folder after restart', async t => {
    const c=await mailboxSession(t);await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    const created=await c.rop(0x1c,1,createFolderFields('Ordinary message destination'));const folder=created.r.u64();
    await c.rop(6,2,new Writer().u8(3).u16(0xfff).u64(folder).u8(0));
    const set=await c.rop(0x0a,3,setProperties([[0x001a001f,'IPM.Note'],[0x003d001f,'Re: '],[0x0e1d001f,'Folder subject']]));assert.equal(set.r.u16(),0);
    const saved=await c.rop(0x0c,2,new Writer().u8(3).u8(10));saved.r.u8();const mid=saved.r.u64();
    const record=c.f.scope.list('messages')[0];assert.equal(fid(c.f.box,record.folder),folder);assert.equal(record.subject,'Re: Folder subject');assert.equal(record.draft,true);assert.equal(c.f.scope.list('outbox').length,0);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(folder).u8(0).u64(mid));
    const read=await next.rop(7,1,new Writer().u16(100).u16(0).u16(3).u32(0x0037001f).u32(0x003d001f).u32(0x0e1d001f));assert.equal(read.r.u8(),1);
    const values=[];for(let i=0;i<3;i++){assert.equal(read.r.u8(),0);values.push(read.r.string(true));}assert.deepEqual(values,['Re: Folder subject','Re: ','Folder subject']);read.r.end();
});

test('Outlook QueryRows reports read direction and end-of-table independently of NoAdvance', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await c.f.deliver('One row');
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(0));await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x0037001f));
    const peek=await c.rop(0x15,2,new Writer().u8(1).u8(1).u16(10));assert.equal(peek.r.u8(),2);assert.equal(peek.r.u16(),1);assert.equal((await c.rop(0x17,2)).r.u32(),0);
    const forward=await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(10));assert.equal(forward.r.u8(),2);assert.equal(forward.r.u16(),1);
    const end=await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(10));assert.equal(end.r.u8(),2);assert.equal(end.r.u16(),0);
    const backward=await c.rop(0x15,2,new Writer().u8(0).u8(0).u16(10));assert.equal(backward.r.u8(),0);assert.equal(backward.r.u16(),1);assert.equal((await c.rop(0x17,2)).r.u32(),0);
});

test('Outlook multivalue table instances sort real scalar values with distinct keys, filter/page correctly and survive restart', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    const registered=await c.rop(0x56,0,nameRequest([{nameKind:0,guid:'12345678123456781234567812345678',lid:10},{nameKind:0,guid:'12345678123456781234567812345678',lid:11}]));registered.r.u16();const id=registered.r.u16(),other=registered.r.u16();
    for(const [subject,values] of [['Alpha',[30,10,10]],['Beta',[]],['Gamma',[20]],['Delta',null]]) {
        await associatedMessage(c,inbox);await c.rop(0x0a,2,setProperties([[0x0037001f,subject],...(values===null?[]:[[id*65536+0x1003,values]])]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
    }
    const columns=new Writer().u8(0).u16(5).u32(0x0037001f).u32(id*65536+0x3003).u32(0x674d0014).u32(0x674e0003).u32(0x0ff60102);
    async function setup(client) {
        await client.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await client.rop(5,1,new Writer().u8(2).u8(2));await client.rop(0x12,2,columns);
        await client.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(id*65536+0x3003).u8(0));
    }
    async function read(client,count=100) {
        const {r}=await client.rop(0x15,2,new Writer().u8(2).u8(1).u16(count));const origin=r.u8(),length=r.u16(),rows=[];
        for(let i=0;i<length;i++) {
            assert.equal(r.u8(),1);assert.equal(r.u8(),0);const subject=r.string(true),flag=r.u8();let value;
            if(flag===10)assert.equal(r.u32(),0x8004010f);else {assert.equal(flag,0);value=r.u32();}
            assert.equal(r.u8(),0);const instanceId=r.u64().toString();assert.equal(r.u8(),0);const number=r.u32();assert.equal(r.u8(),0);const key=r.take(r.u16()).toString('hex');
            rows.push({subject,value,instanceId,number,key});
        }
        r.end();return {origin,rows};
    }
    await setup(c);assert.equal((await c.rop(0x17,2)).r.u32(),0);
    const all=await read(c);assert.equal(all.origin,2);assert.equal(all.rows.length,6);assert.deepEqual(new Set(all.rows.filter(r=>r.value===undefined).map(r=>r.subject)),new Set(['Beta','Delta']));
    assert.deepEqual(all.rows.filter(r=>r.value!==undefined).map(r=>r.value),[10,10,20,30]);assert.equal(new Set(all.rows.map(r=>r.key)).size,6);
    const alpha=all.rows.filter(r=>r.subject==='Alpha');assert.equal(new Set(alpha.map(r=>r.instanceId)).size,1);assert.deepEqual(alpha.map(r=>r.number),[2,3,1]);
    await c.rop(0x18,2,new Writer().u8(0).u32(0).u8(1));await read(c,1);const before=c.f.store.sequence;
    await c.rop(0x13,2,new Writer().u8(0).u16(2).u16(0).u16(0).u32(id*65536+0x3003).u8(0).u32(other*65536+0x3003).u8(0),0x80040117);
    assert.equal((await c.rop(0x17,2)).r.u32(),1);assert.equal(c.f.store.sequence,before);
    const filter=new Writer().u8(4).u8(4).u32(id*65536+0x3003).u32(id*65536+3).u32(10).finish();await c.rop(0x14,2,new Writer().u8(0).u16(filter.length).bytes(filter));
    const first=await read(c,1),second=await read(c,1);assert.equal(first.origin,1);assert.equal(second.origin,2);assert.equal(first.rows[0].value,10);assert.equal(second.rows[0].value,10);assert.notEqual(first.rows[0].key,second.rows[0].key);
    await c.f.restart();const next=await mailboxSession(t,c.f);await setup(next);assert.deepEqual((await read(next)).rows,all.rows);
});

test('Outlook multivalue Unicode/ANSI projections encode scalars and invalid instance definitions preserve the previous view', async t => {
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0],registered=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'12345678123456781234567812345678',name:'Instance strings'}]));registered.r.u16();const id=registered.r.u16();
    await associatedMessage(c,inbox);await c.rop(0x0a,2,setProperties([[id*65536+0x101f,['Zulu','Résumé']]]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(2));
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(id*65536+0x301e));await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(id*65536+0x301f).u8(0));
    const read=await c.rop(0x15,2,new Writer().u8(0).u8(1).u16(100));assert.equal(read.r.u8(),2);assert.equal(read.r.u16(),2);const values=[];for(let i=0;i<2;i++){assert.equal(read.r.u8(),1);assert.equal(read.r.u8(),0);values.push(read.r.string());}assert.deepEqual(values,['Résumé','Zulu']);read.r.end();
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(id*65536+0x2003),0x80070057);
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(id*65536+0x7003),0x80070057);
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(id*65536+0x3003),0x80070057);
    assert.equal((await c.rop(0x17,2)).r.u32(),2);
});

test('Outlook multivalue expansion rejects excessive fan-out instead of dropping rows', async () => {
    const table=require('../server/coremx/mapi-table'),values=Array.from({length:256},(_,i)=>i),items=Array.from({length:258},(_,id)=>({id}));
    await assert.rejects(table.expand(items,0x80013003,async()=>values),error=>error.mapiCode===0x80040117);
    assert.equal(items.some(item=>item.mvInstance),false);
});

function specialTableRequest(flags=4,version=0,stat) {
    const w=new Writer().u32(flags).u8(stat ? 255 : 0);if(stat)for(const n of stat)w.u32(n);
    w.u8(version===null ? 0 : 255);if(version!==null)w.u32(version);return w.u32(0).finish();
}
function specialTableResponse(bytes) {
    const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32(),codepage=r.u32(),version=r.u8() ? r.u32() : null,rows=[];
    if(r.u8()) {
        const count=r.u32();
        for(let i=0;i<count;i++) {
            assert.equal(r.u32(),6);assert.equal(r.u32(),0x0fff0102);assert.equal(r.u8(),255);const entryId=Buffer.from(r.take(r.u32()));
            assert.equal(r.u32(),0x36000003);const flags=r.u32();assert.equal(r.u32(),0x30050003);const depth=r.u32();assert.equal(r.u32(),0xfffd0003);const id=r.u32();
            assert.equal(r.u32(),codepage===1200 ? 0x3001001f : 0x3001001e);assert.equal(r.u8(),255);const name=r.string(codepage===1200);
            assert.equal(r.u32(),0xfffb000b);const master=r.u8();rows.push({entryId,flags,depth,id,name,master});
        }
    }
    assert.equal(r.u32(),0);r.end();return {error,codepage,version,rows};
}

test('Outlook NSPI GetSpecialTable returns the real read-only GAL hierarchy with permanent container IDs and exact replay', async t => {
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const wire=specialTableRequest(0x80000004),response=await c.call('GetSpecialTable',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');
    const table=specialTableResponse(response.body);assert.equal(table.error,0);assert.equal(table.codepage,1200);assert.equal(table.version,1);assert.equal(table.rows.length,1);
    const row=table.rows[0];assert.equal(row.name,'Global Address List');assert.equal(row.flags,9);assert.equal(row.depth,0);assert.equal(row.id,0);assert.equal(row.master,0);
    const id=new Reader(row.entryId);assert.equal(id.u32(),0);assert.equal(id.take(16).toString('hex'),'dca740c8c042101ab4b908002b2fe182');assert.equal(id.u32(),1);assert.equal(id.u32(),0x100);assert.equal(id.string(),'/');id.end();
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);
    const unchanged=specialTableResponse((await c.call('GetSpecialTable',specialTableRequest(4,1),{target:'/mapi/nspi/'})).body);assert.equal(unchanged.version,1);assert.equal(unchanged.rows.length,0);
    await c.f.restart();const next=await client(t,c.f);await next.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const again=specialTableResponse((await next.call('GetSpecialTable',specialTableRequest(),{target:'/mapi/nspi/'})).body);assert.deepEqual(again.rows,table.rows);assert.equal(again.version,table.version);
});

test('Outlook NSPI hierarchy respects ANSI/Unicode flags, empty template locales and explicit codepage errors', async t => {
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const ansi=specialTableResponse((await c.call('GetSpecialTable',specialTableRequest(0,null),{target:'/mapi/nspi/'})).body);assert.equal(ansi.codepage,1252);assert.equal(ansi.rows[0].name,'Global Address List');
    const stat=[0,0,0,0,0,0,1200,1041,1041],templates=specialTableResponse((await c.call('GetSpecialTable',specialTableRequest(6,0,stat),{target:'/mapi/nspi/'})).body);assert.equal(templates.error,0);assert.equal(templates.version,null);assert.equal(templates.rows.length,0);assert.equal(templates.codepage,1252);
    const bad=specialTableResponse((await c.call('GetSpecialTable',specialTableRequest(0,0,stat),{target:'/mapi/nspi/'})).body);assert.equal(bad.error,0x8004011e);assert.equal(bad.rows.length,0);
    const malformed=await c.call('GetSpecialTable',new Writer().u32(4).u8(1).u32(0).finish(),{target:'/mapi/nspi/'});assert.equal(malformed.headers['x-responsecode'],'12');
    const valid=await c.call('GetSpecialTable',specialTableRequest(),{target:'/mapi/nspi/'});assert.equal(valid.headers['x-responsecode'],'0');assert.equal(specialTableResponse(valid.body).rows.length,1);
});

test('Outlook can read the GAL container properties without receiving a user entry or granting directory writes', async t => {
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const stat=[0,0,0,0,0,0,1252,1033,1033],request=new Writer().u32(0).u8(255);for(const n of stat)request.u32(n);
    const tags=[0xfffd0003,0x0ffe0003,0x39000003,0xfffb000b];request.u8(255).u32(tags.length);for(const tag of tags)request.u32(tag);request.u32(0);
    const result=await c.call('GetProps',request.finish(),{target:'/mapi/nspi/'}),r=new Reader(result.body);assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),1252);assert.equal(r.u8(),255);assert.equal(r.u32(),4);
    assert.equal(r.u32(),tags[0]);assert.equal(r.u32(),0);assert.equal(r.u32(),tags[1]);assert.equal(r.u32(),4);assert.equal(r.u32(),tags[2]);assert.equal(r.u32(),0x100);assert.equal(r.u32(),tags[3]);assert.equal(r.u8(),0);assert.equal(r.u32(),0);r.end();
    const ephemeral=new Writer().u32(2).u8(255);for(const n of stat)ephemeral.u32(n);ephemeral.u8(255).u32(1).u32(0x0fff0102).u32(0);
    const typed=new Reader((await c.call('GetProps',ephemeral.finish(),{target:'/mapi/nspi/'})).body);typed.u32();assert.equal(typed.u32(),0);typed.u32();typed.u8();assert.equal(typed.u32(),1);assert.equal(typed.u32(),0x0fff0102);assert.equal(typed.u8(),255);
    const entry=new Reader(typed.take(typed.u32()));assert.equal(entry.u32(),0x87);entry.take(16);assert.equal(entry.u32(),1);assert.equal(entry.u32(),0x100);assert.equal(entry.u32(),0);entry.end();assert.equal(typed.u32(),0);typed.end();
});

const categoryColumns=[0x0037001f,0x0ff50003,0x30050003,0x36020003,0x36030003,0x674d0014,0x674e0003,0x674a0014];
function categoryColumnFields(){const w=new Writer().u8(0).u16(categoryColumns.length);for(const tag of categoryColumns)w.u32(tag);return w;}
function categorySortFields(expanded=0,orders=[[0x0037001f,0]],count=1){const w=new Writer().u8(0).u16(orders.length).u16(count).u16(expanded);for(const [tag,direction] of orders)w.u32(tag).u8(direction);return w;}
function categoryRow(r) {
    assert.equal(r.u8(),1);const values=[];
    for(const tag of categoryColumns) {
        const flag=r.u8();if(flag===10){assert.equal(r.u32(),0x8004010f);values.push(undefined);continue;}assert.equal(flag,0);
        values.push((tag&0xffff)===31 ? r.string(true) : (tag&0xffff)===20 ? r.u64() : r.u32());
    }
    const [subject,type,depth,count,unread,id,instance,mid]=values;return {subject,type,depth,count,unread,id,instance,mid};
}
async function categoryRead(c,handle=2,count=100){const result=await c.rop(0x15,handle,new Writer().u8(0).u8(1).u16(count));const origin=result.r.u8(),length=result.r.u16(),rows=Array.from({length},()=>categoryRow(result.r));result.r.end();return {origin,rows};}
async function categoryFixture(t,expanded=0,orders,count=1) {
    const c=await mailboxSession(t),first=await c.f.deliver('Alpha'),second=await c.f.deliver('Alpha'),third=await c.f.deliver('Beta');
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).mutate({ids:[second.id],action:'read',value:true});
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(0));await c.rop(0x12,2,categoryColumnFields());await c.rop(0x13,2,categorySortFields(expanded,orders,count));
    return Object.assign(c,{first,second,third,inbox});
}

test('Outlook category headers contain actual counts and expand/collapse without creating message objects or losing the cursor', async t => {
    const c=await categoryFixture(t),initial=await categoryRead(c);assert.equal(initial.origin,2);
    assert.deepEqual(initial.rows.map(r=>[r.subject,r.type,r.depth,r.count,r.unread,r.mid]),[['Alpha',4,0,2,1,0n],['Beta',4,0,1,1,0n]]);
    const alpha=initial.rows[0];assert.equal(alpha.id&0xffffn,0xffffn);
    const op=new Writer().u8(0x59).u8(0).u8(2).u16(1).u64(alpha.id).finish(),frame=10+c.handles.length*4;
    const tiny=ropResponse((await c.call('Execute',executeBody(op,c.handles,frame+15))).body).operations;assert.equal(tiny.u8(),0xff);
    const position=await c.rop(0x17,2);assert.equal(position.r.u32(),2);assert.equal(position.r.u32(),2);
    const expanded=await c.rop(0x59,2,new Writer().u16(1).u64(alpha.id));assert.equal(expanded.r.u32(),2);assert.equal(expanded.r.u16(),1);const leaf=categoryRow(expanded.r);assert.equal(leaf.subject,'Alpha');assert.equal(leaf.type,1);assert.equal(leaf.depth,1);assert.ok([fid(c.f.box,c.first.id),fid(c.f.box,c.second.id)].includes(leaf.mid));expanded.r.end();
    const end=await c.rop(0x17,2);assert.equal(end.r.u32(),4);assert.equal(end.r.u32(),4);
    await c.rop(0x59,2,new Writer().u16(1).u64(alpha.id),0x4f8);
    await c.rop(0x18,2,new Writer().u8(0).u32(1).u8(1));const marked=await c.rop(0x1b,2),bookmark=Buffer.from(marked.r.take(marked.r.u16()));
    const collapsed=await c.rop(0x5a,2,new Writer().u64(alpha.id));assert.equal(collapsed.r.u32(),2);collapsed.r.end();
    const seek=await c.rop(0x19,2,new Writer().u16(bookmark.length).bytes(bookmark).u32(0).u8(1));assert.equal(seek.r.u8(),1);assert.equal(seek.r.u8(),0);assert.equal(seek.r.u32(),0);seek.r.end();
    assert.equal((await categoryRead(c,2,1)).rows[0].subject,'Beta');
    await c.rop(0x5a,2,new Writer().u64(alpha.id),0x4f7);await c.rop(0x59,2,new Writer().u16(1).u64(123n),0x8004010f);
    assert.equal(c.f.scope.list('messages').length,3);assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook nested categories retain independent state and derive each header from real descendants', async t => {
    const c=await categoryFixture(t,1,[[0x001a001f,0],[0x0037001f,0]],2),initial=await categoryRead(c);
    assert.deepEqual(initial.rows.map(r=>[r.type,r.depth,r.count,r.unread]),[[3,0,3,2],[4,1,2,1],[4,1,1,1]]);
    const root=initial.rows[0],alpha=initial.rows[1];const expanded=await c.rop(0x59,2,new Writer().u16(10).u64(alpha.id));assert.equal(expanded.r.u32(),2);assert.equal(expanded.r.u16(),2);for(let i=0;i<2;i++){const row=categoryRow(expanded.r);assert.equal(row.type,1);assert.equal(row.depth,2);}expanded.r.end();
    const collapsed=await c.rop(0x5a,2,new Writer().u64(root.id));assert.equal(collapsed.r.u32(),4);
    const reopened=await c.rop(0x59,2,new Writer().u16(10).u64(root.id));assert.equal(reopened.r.u32(),4);assert.equal(reopened.r.u16(),4);
    assert.deepEqual(Array.from({length:4},()=>categoryRow(reopened.r)).map(r=>[r.type,r.depth]),[[3,1],[1,2],[1,2],[4,1]]);reopened.r.end();
});

test('Outlook saved category state restores another matching table with a scoped cursor bookmark and rejects foreign definitions', async t => {
    const c=await categoryFixture(t,1),rows=(await categoryRead(c)).rows,target=rows.find(r=>r.type===1&&r.subject==='Beta');
    const state=await c.rop(0x6b,2,new Writer().u64(target.id).u32(0)),bytes=Buffer.from(state.r.take(state.r.u16()));state.r.end();
    await c.rop(5,1,new Writer().u8(3).u8(0));await c.rop(0x12,3,categoryColumnFields());await c.rop(0x13,3,categorySortFields(0));
    const restore=await c.rop(0x6c,3,new Writer().u16(bytes.length).bytes(bytes)),bookmark=Buffer.from(restore.r.take(restore.r.u16()));restore.r.end();
    assert.equal((await c.rop(0x17,3)).r.u32(),4);assert.equal((await categoryRead(c,3,1)).rows[0].subject,'Beta');
    await c.rop(0x19,3,new Writer().u16(bookmark.length).bytes(bookmark).u32(0).u8(1));assert.equal((await c.rop(0x17,3)).r.u32(),4);
    await c.rop(0x19,2,new Writer().u16(bookmark.length).bytes(bookmark).u32(0).u8(1),0x80040405);
    const bad=Buffer.from(bytes);bad[5]^=1;await c.rop(0x6c,3,new Writer().u16(bad.length).bytes(bad),0x80040405);assert.equal((await c.rop(0x17,3)).r.u32(),4);
    const drafts=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(2,0,new Writer().u8(4).u64(fid(c.f.box,drafts.id)).u8(0));await c.rop(5,4,new Writer().u8(5).u8(0));await c.rop(0x12,5,categoryColumnFields());await c.rop(0x13,5,categorySortFields(0));await c.rop(0x6c,5,new Writer().u16(bytes.length).bytes(bytes),0x80040405);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,c.inbox.id)).u8(0));await next.rop(5,1,new Writer().u8(2).u8(0));await next.rop(0x12,2,categoryColumnFields());await next.rop(0x13,2,categorySortFields(0));await next.rop(0x6c,2,new Writer().u16(bytes.length).bytes(bytes));assert.equal((await categoryRead(next,2,1)).rows[0].subject,'Beta');
});

test('Outlook bookmarks survive row removal, support custom FindRow and fractional seeks, and invalidate on sort/restrict/reset', async t => {
    const c=await mailboxSession(t),messages=[];for(const subject of ['Alpha','Beta','Gamma'])messages.push(await c.f.deliver(subject));
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(0));await c.rop(0x12,2,categoryColumnFields());await c.rop(0x13,2,categorySortFields(0,[[0x0037001f,0]],0));
    await c.rop(0x18,2,new Writer().u8(0).u32(1).u8(1));const created=await c.rop(0x1b,2),bytes=Buffer.from(created.r.take(created.r.u16()));
    await new (require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).mutate({ids:[messages[1].id],action:'delete'});
    const pending=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(pending.u8(),0x2a);assert.equal(pending.u32(),c.handles[2]);assert.equal(pending.u8(),0);assert.equal(pending.u16(),0x8100);assert.equal(pending.u16(),1);pending.end();
    const expression=equalsString(0x0037001f,'Gamma'),find=new Writer().u8(0).u16(expression.length).bytes(expression).u8(3).u16(bytes.length).bytes(bytes);
    const found=await c.rop(0x4f,2,find);assert.equal(found.r.u8(),1);assert.equal(found.r.u8(),1);assert.equal(categoryRow(found.r).subject,'Gamma');found.r.end();
    await c.rop(0x1a,2,new Writer().u32(1).u32(2));assert.equal((await c.rop(0x17,2)).r.u32(),1);await c.rop(0x1a,2,new Writer().u32(1).u32(0),0x80070057);
    await c.rop(0x89,2,new Writer().u16(bytes.length).bytes(bytes));await c.rop(0x19,2,new Writer().u16(bytes.length).bytes(bytes).u32(0).u8(1),0x80040405);
    for(const kind of ['sort','restrict','reset']) {
        const current=await c.rop(0x1b,2),bookmark=Buffer.from(current.r.take(current.r.u16()));
        if(kind==='sort')await c.rop(0x13,2,categorySortFields(0,[[0x0037001f,0]],0));
        else if(kind==='restrict')await c.rop(0x14,2,new Writer().u8(0).u16(0));
        else await c.rop(0x81,2);
        await c.rop(0x19,2,new Writer().u16(bookmark.length).bytes(bookmark).u32(0).u8(1),0x80040405);
    }
});

test('Outlook bookmark and category bounds fail explicitly and bookmark retries replay without allocating another cursor', async t => {
    const c=await categoryFixture(t),first=await c.rop(0x1b,2),bytes=Buffer.from(first.r.take(first.r.u16())),replay=await c.handler({...first.response.request,body:Readable.from([first.wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),first.response.raw);
    for(let i=1;i<64;i++)await c.rop(0x1b,2);await c.rop(0x1b,2,new Writer(),0x8007000e);await c.rop(0x89,2,new Writer().u16(bytes.length).bytes(bytes));await c.rop(0x1b,2);
    const category=require('../server/coremx/mapi-categories'),items=Array.from({length:4097},(_,id)=>({id:'bounded_'+id})),table={folder:c.inbox.id,columns:[],orders:[{tag:0x0037001f,direction:0}],categories:1,expanded:0};
    await assert.rejects(category.model(c.f.box,table,items,async(item,tag)=>tag===0x0037001f ? item.id : 0),error=>error.mapiCode===0x80040117);
});
function directoryEquals(tag,text) {return new Writer().u8(4).u8(4).u32(tag).u8(255).u32(tag).u8(255).string(text,(tag&0xffff)===31).finish();}
test('Outlook address-book HTTP search decodes wide Boolean counts and nullable tagged string values',async t=>{
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const filter=new Writer().u8(1).u32(2).bytes(directoryEquals(0x39fe001f,c.f.box.email)).bytes(directoryEquals(0x3001001f,'unmatched name')).finish();
    const response=await c.call('GetMatches',matchesRequest(filter,[0x39fe001f]),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=matchesResponse(response.body);assert.equal(result.error,0);assert.deepEqual(result.rows,[[c.f.box.email]]);
});
test('Outlook directory restriction values preserve binary counts, reject malformed pointers and never match null comparisons',async t=>{
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const tag=0x0ff60102,mid=require('../server/coremx/mapi-directory').mid(c.f.box),binary=new Writer().u32(mid).finish();
    const exact=new Writer().u8(4).u8(4).u32(tag).u8(255).u32(tag).u8(255).u32(binary.length).bytes(binary).finish();
    const result=matchesResponse((await c.call('GetMatches',matchesRequest(exact),{target:'/mapi/nspi/'})).body);assert.equal(result.error,0);assert.deepEqual(result.ids,[mid]);
    for(const filter of [new Writer().u8(4).u8(5).u32(0x39fe001f).u8(0).finish(),new Writer().u8(4).u8(5).u32(0x39fe001f).u8(255).u32(0x39fe001f).u8(0).finish()]) {
        const empty=matchesResponse((await c.call('GetMatches',matchesRequest(filter),{target:'/mapi/nspi/'})).body);assert.equal(empty.error,0);assert.deepEqual(empty.ids,[]);
    }
    for(const filter of [new Writer().u8(1).u32(65536).finish(),new Writer().u8(3).u32(1).u32(0x39fe001f).u8(2).finish(),new Writer().u8(4).u8(4).u32(tag).u8(255).u32(tag).u8(255).u32(128*1024+1).finish()]) {
        const response=await c.call('GetMatches',matchesRequest(filter),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'12');
    }
    const reader=new Reader(new Writer().bytes(exact).u32(0x12345678).finish()),filter=require('../server/coremx/mapi-restrictions').read(reader,{directory:true});assert.deepEqual(filter.value,binary);assert.equal(reader.u32(),0x12345678);reader.end();
});
test('Outlook directory ANR searches exact addresses and name prefixes consistently without exposing hidden entries',async t=>{
    const c=await client(t);await c.f.mail.createMailbox({email:'alice.two@example.test',owner:'two'});const hidden=await c.f.mail.createMailbox({email:'alice.hidden@example.test',owner:'hidden'});await c.f.store.transaction('hide-anr',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,hiddenFromAddressBook:true}}]);
    await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    for(const [value,expected] of [[c.f.box.email,[c.f.box.email]],['ALICE',['alice.two@example.test',c.f.box.email]],['=SMTP: '+c.f.box.email,[c.f.box.email]],['SMTP: missing@example.test',[]],['alice.hidden@example.test',[]],['',[]]]) {
        const response=await c.call('GetMatches',matchesRequest(directoryEquals(0x360c001f,value),[0x39fe001f]),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const result=matchesResponse(response.body);assert.equal(result.error,0);assert.deepEqual(result.rows.map(row=>row[0]).sort(),expected.sort());
    }
    const nested=new Writer().u8(0).u32(2).bytes(directoryEquals(0x360c001e,'alice')).u8(2).bytes(directoryEquals(0x39fe001f,'alice.two@example.test')).finish();
    assert.deepEqual(matchesResponse((await c.call('GetMatches',matchesRequest(nested,[0x39fe001f]),{target:'/mapi/nspi/'})).body).rows,[[c.f.box.email]]);
    const unsupported=Buffer.from(directoryEquals(0x360c001f,'alice'));unsupported[1]=5;assert.equal(matchesResponse((await c.call('GetMatches',matchesRequest(unsupported),{target:'/mapi/nspi/'})).body).error,0x80040102);
    const {candidates}=require('../server/coremx/mapi-directory-search'),all=await c.f.mail.search.directory();assert.equal(candidates(all,'SMTP: missing@example.test').length,0);assert.equal(candidates(all,'=SMTP: '+c.f.box.email)[0].id,c.f.box.id);
});
function matchesRequest(filter,columns=null,stat=[0,0,0,0,0,0,1252,1033,1033],requested=1000) {
    const w=new Writer().u32(0).u8(255);for(const n of stat)w.u32(n);
    w.u8(255).u32(2).u32(42).u32(43).u32(0).u8(filter ? 255 : 0);if(filter)w.bytes(filter);
    w.u8(0).u32(requested).u8(columns===null ? 0 : 255);if(columns!==null){w.u32(columns.length);for(const tag of columns)w.u32(tag);}
    return w.u32(0).finish();
}
function matchesResponse(bytes) {
    const r=new Reader(bytes);assert.equal(r.u32(),0);const error=r.u32(),stat=r.u8() ? Array.from({length:9},()=>r.u32()) : null;
    const ids=r.u8() ? Array.from({length:r.u32()},()=>r.u32()) : null,columns=r.u8() ? Array.from({length:r.u32()},()=>r.u32()) : null,rows=[];
    if(columns!==null)for(let i=0,n=r.u32();i<n;i++){assert.equal(r.u8(),1);rows.push(columns.map(tag=>{assert.equal(r.u8(),0);assert.equal(r.u8(),255);return r.string((tag&0xffff)===31);}));}
    assert.equal(r.u32(),0);r.end();return {error,stat,ids,columns,rows};
}
test('Outlook NSPI GetMatches applies real directory restrictions, returns sorted visible identities and exact replay',async t=>{
    const c=await client(t),a=await c.f.mail.createMailbox({email:'aaron@example.test',owner:'aaron'}),z=await c.f.mail.createMailbox({email:'zara@example.test',owner:'zara'});
    const hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});await c.f.mail.store.transaction('hide-match-fixture',()=>[{collection:'mailboxes',id:hidden.id,value:{...hidden,enabled:false}}]);
    await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const stat=[0,0,0x123456,0,7,12,1252,1033,1033],filter=new Writer().u8(3).u32(0x10001).u32(0x39fe001f).u8(255).u32(0x39fe001f).u8(255).string('@example.test',true).finish();
    const wire=matchesRequest(filter,[0x3001001f,0x39fe001f],stat),response=await c.call('GetMatches',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');
    const result=matchesResponse(response.body),directory=require('../server/coremx/mapi-directory');assert.equal(result.error,0);assert.deepEqual(result.ids,[a,c.f.box,z].sort((x,y)=>x.email.localeCompare(y.email)).map(directory.mid));
    assert.deepEqual(result.stat,stat.map((n,i)=>i===1 ? stat[2] : n));assert.deepEqual(result.rows.map(row=>row[1]),[a.email,c.f.box.email,z.email].sort());
    const replay=await c.handler({...response.request,body:Readable.from([wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),response.raw);
    const query=new Writer().u32(0).u8(255);for(const n of result.stat)query.u32(n);query.u32(result.ids.length);for(const id of result.ids)query.u32(id);query.u32(3).u8(255).u32(1).u32(0x39fe001f).u32(0);
    const queried=await c.call('QueryRows',query.finish(),{target:'/mapi/nspi/'});assert.equal(queried.headers['x-responsecode'],'0');
});
test('Outlook NSPI GetMatches rejects oversized, unsupported and invalid requests without truncating the table or changing STAT',async t=>{
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const filter=directoryEquals(0x39fe001f,c.f.box.email),stat=[0,0,0,0,0,0,1252,1033,1033];
    for(const [input,requested,expression,code] of [[stat,0,filter,0x80040403],[stat,100,null,0x80040102],[stat.map((n,i)=>i===1?99:n),100,filter,0x80040405],[stat.map((n,i)=>i===6?1200:n),100,filter,0x8004011e]]) {
        const r=matchesResponse((await c.call('GetMatches',matchesRequest(expression,null,input,requested),{target:'/mapi/nspi/'})).body);assert.equal(r.error,code);assert.deepEqual(r.stat,input);assert.equal(r.ids,null);assert.equal(r.columns,null);
    }
    const none=matchesResponse((await c.call('GetMatches',matchesRequest(directoryEquals(0x39fe001f,'missing@example.test')),{target:'/mapi/nspi/'})).body);assert.equal(none.error,0);assert.deepEqual(none.ids,[]);
    const nested=new Writer().u8(0).u32(2).bytes(filter).u8(2).bytes(directoryEquals(0x39fe001f,'other@example.test')).finish();assert.equal(matchesResponse((await c.call('GetMatches',matchesRequest(nested),{target:'/mapi/nspi/'})).body).ids.length,1);
    const malformed=await c.call('GetMatches',new Writer().u32(0).u8(0).u8(0).u32(0).u8(255).u8(3).finish(),{target:'/mapi/nspi/'});assert.equal(malformed.headers['x-responsecode'],'12');
});

test('Outlook message reads accept large property sets, retain ordered errors and parse MIME once within output bounds',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('wide message',new Date(),'Complete retained body');
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(0).u64(fid(c.f.box,message.id)));
    const parse=c.f.mail.parse.bind(c.f.mail);let reads=0;c.f.mail.parse=async bytes=>{reads++;return parse(bytes);};
    const tags=Array.from({length:512},(_,i)=>[0x0037001f,0x1000001f,0x70010003][i%3]),fields=new Writer().u16(32768).u16(1).u16(tags.length);for(const tag of tags)fields.u32(tag);
    const result=await c.rop(7,1,fields);assert.equal(result.r.u8(),1);
    for(const tag of tags){if(tag===0x70010003){assert.equal(result.r.u8(),10);assert.equal(result.r.u32(),0x8004010f);}else{assert.equal(result.r.u8(),0);assert.equal(result.r.string(true),tag===0x0037001f?'wide message':'Complete retained body');}}result.r.end();assert.equal(reads,1);
    const maximum=new Writer().u16(32768).u16(1).u16(4096);for(let i=0;i<4096;i++)maximum.u32(0x70010003);
    const bounded=await c.rop(7,1,maximum);assert.equal(bounded.r.u8(),1);for(let i=0;i<4096;i++){assert.equal(bounded.r.u8(),10);assert.equal(bounded.r.u32(),0x8004010f);}bounded.r.end();assert.ok(bounded.response.raw.length<22000);
    const oversized=new Writer().u8(0x11).u8(0).u8(0).u8(1).u8(0).u8(7).u8(0).u8(1).u16(32768).u16(1).u16(4097);
    const rejected=await c.call('Execute',executeBody(oversized.finish(),c.handles));assert.equal(rejected.headers['x-responsecode'],'12');assert.equal(c.f.scope.get('messages',message.id).read,false);
});

function readRecipientRows(r,read=false) {
    const count=r.u8(),rows=[];
    for(let i=0;i<count;i++) {
        const id=read?r.u32():i,type=r.u8();assert.equal(r.u16(),1200);assert.equal(r.u16(),0);
        const row=new Reader(r.take(r.u16()));assert.equal(row.u16(),0x031b);const email=row.string(true),name=row.string(true);assert.equal(row.u16(),0);assert.equal(row.u8(),0);row.end();rows.push({id,type,email,name});
    }
    r.end();return rows;
}
function readMessageInfo(r) {
    const named=r.u8(),text=()=>{const type=r.u8();return type===1?'':(assert.equal(type,4),r.string(true));},prefix=text(),subject=text(),total=r.u16();assert.equal(r.u16(),0);return {named,prefix,subject,total,rows:readRecipientRows(r)};
}
async function deliverRecipientFixture(c,options) {
    const bytes=await require('../server/coremx/mime').compose({from:'Sender <sender@example.test>',to:c.f.box.email,subject:'Recipient proof',text:'Complete body',...options});
    await c.f.mail.deliver({recipient:c.f.box.email,deliveryId:require('node:crypto').randomUUID(),bytes});return c.f.scope.list('messages').at(-1);
}
const openMessageFields=(c,message,output=1)=>new Writer().u8(output).u16(1252).u64(fid(c.f.box,message.folder)).u8(0).u64(fid(c.f.box,message.id));

test('Outlook opens received To/Cc/Bcc recipients with Unicode names, groups and duplicates and reads the same rows after restart',async t=>{
    let c=await mailboxSession(t);const message=await deliverRecipientFixture(c,{to:'Team: "Zoë" <zoe@example.test>, "Alice" <alice@example.test>;',cc:[{name:'Copy',address:'zoe@example.test'}],bcc:[{name:'Private',address:'private@example.test'}]});
    const expected=[{id:0,type:1,email:'zoe@example.test',name:'Zoë'},{id:1,type:1,email:'alice@example.test',name:'Alice'},{id:2,type:2,email:'zoe@example.test',name:'Copy'},{id:3,type:3,email:'private@example.test',name:'Private'}];
    const open=readMessageInfo((await c.rop(3,0,openMessageFields(c,message))).r);assert.equal(open.total,4);assert.equal(open.subject,'Recipient proof');assert.deepEqual(open.rows,expected);
    const page=await c.rop(0x0f,1,new Writer().u32(1).u16(0));assert.deepEqual(readRecipientRows(page.r,true),expected.slice(1));assert.deepEqual(readMessageInfo((await c.rop(0x10,1,new Writer().u16(0))).r),open);
    assert.deepEqual(readRecipientRows((await c.rop(0x0f,1,new Writer().u32(4).u16(0))).r,true),[]);
    await c.rop(0x0f,1,new Writer().u32(0).u16(1),0x80070057);await c.rop(0x0d,1,new Writer().u32(0),0x80040102);
    await c.f.restart();c=await mailboxSession(t,c.f);assert.deepEqual(readMessageInfo((await c.rop(3,0,openMessageFields(c,message))).r).rows,expected);
});

test('Outlook recipient paging preserves every recipient and obeys small output buffers without publishing an unreturned handle',async t=>{
    const c=await mailboxSession(t),recipients=Array.from({length:233},(_,i)=>({name:'Person '+i,address:'person'+i+'@example.test'})),message=await deliverRecipientFixture(c,{to:recipients});
    const op=new Writer().u8(3).u8(0).u8(0).bytes(openMessageFields(c,message).finish()).finish(),original=[...c.handles];
    const partial=ropResponse((await c.call('Execute',executeBody(op,c.handles,100))).body);assert.equal(partial.operations.u8(),0xff);partial.operations.u16();assert.deepEqual(partial.handles,original);
    const open=readMessageInfo((await c.rop(3,0,openMessageFields(c,message))).r);assert.equal(open.total,233);assert.equal(open.rows.length,100);
    const rows=[...open.rows];while(rows.length<open.total){const response=await c.rop(0x0f,1,new Writer().u32(rows.length).u16(0));rows.push(...readRecipientRows(response.r,true));}
    assert.deepEqual(rows.map(row=>[row.id,row.email,row.name]),recipients.map((row,id)=>[id,row.address,row.name]));
    const read=new Writer().u8(0x0f).u8(0).u8(1).u32(0).u16(0).finish(),small=ropResponse((await c.call('Execute',executeBody(read,c.handles,350))).body).operations;assert.equal(small.u8(),0x0f);small.u8();assert.equal(small.u32(),0);const first=readRecipientRows(small,true);assert.ok(first.length>0&&first.length<100);assert.equal(first[0].email,recipients[0].address);
});

test('Outlook recipient display names survive staged modification, save, restart and remove-all save boundaries',async t=>{
    let c=await mailboxSession(t);await c.draft();
    const recipient=new Writer().u16(0x021b).string('bob@example.test',true).string('Bób Recipient',true).u16(0).u8(0).finish(),modify=new Writer().u16(0).u16(1).u32(7).u8(2).u16(recipient.length).bytes(recipient);
    await c.rop(0x0e,1,modify);const staged=readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true);assert.deepEqual(staged,[{id:7,type:2,email:'bob@example.test',name:'Bób Recipient'}]);assert.equal(c.f.scope.list('messages').length,0);
    const display=(await c.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x0e03001f))).r;assert.equal(display.u8(),1);assert.equal(display.u8(),0);assert.equal(display.string(true),'Bób Recipient');display.end();
    await c.save();const message=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(message.blob));assert.equal(parsed.cc.value[0].name,'Bób Recipient');
    await c.f.restart();c=await mailboxSession(t,c.f);await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));assert.equal(readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true)[0].name,'Bób Recipient');
    await c.rop(0x0d,1,new Writer().u32(0x12345678));assert.deepEqual(readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true),[]);assert.equal((await c.f.mail.parse(await c.f.store.getBlob(message.blob))).cc.value.length,1);
    await c.save();const updated=c.f.scope.get('messages',message.id);assert.equal((await c.f.mail.parse(await c.f.store.getBlob(updated.blob))).cc,undefined);
});

test('Outlook sender and represented-sender properties reflect distinct MIME identities with valid Unicode one-off entry IDs',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{from:{name:'Fröm Author',address:'author@example.test'},sender:{name:'Sending Agent',address:'agent@example.test'},to:{name:'Mailbox Owner',address:c.f.box.email},cc:{name:'A Copy',address:'copy@example.test'},bcc:{name:'Private Copy',address:'private@example.test'}});
    await c.rop(3,0,openMessageFields(c,message));
    const tags=[0x0c1a001f,0x0c1e001f,0x0c1f001f,0x0042001f,0x0064001f,0x0065001f,0x0e04001f,0x0e03001f,0x0e02001f,0x0c190102,0x00410102,0x0c1d0102],fields=new Writer().u16(32768).u16(1).u16(tags.length);for(const tag of tags)fields.u32(tag);
    const r=(await c.rop(7,1,fields)).r;assert.equal(r.u8(),1);const values=[];for(const tag of tags){assert.equal(r.u8(),0);values.push((tag&0xffff)===258?Buffer.from(r.take(r.u16())):r.string(true));}r.end();
    assert.deepEqual(values.slice(0,9),['Sending Agent','SMTP','agent@example.test','Fröm Author','SMTP','author@example.test','Mailbox Owner','A Copy','Private Copy']);
    for(const [index,name,email] of [[9,'Sending Agent','agent@example.test'],[10,'Fröm Author','author@example.test']]){const id=new Reader(values[index]);assert.equal(id.u32(),0);assert.equal(id.take(16).toString('hex'),'812b1fa4bea310199d6e00dd010f5402');assert.equal(id.u16(),0);assert.equal(id.u16(),0x8001);assert.equal(id.string(true),name);assert.equal(id.string(true),'SMTP');assert.equal(id.string(true),email);id.end();}
    assert.equal(values[11].toString(),'SMTP:AGENT@EXAMPLE.TEST\0');
});

test('Outlook sensitivity writes map to MIME, preserve on unrelated edits and survive restart with explicit invalid-value rejection',async t=>{
    let c=await mailboxSession(t);await c.draft();
    for(const [value,label] of [[1,'Personal'],[2,'Private'],[3,'Company-Confidential'],[0,undefined]]) {
        const changed=await c.rop(0x0a,1,setProperties([[0x00360003,value]]));assert.equal(changed.r.u16(),0);await c.save();
        const item=c.f.scope.list('messages')[0],mime=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(mime.headers.get('sensitivity'),label);
    }
    assert.equal((await c.rop(0x0a,1,setProperties([[0x00360003,4]]))).r.u16(),1);
    await c.rop(0x0a,1,setProperties([[0x00360003,2]]));await c.save();const message=c.f.scope.list('messages')[0];await c.f.restart();c=await mailboxSession(t,c.f);
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    const r=(await c.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x00360003))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);assert.equal(r.u32(),2);r.end();
    await c.rop(0x0a,1,setProperties([[0x0037001f,'Unrelated subject edit']]));await c.save();assert.equal((await c.f.mail.parse(await c.f.store.getBlob(c.f.scope.get('messages',message.id).blob))).headers.get('sensitivity'),'Private');
});

test('Unsupported recipient diagnostics report only numeric flags/types and fixed parser phases',()=>{
    const compose=require('../server/coremx/mapi-compose'),row=new Writer().u16(0x008b).string('synthetic@example.test').u16(0).u8(0).finish(),input=new Reader(new Writer().u16(1).u32(0).u8(1).u16(row.length).bytes(row).finish());
    assert.throws(()=>compose.recipients(input,[]),error=>error.mapiRecipientPhase==='flags'&&error.mapiRecipientFlags===0x008b&&error.mapiRecipientType===1&&!JSON.stringify(error).includes('synthetic'));
});

test('Outlook NoType recipient rows accept ASCII SMTP and EX labels while other fields retain Unicode',async t=>{
    const c=await mailboxSession(t);await c.draft();
    for(const kind of ['SMTP','EX']) {
        const recipient=new Writer().u16(0x8238).string(kind).string(kind==='SMTP'?'bob@example.test':dn(c.f.box),true).string('Recipient Name',true).string('Recipient Name',true).u16(0).u8(0).finish();
        const fields=new Writer().u16(0).u16(1).u32(0).u8(1).u16(recipient.length).bytes(recipient);await c.rop(0x0e,1,fields);
        const read=readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true);assert.equal(read[0].email,kind==='SMTP'?'bob@example.test':c.f.box.email);assert.equal(read[0].name,'Recipient Name');
    }
    const bad=new Writer().u16(0x8208).string('FAX').string('not-an-email',true).u16(0).u8(0).finish(),input=new Reader(new Writer().u16(1).u32(0).u8(1).u16(bad.length).bytes(bad).finish());
    assert.throws(()=>require('../server/coremx/mapi-compose').recipients(input,[]),error=>error.mapiRecipientPhase==='address-kind');
});
test('Outlook unspecified property reads include actual types, stable binary values and correctly typed missing errors',async t=>{
    const c=await mailboxSession(t);await c.draft();
    await c.rop(0x0a,1,setProperties([[0x0037001f,'Typed subject café'],[0x7002101f,['café','Zoë']]]));await c.save();
    const typed=await c.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x300b0102));assert.equal(typed.r.u8(),1);assert.equal(typed.r.u8(),0);const searchKey=Buffer.from(typed.r.take(typed.r.u16()));typed.r.end();
    const tags=[0x300b0000,0x00370000,0x0e070000,0x0e1b0000,0x70010000,0x300b0000],fields=new Writer().u16(32768).u16(1).u16(tags.length);for(const tag of tags)fields.u32(tag);
    const result=await c.rop(7,1,fields),r=result.r;assert.equal(r.u8(),1);
    const binary=()=>{assert.equal(r.u16(),258);assert.equal(r.u8(),0);return Buffer.from(r.take(r.u16()));};
    assert.deepEqual(binary(),searchKey);assert.equal(r.u16(),31);assert.equal(r.u8(),0);assert.equal(r.string(true),'Typed subject café');assert.equal(r.u16(),3);assert.equal(r.u8(),0);assert.equal(r.u32()&8,8);assert.equal(r.u16(),11);assert.equal(r.u8(),0);assert.equal(r.u8(),0);
    assert.equal(r.u16(),10);assert.equal(r.u8(),10);assert.equal(r.u32(),0x8004010f);assert.deepEqual(binary(),searchKey);r.end();
    const ansi=(await c.rop(7,1,new Writer().u16(32768).u16(0).u16(1).u32(0x70020000))).r;assert.equal(ansi.u8(),1);assert.equal(ansi.u16(),0x101e);assert.equal(ansi.u8(),0);assert.equal(ansi.u32(),2);assert.equal(ansi.string(),'café');assert.equal(ansi.string(),'Zoë');ansi.end();
    const wrong=(await c.rop(7,1,new Writer().u16(32768).u16(1).u16(1).u32(0x70020003))).r;assert.equal(wrong.u8(),1);assert.equal(wrong.u8(),10);assert.equal(wrong.u32(),0x8004010f);wrong.end();
});
test('Outlook unspecified values honor ANSI preference and encode typed stream fallback without rereading MIME per property',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Typed café',new Date(),'Long retained text '.repeat(100));await c.rop(3,0,openMessageFields(c,message,1));
    const parse=c.f.mail.parse.bind(c.f.mail);let reads=0;c.f.mail.parse=async bytes=>{reads++;return parse(bytes);};
    const fields=new Writer().u16(32).u16(0).u16(4).u32(0x00370000).u32(0x10000000).u32(0x30080000).u32(0x00370000),result=await c.rop(7,1,fields),r=result.r;
    assert.equal(r.u8(),1);assert.equal(r.u16(),30);assert.equal(r.u8(),0);assert.equal(r.string(),'Typed café');assert.equal(r.u16(),10);assert.equal(r.u8(),10);assert.equal(r.u32(),0x8007000e);assert.equal(r.u16(),64);assert.equal(r.u8(),0);assert.ok(r.u64()>0n);assert.equal(r.u16(),30);assert.equal(r.u8(),0);assert.equal(r.string(),'Typed café');r.end();assert.equal(reads,1);
});
test('Outlook GAL recipients accept the X500 prefix indicator outside bulk transfers and retain the full visible DN',async t=>{
    const c=await mailboxSession(t);await c.draft();
    for(const prefix of [255,1,0]) {
        const row=new Writer().u16(0x0631).u8(prefix).u8(0).string(dn(c.f.box)).string('Zoë — café',true).string('Zoë',true).string('Zoë — café',true).u16(0).u8(0).finish();
        await c.rop(0x0e,1,new Writer().u16(0).u16(1).u32(0).u8(1).u16(row.length).bytes(row));
        const recipients=readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true);assert.equal(recipients.length,1);assert.equal(recipients[0].email,c.f.box.email);assert.equal(recipients[0].name,'Zoë — café');
    }
    const fragment=new Writer().u16(0x0631).u8(12).u8(0).string('Recipients/cn=missing').string('Missing',true).string('Missing',true).string('Missing',true).u16(0).u8(0).finish();
    await c.rop(0x0e,1,new Writer().u16(0).u16(1).u32(0).u8(1).u16(fragment.length).bytes(fragment),0x80040102);
    assert.equal(readRecipientRows((await c.rop(0x0f,1,new Writer().u32(0).u16(0))).r,true)[0].email,c.f.box.email);
});


test('Sender one-off entry IDs decode with Microsoft MAPIDefS.h Unicode and no-rich-info flag constants',()=>{
    // Microsoft/MAPIStubLibrary include/MAPIDefS.h defines these Intel-order
    // word values. Decode by those bits, independently of the encoder.
    const bytes=require('../server/coremx/mapi-message-addresses').oneOff({name:'Zoë Sender',email:'zoe@example.test'});
    assert.equal(bytes.subarray(22,24).toString('hex'),'0180');
    const r=new Reader(bytes);r.take(20);assert.equal(r.u16(),0);const flags=r.u16(),unicode=!!(flags&0x8000);assert.equal(!!(flags&0x0001),true);assert.equal(flags&~0x8001,0);
    assert.equal(r.string(unicode),'Zoë Sender');assert.equal(r.string(unicode),'SMTP');assert.equal(r.string(unicode),'zoe@example.test');r.end();
});

function ftFields(id,tags=[],level=0,options=8,flags=0,output=2) {
    const w=new Writer().u8(output).u8(level);if(id===0x4d)w.u32(flags);else w.u8(flags);w.u8(options).u16(tags.length);for(const tag of tags)w.u32(tag);return w;
}
function ftChunk(r) {
    const status=r.u16();r.u16();r.u16();assert.equal(r.u8(),0);const bytes=Buffer.from(r.take(r.u16()));r.end();return {status,bytes};
}
async function ftAll(c,handle=2,requested=32768) {
    const chunks=[];for(let i=0;i<10000;i++){const chunk=ftChunk((await c.rop(0x4e,handle,new Writer().u16(requested))).r);chunks.push(chunk.bytes);if(chunk.status===3)return Buffer.concat(chunks);assert.equal(chunk.status,1);assert.ok(chunk.bytes.length);}throw new Error('Unbounded transfer');
}
function ftEvents(bytes) {
    // Independent consumer: DWORD binary/string/multivalue sizes, WORD bools,
    // uncounted named-property names and standalone 32-bit marker tags.
    const r=new Reader(bytes),events=[],markers=new Set([0x40030003,0x40040003,0x40000003,0x400e0003,0x40120003,0x40130003,0x40140003,0x40150003,0x402f0003,0x403a0003,0x403b0003,0x4074000b,0x4075000b]);
    const scalar=type=>{
        if(type===2)return r.u16();if(type===3)return r.u32();if(type===11)return !!r.u16();if([20,64].includes(type))return r.u64();if(type===72)return Buffer.from(r.take(16));
        if([30,31,251,258,0x84b0].includes(type)){const raw=Buffer.from(r.take(r.u32()));if([30,31,0x84b0].includes(type))return new Reader(raw).string(type!==30);return raw;}
        throw new Error('Unexpected transfer property type '+type.toString(16));
    };
    while(r.offset<r.bytes.length){const tag=r.u32();if(markers.has(tag)){events.push({marker:tag});continue;}const type=tag&0xffff,id=tag>>>16;let name;if(id>=0x8000){const guid=r.take(16).toString('hex'),kind=r.u8();name={guid,kind,value:kind?r.string(true):r.u32()};}const value=tag===0x40170003?Buffer.from(r.take(r.u32())):type&0x1000?Array.from({length:r.u32()},()=>scalar(type&~0x1000)):scalar(type);events.push({tag,value,...name?{name}:{}});}r.end();return events;
}

test('Outlook FastTransfer CopyProperties matches independent protocol bytes, field widths and string representation flags',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Hello',new Date(),'World');await c.rop(3,0,openMessageFields(c,message));
    for(const [options,type,encoding] of [[0,30,'latin1'],[1,31,'utf16le'],[8,31,'utf16le'],[3,0x84b0,'utf16le']]) {
        await c.rop(0x69,1,ftFields(0x69,[0x00370000,0x1000001f,0x0e1b000b],1,options));await c.rop(0x86,2,new Writer().u16(15).u16(0).u16(0));
        const bytes=await ftAll(c),expected=new Writer().u32(0x00370000+type).u32(Buffer.byteLength('Hello\0',encoding)).bytes(Buffer.from('Hello\0',encoding)).u32(0x10000000+type).u32(Buffer.byteLength('World\0',encoding)).bytes(Buffer.from('World\0',encoding)).u32(0x0e1b000b).u16(0).finish();assert.deepEqual(bytes,expected);
        const done=ftChunk((await c.rop(0x4e,2,new Writer().u16(100))).r);assert.equal(done.status,3);assert.equal(done.bytes.length,0);
    }
});

test('Outlook FastTransfer CopyTo exports real recipients and by-value attachments and honors root subobject filters',async t=>{
    const c=await mailboxSession(t),content=Buffer.from('Exact attachment bytes\0\xff','latin1'),message=await deliverRecipientFixture(c,{to:{name:'Zoë',address:c.f.box.email},cc:'copy@example.test',bcc:'private@example.test',attachments:[{filename:'proof.bin',content,contentType:'application/octet-stream'}]});await c.rop(3,0,openMessageFields(c,message));
    await c.rop(0x4d,1,ftFields(0x4d));const events=ftEvents(await ftAll(c));assert.equal(events.find(e=>e.tag===0x0037001f).value,'Recipient proof');assert.equal(events.find(e=>e.tag===0x1000001f).value,'Complete body');assert.equal(events.some(e=>e.tag===0x10130102),false);
    const rows=[];let row;for(const e of events){if(e.marker===0x40030003){row={};rows.push(row);}else if(e.marker===0x40040003)row=null;else if(row&&e.tag)row[e.tag]=e.value;}
    assert.equal(rows.length,3);assert.deepEqual(rows.map(row=>[row[0x30000003],row[0x0c150003],row[0x3003001f]]),[[0,1,c.f.box.email],[1,2,'copy@example.test'],[2,3,'private@example.test']]);assert.equal(rows[0][0x3001001f],'Zoë');assert.equal(rows[0][0x0fff0102].readUInt16LE(22),0x8001);assert.equal(rows[0][0x3a40000b],false);
    assert.deepEqual(events.find(e=>e.tag===0x37010102).value,content);assert.equal(events.find(e=>e.tag===0x3707001f).value,'proof.bin');assert.equal(events.filter(e=>e.marker===0x40000003).length,1);
    await c.rop(0x4d,1,ftFields(0x4d,[0x0e12000d]));const filtered=ftEvents(await ftAll(c));assert.equal(filtered.some(e=>e.marker===0x40030003),false);assert.equal(filtered.some(e=>e.tag===0x40160003&&e.value===0x0e12000d),false);assert.equal(filtered.some(e=>e.marker===0x40000003),true);
    await c.rop(0x69,1,ftFields(0x69,[0x0e12000d]));const only=ftEvents(await ftAll(c));assert.equal(only.some(e=>e.tag===0x0037001f),false);assert.equal(only.filter(e=>e.marker===0x40030003).length,3);assert.equal(only.some(e=>e.marker===0x40000003),false);
    await c.rop(0x4d,1,ftFields(0x4d,[],1));assert.equal(ftEvents(await ftAll(c)).some(e=>e.marker),false);
});

test('Outlook FastTransfer snapshots are immutable across backend updates and small replies preserve atom boundaries, cursor state and exact replay',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Stable snapshot',new Date(),'Original body');await c.rop(3,0,openMessageFields(c,message));await c.rop(0x69,1,ftFields(0x69,[0x0037001f],1));
    await c.f.scope.transaction('snapshot-change',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),subject:'Changed later'}}]);
    const rejected=ftChunk((await c.rop(0x4e,2,new Writer().u16(0),0x80070057)).r);assert.equal(rejected.status,0);assert.equal(rejected.bytes.length,0);
    const empty=ftChunk((await c.rop(0x4e,2,new Writer().u16(3))).r);assert.equal(empty.status,2);assert.equal(empty.bytes.length,0);
    const first=await c.rop(0x4e,2,new Writer().u16(7)),firstChunk=ftChunk(first.r);assert.equal(firstChunk.bytes.toString('hex'),'1f003700');
    const replay=await c.handler({...first.response.request,body:Readable.from([first.wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),first.response.raw);
    const read=new Writer().u8(0x4e).u8(0).u8(2).u16(7).finish(),partial=ropResponse((await c.call('Execute',executeBody(read,c.handles,10+c.handles.length*4+14))).body).operations;assert.equal(partial.u8(),0xff);
    const bytes=Buffer.concat([firstChunk.bytes,await ftAll(c,2,7)]);assert.equal(ftEvents(bytes)[0].value,'Stable snapshot');
    await c.rop(0x69,1,ftFields(0x69,[0x0037001f],1));assert.equal(ftEvents(await ftAll(c))[0].value,'Stable snapshot');
    await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',message.id)));await c.rop(0x69,1,ftFields(0x69,[0x0037001f],1));assert.equal(ftEvents(await ftAll(c))[0].value,'Changed later');
});

test('native large-message FastTransfer snapshots stream exact encrypted binary data and remain immutable after source replacement',async t=>{
    const c=await mailboxSession(t),content=Buffer.from(Array.from({length:3*1024*1024},(_,i)=>i%256)),message=await deliverRecipientFixture(c,{attachments:[{filename:'native-large.bin',content}]});
    await c.rop(3,0,openMessageFields(c,message));await c.rop(0x4d,1,ftFields(0x4d,[],0,8,0x2000));
    assert.equal(c.f.scope.list('uploads').length,1);assert.ok(c.f.scope.list('uploads')[0].size>content.length);
    const replacement=await require('../server/coremx/mime').compose({from:'sender@example.test',to:c.f.box.email,subject:message.subject,text:'Changed afterward',attachments:[{filename:'native-large.bin',content:Buffer.alloc(content.length,0x33)}]});
    const blob=await c.f.store.putBlob(replacement);await c.f.scope.transaction('replace-ft-source',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),blob,size:replacement.length}}]);
    const events=ftEvents(await ftAll(c)),file=events.find(event=>event.tag===0x37010102);assert.deepEqual(file.value,content);
    assert.equal(c.f.scope.list('uploads').length,0,'Completed snapshot releases its encrypted lease');
    assert.equal((await c.f.mail.parse(await c.f.store.getBlob(blob))).attachments[0].content[0],0x33);
});

test('Outlook FastTransfer associated named properties preserve GUID/name metadata, Unicode multivalues and WORD booleans',async t=>{
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    const registered=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'12345678123456781234567812345678',name:'Transfer values'}]));registered.r.u16();const id=registered.r.u16();await associatedMessage(c,inbox);await c.rop(0x0a,2,setProperties([[id*65536+0x101f,['Zoë','全体']],[0x7c06000b,true]]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
    await c.rop(0x69,2,ftFields(0x69,[id*65536,0x7c06000b],1,8,0,3));const bytes=await ftAll(c,3,32768),events=ftEvents(bytes);assert.deepEqual(events[0].value,['Zoë','全体']);assert.deepEqual(events[0].name,{guid:'12345678123456781234567812345678',kind:1,value:'Transfer values'});assert.equal(events[1].value,true);assert.equal(bytes.subarray(-2).toString('hex'),'0100');
    await c.rop(0x69,2,ftFields(0x69,[id*65536+0x101f],1,3,0,3));assert.equal(ftEvents(await ftAll(c,3))[0].tag&0xffff,0x94b0);
});

test('Outlook FastTransfer rejects invalid flags, races and excessive snapshots before publishing a transfer handle',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Race proof',new Date(),'Body');await c.rop(3,0,openMessageFields(c,message));const handles=[...c.handles];
    await c.rop(0x4d,1,ftFields(0x4d,[],0,0x80),0x80070057);await c.rop(0x4d,1,ftFields(0x4d,[],0,8,0x80000000),0x80070057);assert.deepEqual(c.handles,handles);
    const parse=c.f.mail.parse.bind(c.f.mail);let change=true;c.f.mail.parse=async bytes=>{const result=await parse(bytes);if(change){change=false;await c.f.scope.transaction('source-race',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),subject:'Raced'}}]);}return result;};
    await c.rop(0x4d,1,ftFields(0x4d),0x80040109);assert.deepEqual(c.handles,handles);c.f.mail.parse=parse;
    const large=await c.f.deliver('Too large',new Date(),'x'.repeat(17*1024*1024));await c.rop(3,0,openMessageFields(c,large));await c.rop(0x4d,1,ftFields(0x4d),0x8007000e);assert.equal(c.handles[2],0xffffffff);assert.equal(c.f.scope.get('messages',large.id).size,large.size);
    await c.rop(0x69,1,ftFields(0x69,[0x674a0014,0x0037001f],1));const events=ftEvents(await ftAll(c));assert.equal(events.some(e=>e.tag===0x674a0014),false);assert.equal(events[0].value,'Too large');
});

test('legacy checkpoint change-key backfill is bounded, durable and preserves acknowledged MIME and modification time',async t=>{
    const c=await client(t),original=await c.f.deliver('Legacy checkpoint version'),crypto=require('node:crypto');
    const ids=[original.id,...Array.from({length:500},()=>crypto.randomUUID())];
    await c.f.scope.transaction('legacy-version-fixture',scope=>[...ids.slice(1).map(id=>({collection:'messages',id,value:{...original,id}})),{collection:'mailboxes',id:c.f.box.id,value:{...scope.get('mailboxes',c.f.box.id),usedBytes:original.size*ids.length}}]);
    const records=c.f.store.records.get('mailbox_'+c.f.box.id);for(const id of ids){const record=records.get('messages_'+id);delete record.mapiChangeId;delete record.mapiReadChangeId;delete record.mapiModifiedAt;}
    const before=c.f.scope.get('messages',original.id);await c.f.store.checkpoint();await c.f.restart();assert.equal(c.f.scope.get('messages',original.id).mapiChangeId,undefined);
    const next=await client(t,c.f);assert.equal((await next.connect()).status,503);assert.equal(c.f.scope.list('messages',m=>!m.mapiChangeId).length,1);assert.equal((await next.connect()).status,200);
    const objects=c.f.scope.list('messages');assert.equal(objects.length,501);assert.equal(new Set(objects.map(m=>m.mapiChangeId)).size,501);assert.ok(objects.every(m=>m.blob===original.blob));const after=c.f.scope.get('messages',original.id);assert.equal(after.date,before.date);assert.equal(after.read,before.read);assert.equal(after.mapiModifiedAt,before.recordedAt);
    const key=await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:original.id},0x65e20102);await c.f.store.checkpoint();await c.f.restart();assert.deepEqual(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:original.id},0x65e20102),key);
});
test('exhausted change counters reject before journal publication without poisoning acknowledged storage',async t=>{
    const c=await client(t),sequence=c.f.store.sequence,before=c.f.scope.list('messages').length;try {
        c.f.store.sequence=Math.floor(0xffffffffffff/1000)+1;
        await assert.rejects(c.f.scope.transaction('exhausted-change-version',()=>[{collection:'messages',id:'exhausted',value:{folder:'unused',blob:'unused'}}]),/change counter exhausted/);
        assert.equal(c.f.store.failed,false);assert.equal(c.f.scope.list('messages').length,before);
    }finally{c.f.store.sequence=sequence;}
    await c.f.deliver('Still usable after rejected counter');assert.equal(c.f.scope.list('messages').length,before+1);
});

test('Outlook change keys are unique per committed object, stable across reads and checkpoint, and protected from clients',async t=>{
    const c=await mailboxSession(t),a=await deliverRecipientFixture(c,{}),b=await c.f.deliver('Second tracked message'),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth),get=(item,tag)=>require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:item.id},tag);
    const first=await get(a,0x65e20102);assert.ok(Buffer.isBuffer(first)&&first.length===22);const pcl=await get(a,0x65e30102);assert.equal(pcl[0],22);assert.deepEqual(pcl.subarray(1),first);
    await web.mutate({ids:[a.id,b.id],action:'label',value:['Tracked café']});const changedA=await get(a,0x65e20102),changedB=await get(b,0x65e20102);assert.notDeepEqual(changedA,first);assert.notDeepEqual(changedA,changedB);assert.ok(Buffer.compare(changedA.subarray(16),first.subarray(16))>0);
    await web.mutate({ids:[a.id],action:'read',value:true});assert.deepEqual(await get(a,0x65e20102),changedA,'Read-state-only changes keep the content change key');await c.f.store.checkpoint();await c.f.restart();assert.deepEqual(await get(a,0x65e20102),changedA);assert.equal(c.f.scope.get('messages',a.id).blob,a.blob);
    const next=await mailboxSession(t,c.f);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,a.folder)).u8(1).u64(fid(c.f.box,a.id)));
    assert.equal((await next.rop(10,1,setProperties([[0x65e20102,Buffer.alloc(22)],[0x65e30102,Buffer.alloc(23)]]))).r.u16(),2);
    const wire=await next.rop(7,1,new Writer().u16(32768).u16(1).u16(2).u32(0x65e20102).u32(0x67a40014));assert.equal(wire.r.u8(),1);assert.equal(wire.r.u8(),0);assert.deepEqual(wire.r.take(wire.r.u16()),changedA);assert.equal(wire.r.u8(),0);const cn=new Writer().u64(wire.r.u64()).finish();assert.equal(cn.readUInt16LE(),3);assert.deepEqual(cn.subarray(2),changedA.subarray(16));wire.r.end();
    const global=(await next.rop(0x43,0,new Writer().u64(cn.readBigUInt64LE()))).r.take(24);assert.deepEqual(global.subarray(0,22),changedA);assert.equal(global.readUInt16LE(22),0);assert.equal((await next.rop(0x44,0,new Writer().bytes(global))).r.u64(),cn.readBigUInt64LE());
});

test('webmail clear hides the native follow-up banner, dates and reminder while retaining the received MIME',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth);
    const definitions=[[0x8530,31,'Follow up'],[0x85c0,3,3],[0x8516,64,133000000000000000n],[0x8517,64,133000100000000000n],[0x8503,11,true],[0x85a1,31,'55555']].map(([lid,type,value])=>({lid,type,value,nameKind:0,guid:'0820060000000000c000000000000046'}));
    const registered=await c.rop(0x56,0,nameRequest(definitions));assert.equal(registered.r.u16(),definitions.length);for(const d of definitions)d.id=registered.r.u16();
    const props=new Writer().u16(definitions.length+1).u32(0x10900003).u32(2);for(const d of definitions){props.u32(d.id*65536+d.type);if(d.type===31)props.string(d.value,true);else if(d.type===64)props.u64(d.value);else if(d.type===11)props.u8(1);else props.u32(d.value);}const bytes=props.finish();
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));assert.equal((await c.rop(10,1,new Writer().u16(bytes.length).bytes(bytes))).r.u16(),0);await c.save();await web.mutate({ids:[message.id],action:'star',value:false});
    const expected=['',0,undefined,undefined,false,''];for(const [index,d]of definitions.entries())assert.equal(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:message.id},d.id*65536+d.type),expected[index]);assert.equal(c.f.scope.get('messages',message.id).blob,message.blob);
    const labels=require('../server/coremx/mapi-message-labels'),saved=c.f.scope.get('messages',message.id);for(const special of [{meeting:true},{calendar:{}},{applicationData:[]},{messageClass:'IPM.Task'}])assert.equal(labels.read(c.f.scope,{...saved,...special},definitions[0].id*65536+31),undefined,'Ordinary flag projection does not rewrite meeting/PIM fields');
});

test('native selected-message notifications use modern whole-object invalidation for shared metadata edits',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth);
    const ids=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}]));ids.r.u16();const category=ids.r.u16();
    await c.rop(0x29,0,new Writer().u8(1).u16(16).u8(0).u64(fid(c.f.box,message.folder)).u64(fid(c.f.box,message.id)));
    await web.mutate({ids:[message.id],action:'label',value:['Native refresh café']});await web.mutate({ids:[message.id],action:'star',value:true});
    const r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;let count=0;
    while(r.offset<r.bytes.length){assert.equal(r.u8(),0x2a);assert.equal(r.u32(),c.handles[1]);assert.equal(r.u8(),0);assert.equal(r.u16(),0x8010);assert.equal(r.u64(),fid(c.f.box,message.folder));assert.equal(r.u64(),fid(c.f.box,message.id));assert.equal(r.u16(),0,'MS-OXCNOTIF 2.2.1.4.1.2 recommends no property list for ObjectModified');count++;}
    assert.equal(count,2);const get=require('../server/coremx/mapi-rops').property,object={type:'message',id:message.id};
    assert.equal(await get(c.f.mail,c.f.box,object,0x10900003),2);assert.deepEqual(await get(c.f.mail,c.f.box,object,category*65536+0x101f),['Native refresh café']);
});

test('previously saved native flags remain visible to webmail and ActiveSync before a new edit',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth),w=require('../server/coremx/wbxml');
    const when=133000000000000000n;
    await c.f.scope.transaction('legacy-native-flag',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),starred:false,mapiProperties:{[0x1090]:{type:3,value:2},[0x1091]:{type:64,encoding:'integer64',value:when.toString()}}}}]);
    let item=c.f.scope.get('messages',message.id),revision=item.revision;assert.equal((await web.read({id:item.id,peek:true})).starred,true);assert.equal(w.value(w.child(await c.f.eas.applicationData(item,{},128*1024),'Email:Flag'),'Email:Status'),'2');assert.equal(c.f.scope.get('messages',item.id).revision,revision);
    await c.f.scope.transaction('legacy-native-complete',s=>{const m=s.get('messages',item.id);return [{collection:'messages',id:item.id,value:{...m,mapiProperties:{...m.mapiProperties,[0x1090]:{type:3,value:1}}}}];});
    item=c.f.scope.get('messages',item.id);const flag=w.child(await c.f.eas.applicationData(item,{},128*1024),'Email:Flag');assert.equal(w.value(flag,'Email:Status'),'1');assert.equal(w.value(flag,'Email:CompleteTime'),new Date(Number(when/10000n-11644473600000n)).toISOString());assert.equal((await web.read({id:item.id,peek:true})).starred,false);
    await web.mutate({ids:[item.id],action:'star',value:false});assert.equal(require('../server/coremx/message-flags').status(c.f.scope.get('messages',item.id)),0);assert.equal(c.f.scope.get('messages',item.id).blob,message.blob);
});

test('webmail reactivation and clear override stale native completion properties without changing unrelated task metadata',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth);
    const defs=[0x8101,0x8102,0x811c,0x810f].map(lid=>({nameKind:0,guid:'0320060000000000c000000000000046',lid})),registered=await c.rop(0x56,0,nameRequest(defs));assert.equal(registered.r.u16(),4);const ids=defs.map(()=>registered.r.u16());
    const double=Buffer.alloc(8);double.writeDoubleLE(1);const date=133000000000000000n,props=new Writer().u16(7).u32(0x10900003).u32(1).u32(0x0e2b0003).u32(1).u32(ids[0]*65536+3).u32(2).u32(ids[1]*65536+5).bytes(double).u32(ids[2]*65536+11).u8(1).u32(ids[3]*65536+64).u64(date).u32(0x10910040).u64(date).finish();
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));assert.equal((await c.rop(10,1,new Writer().u16(props.length).bytes(props))).r.u16(),0);await c.save();
    await web.mutate({ids:[message.id],action:'star',value:true});const get=tag=>require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:message.id},tag);
    assert.equal(await get(0x10900003),2);assert.equal(await get(ids[0]*65536+3),0);assert.equal(await get(ids[1]*65536+5),0);assert.equal(await get(ids[2]*65536+11),false);assert.equal(await get(ids[3]*65536+64),undefined);assert.equal(await get(0x10910040),undefined);
    await web.mutate({ids:[message.id],action:'star',value:false});assert.equal(await get(0x10900003),undefined);assert.equal(await get(0x0e2b0003),0);assert.equal(await get(ids[2]*65536+11),false);assert.equal(c.f.scope.get('messages',message.id).blob,message.blob);
});

test('native flags and named categories share durable state with webmail and ActiveSync without rewriting received MIME',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),{Webmail}=require('../server/coremx/webmail'),web=new Webmail(c.f.mail,c.f.auth),w=require('../server/coremx/wbxml');
    const registered=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}]));registered.r.u16();const id=registered.r.u16(),tag=id*65536+0x101f;
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    assert.equal((await c.rop(10,1,setProperties([[0x10900003,3],[tag,Array(21).fill('Too many')]]))).r.u16(),2);assert.equal((await c.rop(10,1,setProperties([[0x10900003,2],[tag,['Work','Résumé']]]))).r.u16(),0);assert.equal((await web.read({id:message.id,peek:true})).starred,false);await c.save();
    let read=await web.read({id:message.id,peek:true});assert.equal(read.starred,true);assert.deepEqual(read.labels,['Work','Résumé']);let item=c.f.scope.get('messages',message.id);assert.equal(item.blob,message.blob);assert.equal(w.value(item.flag,'Email:Status'),'2');assert.deepEqual(w.children(item.categories,'Email:Category').map(n=>w.value(n)),['Work','Résumé']);
    await web.mutate({ids:[message.id],action:'star',value:false});await web.mutate({ids:[message.id],action:'label',value:['Other','Zoë']});
    const getter=require('../server/coremx/mapi-rops').property,object={type:'message',id:message.id};assert.equal(await getter(c.f.mail,c.f.box,object,0x10900003),undefined);assert.deepEqual(await getter(c.f.mail,c.f.box,object,tag),['Other','Zoë']);
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    assert.equal((await c.rop(10,1,setProperties([[0x10900003,1]]))).r.u16(),0);await c.save();item=c.f.scope.get('messages',message.id);assert.equal(w.value(item.flag,'Email:Status'),'1');assert.equal((await web.read({id:message.id,peek:true})).starred,false);
    const removed=await c.rop(0x0b,1,new Writer().u16(2).u32(0x10900003).u32(tag));assert.equal(removed.r.u16(),0);await c.save();
    await c.f.restart();item=c.f.scope.get('messages',message.id);assert.equal(item.blob,message.blob);assert.equal(await getter(c.f.mail,c.f.box,object,0x10900003),undefined);assert.deepEqual(await getter(c.f.mail,c.f.box,object,tag),[]);
    const folder=c.f.scope.list('folders',f=>f.id===item.folder)[0],first=await c.f.sync(folder),synced=await c.f.sync(folder,w.value(first,'AirSync:SyncKey')),key=w.value(synced,'AirSync:SyncKey');
    await c.f.sync(folder,key,[w.node('AirSync:Commands',w.node('AirSync:Change',w.node('AirSync:ServerId',item.id),w.node('AirSync:ApplicationData',w.node('Email:Flag',w.node('Email:Status','2')),w.node('Email:Categories',w.node('Email:Category','EAS Zoë')))))]);
    const webAfter=new Webmail(c.f.mail,c.f.auth);assert.equal((await webAfter.read({id:item.id,peek:true})).starred,true);assert.deepEqual((await webAfter.read({id:item.id,peek:true})).labels,['EAS Zoë']);assert.equal(await getter(c.f.mail,c.f.box,object,0x10900003),2);assert.deepEqual(await getter(c.f.mail,c.f.box,object,tag),['EAS Zoë']);
    const copied=await mailboxSession(t,c.f);await copied.rop(3,0,openMessageFields(copied,c.f.scope.get('messages',item.id)));await copied.rop(0x4d,1,ftFields(0x4d));const wire=await ftAll(copied);await copied.draft();await copied.rop(0x53,1,new Writer().u8(2).u8(2).u8(0));await uploadPut(copied,wire);await copied.save();const copy=c.f.scope.list('messages',m=>m.id!==item.id)[0];assert.equal((await webAfter.read({id:copy.id,peek:true})).starred,true);assert.deepEqual((await webAfter.read({id:copy.id,peek:true})).labels,['EAS Zoë']);

});

test('native Outlook follow-up Floating64 metadata survives wire reads, restart and split FastTransfer without altering received MIME',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{}),definition={nameKind:0,guid:'0320060000000000c000000000000046',lid:0x8102};
    const registered=await c.rop(0x56,0,nameRequest([definition]));registered.r.u16();const id=registered.r.u16(),tag=id*65536+5;
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    const number=Buffer.alloc(8);number.writeDoubleLE(0.375);const entries=new Writer().u16(1).u32(tag).bytes(number).finish();
    assert.equal((await c.rop(10,1,new Writer().u16(entries.length).bytes(entries))).r.u16(),0);assert.equal(c.f.scope.get('messages',message.id).mapiProperties,undefined);await c.save();
    const get=await c.rop(7,1,new Writer().u16(32768).u16(1).u16(2).u32(tag).u32(id*65536));assert.equal(get.r.u8(),1);assert.equal(get.r.u8(),0);assert.equal(get.r.take(8).readDoubleLE(),0.375);assert.equal(get.r.u16(),5);assert.equal(get.r.u8(),0);assert.equal(get.r.take(8).readDoubleLE(),0.375);get.r.end();
    await c.f.store.checkpoint();await c.f.restart();assert.equal(c.f.scope.get('messages',message.id).blob,message.blob);
    assert.equal(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:message.id},tag),0.375);
    const next=await mailboxSession(t,c.f);await next.draft();await next.rop(0x53,1,new Writer().u8(2).u8(2).u8(0));
    const transfer=new Writer().u32(0x81230005).bytes(Buffer.from(definition.guid,'hex')).u8(0).u32(definition.lid).bytes(number).finish();
    for(let offset=0;offset<transfer.length;offset+=3)await uploadPut(next,transfer.subarray(offset,offset+3));await next.save();
    const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0];assert.equal(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:copy.id},tag),0.375);
    await next.rop(0x4d,1,ftFields(0x4d));const downloaded=await ftAll(next),expected=new Writer().u32(tag).bytes(Buffer.from(definition.guid,'hex')).u8(0).u32(definition.lid).bytes(number).finish();assert.ok(downloaded.includes(expected),'FastTransfer source preserves named DOUBLE wire bytes');
    const encode=require('../server/coremx/mapi-object-properties');for(const bad of [NaN,Infinity,-Infinity]){assert.equal(encode.encode({tag,value:bad}),null);const raw=Buffer.alloc(8);raw.writeDoubleLE(bad);assert.throws(()=>require('../server/coremx/mapi-compose').value(new Reader(raw),5),{mapiCode:0x80070057});}
    assert.equal(Object.is(encode.decode(encode.encode({tag,value:-0})),-0),true);assert.throws(()=>require('../server/coremx/mapi-compose').value(new Reader(number.subarray(0,7)),5),/Truncated/);
});

test('Outlook ordinary message metadata survives save, restart, typed reads and deletion without altering provider identities',async t=>{
    const c=await mailboxSession(t);await c.draft();
    const registered=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'12345678123456781234567812345678',name:'Ordinary message values'}]));registered.r.u16();const named=registered.r.u16();
    const metadata=[[named*65536+0x101f,['Work','Résumé']],[0x0070001f,'Original topic'],[0x00710102,Buffer.from('0102030405','hex')],[0x1042001f,'<parent@example.test>'],[0x1039001f,'<root@example.test> <parent@example.test>'],[0x10800003,261],[0x3016000b,true]];
    const set=await c.rop(10,1,setProperties([[0x0037001f,'RE: Original topic'],[0x1000001f,'Exact body'],[0x0e070003,9],...metadata]));assert.equal(set.r.u16(),0);
    const protectedSet=await c.rop(10,1,setProperties([[0x0ffe0003,99],[0x001a001f,'IPM.Contact'],[0xffff0003,1],[0x10090102,Buffer.from('Unsupported RTF')]]));assert.equal(protectedSet.r.u16(),4);
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);
    assert.equal((await c.rop(10,1,setProperties([[0x001a001f,'IPM.Note']]))).r.u16(),0);
    await c.save();let item=c.f.scope.list('messages')[0];const parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.inReplyTo,'<parent@example.test>');assert.deepEqual(parsed.references,['<root@example.test>','<parent@example.test>']);assert.equal(parsed.headers.get('thread-topic'),'Original topic');assert.equal(parsed.headers.get('thread-index'),'AQIDBAU=');
    assert.equal(item.mapiProperties[named].type,0x101f);assert.equal(item.read,true);
    await c.f.store.checkpoint();await c.f.restart();const next=await mailboxSession(t,c.f);item=c.f.scope.get('messages',item.id);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,item.folder)).u8(1).u64(fid(c.f.box,item.id)));
    const getter=require('../server/coremx/mapi-rops').property;for(const [tag,expected] of metadata)assert.deepEqual(await getter(c.f.mail,c.f.box,{type:'message',id:item.id},tag),expected);
    assert.equal(await getter(c.f.mail,c.f.box,{type:'message',id:item.id},0x0ffe0003),5);
    const deleted=await next.rop(0x0b,1,new Writer().u16(2).u32(named*65536+0x101f).u32(0x1042001f));assert.equal(deleted.r.u16(),0);await next.save();item=c.f.scope.get('messages',item.id);assert.equal(item.mapiProperties[named],undefined);assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).inReplyTo,undefined);
});

test('Outlook metadata and stable attachment identities survive durable queue, cancellation and Sent Items',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'Metadata send'],[0x1000001f,'Keep this'],[0x10800003,261]]));
    const recipient=new Writer().u16(0x020b).string('bob@example.test',true).u16(0).u8(0).finish();await c.rop(14,1,new Writer().u16(0).u16(1).u32(0).u8(1).u16(recipient.length).bytes(recipient));
    await c.rop(0x23,1,new Writer().u8(2));await c.rop(10,2,setProperties([[0x3707001f,'proof.bin'],[0x37010102,Buffer.from([0,255,128])]]));await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();
    const draft=c.f.scope.list('messages')[0];await c.rop(0x32,1,new Writer().u8(0));let queued=c.f.scope.list('outbox')[0];assert.deepEqual(queued.mapiProperties,draft.mapiProperties);assert.deepEqual(queued.attachmentIds,draft.attachmentIds);
    await require('../server/coremx/outbox').manage(c.f.mail,c.f.auth,{id:queued.id,action:'cancel'});const restored=c.f.scope.get('messages',queued.id);assert.deepEqual(restored.mapiProperties,draft.mapiProperties);assert.deepEqual(restored.attachmentIds,draft.attachmentIds);assert.equal(c.f.scope.get('outbox',queued.id).mapiProperties,undefined);
    await c.f.restart();const next=await mailboxSession(t,c.f),current=c.f.scope.get('messages',restored.id);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,current.folder)).u8(1).u64(fid(c.f.box,current.id)));await next.rop(0x32,1,new Writer().u8(0));
    await c.f.mail.flushOutbox({sendMail:async()=>({accepted:['bob@example.test']})});const sent=c.f.scope.list('messages')[0];assert.deepEqual(sent.mapiProperties,draft.mapiProperties);assert.deepEqual(sent.attachmentIds,draft.attachmentIds);assert.deepEqual(sent.mapiAttachmentNumbers,draft.mapiAttachmentNumbers);assert.deepEqual(sent.mapiAttachmentProperties,draft.mapiAttachmentProperties);
});

function ftUploadBytes(content=Buffer.from([0,255,128,13,10])) {
    // Independent producer, including CP_UNICODE, WORD booleans, recipient
    // markers and arbitrary binary content. It does not call the source codec.
    const w=new Writer(),string=(id,value)=>{const b=Buffer.from(value+'\0','utf16le');w.u32(id*65536+0x84b0).u32(b.length).bytes(b);};
    string(0x0037,'Uploaded résumé');string(0x1000,'Complete 🌍 body');w.u32(0x3016000b).u16(1);
    w.u32(0x40160003).u32(0x0e12000d).u32(0x40030003).u32(0x30000003).u32(4).u32(0x0c150003).u32(1);string(0x3001,'Zoë');string(0x3002,'SMTP');string(0x3003,'bob@example.test');w.u32(0x40040003);
    w.u32(0x40160003).u32(0x0e13000d).u32(0x40000003).u32(0x0e210003).u32(99).u32(0x37050003).u32(1);string(0x3707,'proof.bin');w.u32(0x37010102).u32(content.length).bytes(content).u32(0x400e0003);return w.finish();
}
async function uploadPut(c,bytes,expected=0,extended=false) {
    const result=await c.rop(extended?0x9d:0x54,2,new Writer().u16(bytes.length).bytes(bytes),expected);result.r.u16();if(extended){result.r.u32();result.r.u32();}else{result.r.u16();result.r.u16();}assert.equal(result.r.u8(),0);assert.equal(result.r.u16(),expected?0:bytes.length);result.r.end();return result;
}
test('native large FastTransfer uploads stage split binary headers and data in encrypted chunks until complete durable save',async t=>{
    const c=await mailboxSession(t),content=Buffer.from(Array.from({length:3*1024*1024},(_,i)=>i%256)),bytes=ftUploadBytes(content),header=bytes.indexOf(Buffer.from('02010137','hex'));
    assert.ok(header>0);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));
    await uploadPut(c,bytes.subarray(0,header+6));await uploadPut(c,bytes.subarray(header+6,header+9));
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80070057);assert.equal(c.f.scope.list('messages').length,0);
    for(let offset=header+9;offset<bytes.length;offset+=32761)await uploadPut(c,bytes.subarray(offset,offset+32761));
    assert.equal(c.f.scope.list('messages').length,0);assert.equal(c.f.scope.list('uploads').length,1);await c.save();
    const item=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.subject,'Uploaded résumé');assert.deepEqual(parsed.attachments[0].content,content);
    await c.rop(1,1);assert.equal(c.f.scope.list('uploads').length,0);await c.f.restart();assert.deepEqual((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).attachments[0].content,content);
});
test('large FastTransfer chunk I/O failure poisons save and release reclaims the partial upload lease',async t=>{
    const c=await mailboxSession(t),bytes=ftUploadBytes(Buffer.alloc(3*1024*1024,0x5a)),header=bytes.indexOf(Buffer.from('02010137','hex'));await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));await uploadPut(c,bytes.subarray(0,header+9));
    const put=c.f.store.putBlob.bind(c.f.store);c.f.store.putBlob=async()=>{throw Object.assign(new Error('Staging I/O failure'),{mapiCode:0x8007000e});};
    await uploadPut(c,bytes.subarray(header+9,header+32770),0x8007000e);c.f.store.putBlob=put;await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);
    assert.equal(c.f.scope.list('messages').length,0);assert.equal(c.f.scope.list('uploads').length,1);await c.rop(1,1);assert.equal(c.f.scope.list('uploads').length,0);
});
test('Outlook FastTransfer uploads stage split atoms, recipients and exact attachment bytes until durable save and survive restart',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));await c.rop(0x86,2,new Writer().u16(16).u16(0).u16(0));const bytes=ftUploadBytes();
    for(let offset=0;offset<bytes.length;offset+=7)await uploadPut(c,bytes.subarray(offset,offset+7),0,offset%2===0);
    assert.equal(c.f.scope.list('messages').length,0);await c.save();const item=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.subject,'Uploaded résumé');assert.equal(parsed.text.trim(),'Complete 🌍 body');assert.equal(parsed.to.value[0].address,'bob@example.test');assert.equal(parsed.to.value[0].name,'Zoë');assert.deepEqual(parsed.attachments[0].content,Buffer.from([0,255,128,13,10]));assert.equal(item.mapiProperties[0x3016].value,true);assert.deepEqual(item.mapiAttachmentNumbers,[0]);
    await c.f.store.checkpoint();await c.f.restart();assert.equal(c.f.scope.get('messages',item.id).subject,item.subject);assert.deepEqual((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).attachments[0].content,parsed.attachments[0].content);
});
test('Outlook incomplete, malformed and unsupported uploads cannot publish a saved message or bypass context permissions',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));const bytes=ftUploadBytes();await uploadPut(c,bytes.subarray(0,9));await c.rop(12,0,new Writer().u8(1).u8(2),0x80070057);assert.equal(c.f.scope.list('messages').length,0);
    await c.rop(1,2);await c.rop(12,0,new Writer().u8(1).u8(2),0x80070057);await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0),0x80040109);
    await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(3).u8(0),0x80040102);await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));
    await uploadPut(c,new Writer().u32(0x400e0003).finish(),0x80070057);await uploadPut(c,Buffer.alloc(0),0x80070057);
    await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));
    const unsupported=new Writer().u32(0x10090102).u32(3).bytes(Buffer.from('RTF')).finish();await uploadPut(c,unsupported,0x80040102);assert.equal(c.f.scope.list('messages').length,0);
    const message=await c.f.deliver('Read only');await c.rop(3,0,openMessageFields(c,message));await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0),0x80040102);
});
test('Outlook upload output continuation and replay do not duplicate staged content and foreign named IDs map by definition',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(2).u8(0));
    const name='Foreign transfer value',bytes=new Writer().u32(0x8123001f).bytes(Buffer.from('12345678123456781234567812345678','hex')).u8(1).string(name,true).u32(10).bytes(Buffer.from('Zoë!\0','utf16le')).finish();
    const wire=new Writer().u8(0x54).u8(0).u8(2).u16(bytes.length).bytes(bytes).finish();const small=ropResponse((await c.call('Execute',executeBody(wire,c.handles,10+c.handles.length*4+14))).body).operations;assert.equal(small.u8(),0xff);
    const put=await uploadPut(c,bytes);const replay=await c.handler({...put.response.request,body:Readable.from([put.wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),put.response.raw);
    await c.save();const named=c.f.scope.list('mapiNamedProperties').find(p=>p.name===name),item=c.f.scope.list('messages')[0];assert.notEqual(named.propertyId,0x8123);assert.equal(item.mapiProperties[named.propertyId].value,'Zoë!');
});

test('Outlook whole-message transfer derives recipient summaries and preserves foreign author identity without authorizing submission',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{from:{name:'Original Author',address:'author@example.test'},sender:{name:'Original Sender',address:'sender@example.test'},to:{name:'Zoë Recipient',address:c.f.box.email}});
    await c.rop(3,0,openMessageFields(c,message));await c.rop(0x4d,1,ftFields(0x4d));const bytes=await ftAll(c);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));await uploadPut(c,bytes);await c.rop(10,1,setProperties([[0x0e070003,9]]));await c.save();
    const copy=c.f.scope.list('messages',m=>m.draft)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(copy.blob));assert.equal(parsed.from.value[0].address,'author@example.test');assert.equal(parsed.from.value[0].name,'Original Author');assert.equal(parsed.headers.get('sender').value[0].address,'sender@example.test');assert.equal(parsed.to.value[0].name,'Zoë Recipient');assert.equal(parsed.text.trim(),'Complete body');
    assert.equal(parsed.messageId,(await c.f.mail.parse(await c.f.store.getBlob(message.blob))).messageId);
    const summary=await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:copy.id},0x0e04001f);assert.equal(summary,'Zoë Recipient');await c.rop(0x32,1,new Writer().u8(0),0x80040102);assert.equal(c.f.scope.list('outbox').length,0);
    await c.f.restart();const persisted=c.f.scope.get('messages',copy.id);assert.equal(persisted.mapiProperties[0x0c1f].value,'sender@example.test');
});

test('Outlook cannot save a partially accepted upload after a later unsupported property fails',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));
    const subject=Buffer.from('Accepted first property\0','utf16le');await uploadPut(c,new Writer().u32(0x0037001f).u32(subject.length).bytes(subject).finish());
    await uploadPut(c,new Writer().u32(0x10090102).u32(3).bytes(Buffer.from('RTF')).finish(),0x80040102);
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0),0x80040109);assert.equal(c.f.scope.list('messages').length,0);
    await c.rop(1,2);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);await c.rop(1,1);await c.draft();await c.save();assert.equal(c.f.scope.list('messages').length,1);
});

test('Outlook server-side CopyTo preserves body, recipients, attachments and destination save boundaries',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{attachments:[{filename:'copy.bin',content:Buffer.from([1,0,255])}]});await c.rop(3,0,openMessageFields(c,message));
    const drafts=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,drafts.id)).u8(0));
    const copied=await c.rop(0x39,1,new Writer().u8(3).u8(1).u8(1).u8(0).u16(0));assert.equal(copied.r.u16(),0);assert.equal(c.f.scope.list('messages',m=>m.draft).length,0);await c.rop(12,0,new Writer().u8(3).u8(2));
    const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(copy.blob));assert.equal(parsed.subject,'Recipient proof');assert.equal(parsed.text.trim(),'Complete body');assert.equal(parsed.to.value[0].address,c.f.box.email);assert.deepEqual(parsed.attachments[0].content,Buffer.from([1,0,255]));assert.notEqual(copy.id,message.id);
    assert.equal(copy.draft,false);assert.equal(copy.read,message.read);assert.equal(copy.blob,message.blob);assert.equal(copy.date,message.date);assert.equal(copy.size,message.size);
    const cycle=await c.rop(0x39,3,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0),0x80040604);cycle.r.end();const missing=await c.rop(0x39,1,new Writer().u8(15).u8(0).u8(1).u8(0).u16(0),0x503);assert.equal(missing.r.u32(),15);
    await c.rop(0x39,3,new Writer().u8(1).u8(0).u8(1).u8(0).u16(0),0x80040102);
});

test('Outlook CopyProperties filters values and NoOverwrite respects destination values',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Source subject',new Date(),'Source body');await c.rop(3,0,openMessageFields(c,message));const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,3,setProperties([[0x0037001f,'Keep destination']]));
    await c.rop(0x67,1,new Writer().u8(3).u8(0).u8(2).u16(2).u32(0x0037001f).u32(0x1000001f));await c.rop(12,0,new Writer().u8(3).u8(2));const draft=c.f.scope.list('messages',m=>m.draft)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(draft.blob));assert.equal(parsed.subject,'Keep destination');assert.equal(parsed.text.trim(),'Source body');assert.equal(parsed.to,undefined);
});

test('native CopyTo keeps received MIME, dates, flags and binary attachments across restart with new object identities',async t=>{
    const c=await mailboxSession(t),content=Buffer.from(Array.from({length:65536},(_,i)=>i%256));
    const message=await deliverRecipientFixture(c,{date:new Date('2020-03-29T00:30:00Z'),headers:{'X-Copy-Proof':'retain this transport header'},attachments:[{filename:'proof — café.bin',content}]});
    await c.rop(3,0,openMessageFields(c,message));const key=await messageSearchKey(c),folder=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(1).u32(0x65c60003));
    assert.equal(c.f.scope.list('messages').length,1);await c.rop(12,0,new Writer().u8(3).u8(0x10));
    const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0];assert.equal(copy.draft,false);assert.equal(copy.read,message.read);assert.equal(copy.date,message.date);
    assert.equal(copy.blob,message.blob);assert.equal(copy.size,message.size);assert.deepEqual(await messageSearchKey(c,3),key);
    const identity=require('../server/coremx/mapi-attachments').partIdentity(c.f.box.id,message,0);assert.notEqual(copy.attachmentIds[0],identity);
    assert.equal(c.f.store.get('mailboxes',c.f.box.id).usedBytes,message.size*2);
    assert.equal((await c.rop(10,3,setProperties([[0x10800003,261],[0x1000001f,'forbidden after first save']]))).r.u16(),1);
    await c.rop(12,0,new Writer().u8(3).u8(2));assert.equal(c.f.scope.get('messages',copy.id).blob,message.blob);assert.equal(c.f.scope.get('messages',copy.id).mapiProperties[0x1080].value,261);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,copy));
    const parsed=await c.f.mail.parse(await c.f.store.getBlob(copy.blob));assert.equal(parsed.headers.get('x-copy-proof'),'retain this transport header');assert.deepEqual(parsed.attachments[0].content,content);
    assert.deepEqual(await messageSearchKey(next),key);assert.equal(c.f.scope.get('messages',message.id).revision,message.revision);
});

test('copying received content can initialize an unsent reply without retaining stale body or recipients',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{headers:{'X-Copy-Proof':'source-only'}});await c.rop(3,0,openMessageFields(c,message));
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0));
    assert.equal((await c.rop(10,3,setProperties([[0x0e070003,9],[0x0037001f,'RE: new comment'],[0x1000001f,'New reply 🌍']]))).r.u16(),0);
    await c.rop(0x0d,3,new Writer().u32(0));await c.rop(12,0,new Writer().u8(3).u8(2));
    const draft=c.f.scope.list('messages',m=>m.draft)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(draft.blob));assert.ok(draft);assert.notEqual(draft.blob,message.blob);
    assert.equal(parsed.subject,'RE: new comment');assert.equal(parsed.text.trim(),'New reply 🌍');assert.equal(parsed.to,undefined);assert.equal(parsed.headers.get('x-copy-proof'),undefined);
    assert.equal((await c.rop(10,3,setProperties([[0x0e070003,0]]))).r.u16(),1,'flags are read-only after first save');
});

test('filtered CopyTo never smuggles excluded body or subobjects through raw MIME retention',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{attachments:[{filename:'excluded.bin',content:Buffer.from([255,0])}]});await c.rop(3,0,openMessageFields(c,message));
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(0).u8(0).u16(2).u32(0x1000001f).u32(0x0e070003));
    await c.rop(12,0,new Writer().u8(3).u8(2));const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(copy.blob));
    assert.equal(copy.draft,true);assert.notEqual(copy.blob,message.blob);assert.equal((parsed.text||'').trim(),'');assert.equal(parsed.to,undefined);assert.equal(parsed.attachments.length,0);
});

test('received source metadata stages, copies and saves without changing MIME, dates, draft state or quota',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{headers:{'X-Received-Proof':'exact bytes'},attachments:[{filename:'unchanged.bin',content:Buffer.from([0,255,128])}]});
    const registered=await c.rop(0x56,0,nameRequest([{nameKind:1,guid:'12345678123456781234567812345678',name:'Received client metadata'}]));registered.r.u16();const named=registered.r.u16(),tag=named*65536+258;
    await c.rop(3,0,openMessageFields(c,message));await c.rop(10,1,setProperties([[tag,Buffer.from([1,2,0,255])]]),0x80040102);
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    assert.equal((await c.rop(10,1,setProperties([[tag,Buffer.from([1,2,0,255])],[0x10800003,261]]))).r.u16(),0);
    assert.equal(c.f.scope.get('messages',message.id).mapiProperties,undefined,'unacknowledged metadata stays private');
    const protectedWrite=await c.rop(10,1,setProperties([[0x0037001f,'tamper'],[0x1000001f,'tamper'],[0x0e070003,9],[0x1042001f,'<tamper>']]));assert.equal(protectedWrite.r.u16(),4);
    await c.rop(0x0d,1,new Writer().u32(0),0x80040102);await c.rop(0x2b,1,new Writer().u8(4).u32(0x1000001f).u8(2),0x80040102);await c.rop(0x23,1,new Writer().u8(4),0x80040102);
    const folder=c.f.scope.list('folders',f=>f.type===2)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0));await c.rop(12,0,new Writer().u8(3).u8(2));
    const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0];assert.equal(copy.blob,message.blob);assert.equal(copy.draft,false);assert.equal(copy.mapiProperties[named].value,Buffer.from([1,2,0,255]).toString('base64'));
    await c.save();let current=c.f.scope.get('messages',message.id);assert.equal(current.blob,message.blob);assert.equal(current.date,message.date);assert.equal(current.draft,message.draft);assert.equal(current.read,message.read);
    assert.equal(c.f.store.get('mailboxes',c.f.box.id).usedBytes,message.size*2);
    const removed=await c.rop(0x7a,1,new Writer().u16(2).u32(tag).u32(0x1042001f));assert.equal(removed.r.u16(),1);assert.equal(removed.r.u16(),1);assert.equal(removed.r.u32(),0x1042001f);assert.equal(removed.r.u32(),0x80040102);await c.save();
    await c.f.restart();current=c.f.scope.get('messages',message.id);assert.equal(current.blob,message.blob);assert.equal(current.mapiProperties[named],undefined);assert.equal(current.mapiProperties[0x1080].value,261);
});

test('complete CopyTo retains destination-only MIME properties absent from the source',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{});await c.rop(3,0,openMessageFields(c,message));
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(10,3,setProperties([[0x1042001f,'<destination-only@example.test>']]));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0));await c.rop(12,0,new Writer().u8(3).u8(2));
    const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(copy.blob));
    assert.equal(parsed.inReplyTo,'<destination-only@example.test>');assert.equal(copy.draft,false);assert.notEqual(copy.blob,message.blob);
});

test('received metadata save rejects stale or deleted messages instead of overwriting acknowledged changes',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Received stale test',new Date(),'Preserve body');
    await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
    await c.rop(10,1,setProperties([[0x10800003,261]]));await c.f.scope.transaction('concurrent-read',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),read:true}}]);
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);assert.equal(c.f.scope.get('messages',message.id).mapiProperties,undefined);assert.equal(c.f.scope.get('messages',message.id).read,true);
    await c.f.scope.transaction('concurrent-delete',()=>[{collection:'messages',id:message.id,value:null}]);await c.rop(12,0,new Writer().u8(1).u8(6),0x80040109);
});

test('Outlook own read flags preserve editable handle revisions without hiding concurrent content changes',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x1000001f,'Original body']]));await c.save();let item=c.f.scope.list('messages')[0];
    const editable=output=>new Writer().u8(output).u16(1252).u64(fid(c.f.box,item.folder)).u8(3).u64(fid(c.f.box,item.id));
    await c.rop(3,0,editable(4));await c.rop(10,4,setProperties([[0x1000001f,'Staged local body']]));const originalRevision=item.revision;
    await c.rop(0x11,0,new Writer().u8(1).u8(0));assert.equal(c.f.scope.get('messages',item.id).revision,originalRevision,'marking an already-read message is a no-op');
    await c.rop(0x11,0,new Writer().u8(1).u8(4));assert.equal(c.f.scope.get('messages',item.id).read,false);await c.rop(0x11,0,new Writer().u8(1).u8(0));
    await c.rop(12,0,new Writer().u8(4).u8(2));item=c.f.scope.get('messages',item.id);assert.equal((await c.f.mail.parse(await c.f.store.getBlob(item.blob))).text.trim(),'Staged local body');assert.equal(item.read,true);
    await c.rop(3,0,editable(5));await c.rop(10,5,setProperties([[0x0037001f,'Would overwrite foreign change']]));
    await c.f.scope.transaction('concurrent-content-before-own-read',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),subject:'Foreign change'}}]);
    await c.rop(0x11,0,new Writer().u8(5).u8(4));await c.rop(12,0,new Writer().u8(5).u8(2),0x80040109);assert.equal(c.f.scope.get('messages',item.id).subject,'Foreign change');
});

test('Outlook SentMailSvrEID accepts only the owned default Sent folder and survives save',async t=>{
    const c=await mailboxSession(t);await c.draft();const sent=c.f.scope.list('folders',f=>f.type===5)[0],valid=new Writer().u8(1).u64(fid(c.f.box,sent.id)).u64(0).u32(0).finish();assert.equal((await c.rop(10,1,setProperties([[0x674000fb,valid]]))).r.u16(),0);
    for(const bytes of [new Writer().u8(1).u64(9).u64(0).u32(0).finish(),new Writer().u8(1).u64(fid(c.f.box,sent.id)).u64(1).u32(0).finish()])assert.equal((await c.rop(10,1,setProperties([[0x674000fb,bytes]]))).r.u16(),1);
    await c.save();const item=c.f.scope.list('messages')[0];assert.deepEqual(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:item.id},0x674000fb),valid);
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(0x67,1,new Writer().u8(3).u8(0).u8(0).u16(1).u32(0x674000fb));await c.rop(12,0,new Writer().u8(3).u8(2));const copy=c.f.scope.list('messages',m=>m.id!==item.id)[0];assert.deepEqual(await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'message',id:copy.id},0x674000fb),valid);
});

test('Outlook uncached ResolveNames receives complete transport preferences and the authoritative Unicode display name',async t=>{
    const c=await client(t);await c.f.store.transaction('resolve-transport-name',()=>[{collection:'mailboxes',id:c.f.box.id,value:{...c.f.box,displayName:'Zoë — café'}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const columns=[0x0fff0102,0x3001001f,0x3002001f,0x0ffe0003,0x39000003,0x3003001f,0x3a710003,0x3a40000b,0x300b0102,0x3a20001f,0x39ff001f,0x39fe001f,0x39050003,0x0ff90102],w=new Writer().u32(0).u8(0).u8(255).u32(columns.length);for(const tag of columns)w.u32(tag);w.u8(255).u32(1).string('=SMTP: '+c.f.box.email,true).u32(0);
    const response=await c.call('ResolveNames',w.finish(),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const r=new Reader(response.body);assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),1252);assert.equal(r.u8(),255);assert.equal(r.u32(),1);assert.equal(r.u32(),2);assert.equal(r.u8(),255);assert.equal(r.u32(),columns.length);for(const tag of columns)assert.equal(r.u32(),tag);assert.equal(r.u32(),1);assert.equal(r.u8(),1);const values=new Map();
    for(const tag of columns){assert.equal(r.u8(),0,'Native resolver property '+tag.toString(16));const type=tag&0xffff;let value;if(type===3)value=r.u32();else if(type===11)value=r.u8();else{assert.equal(r.u8(),255);value=type===258?Buffer.from(r.take(r.u32())):r.string(true);}values.set(tag,value);}
    assert.equal(values.get(0x3a710003),0);assert.equal(values.get(0x3a40000b),0);assert.equal(values.get(0x3a20001f),'Zoë — café');assert.equal(values.get(0x3001001f),'Zoë — café');assert.equal(values.get(0x39fe001f),c.f.box.email);assert.equal(values.get(0x0fff0102).readUInt32LE(),0);assert.equal(r.u32(),0);r.end();
});
test('Outlook Check Names receives a permanent recipient EntryId containing the complete visible legacy DN',async t=>{
    const c=await client(t);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const wire=new Writer().u32(0x80000000).u8(0).u8(255).u32(1).u32(0x0fff0102).u8(255).u32(1).string(c.f.box.email.split('@')[0],true).u32(0).finish(),response=await c.call('ResolveNames',wire,{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');
    const r=new Reader(response.body);assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),1252);assert.equal(r.u8(),255);assert.equal(r.u32(),1);assert.equal(r.u32(),2);assert.equal(r.u8(),255);assert.equal(r.u32(),1);assert.equal(r.u32(),0x0fff0102);assert.equal(r.u32(),1);assert.equal(r.u8(),1);assert.equal(r.u8(),0);assert.equal(r.u8(),255);const entry=new Reader(r.take(r.u32()));assert.equal(entry.u32(),0);assert.deepEqual(entry.take(16),Buffer.from('dca740c8c042101ab4b908002b2fe182','hex'));assert.equal(entry.u32(),1);assert.equal(entry.u32(),0);assert.equal(entry.string(),dn(c.f.box));entry.end();assert.equal(r.u32(),0);r.end();
});
test('Outlook ResolveNames returns ordered unresolved, ambiguous and resolved outcomes with real Unicode directory rows',async t=>{
    const c=await client(t),bob=await c.f.mail.createMailbox({email:'bob@example.test',owner:'bob'}),bobby=await c.f.mail.createMailbox({email:'bobby@example.test',owner:'bobby'}),hidden=await c.f.mail.createMailbox({email:'hidden@example.test',owner:'hidden'});
    await c.f.store.transaction('resolve-names-profile',()=>[{collection:'mailboxes',id:bob.id,value:{...bob,displayName:'Bób Example'}},{collection:'mailboxes',id:hidden.id,value:{...hidden,hiddenFromAddressBook:true}}]);await c.call('Bind',new Writer().u32(0).u8(0).u32(0).finish(),{target:'/mapi/nspi/'});
    const request=(names,container=0,codepage=1252)=>{const w=new Writer().u32(77).u8(1);for(const v of [0,container,0,0,0,0,codepage,1033,1033])w.u32(v);w.u8(1).u32(2).u32(0x3001001f).u32(0x39fe001f).u8(1).u32(names.length);for(const name of names)w.string(name,true);return w.u32(0).finish();};
    const response=await c.call('ResolveNames',request(['','missing','bob','bob@example.test','Bób','SMTP:BOB@example.test',dn(bobby),'hidden@example.test']),{target:'/mapi/nspi/'});assert.equal(response.headers['x-responsecode'],'0');const r=new Reader(response.body);assert.equal(r.u32(),0);assert.equal(r.u32(),0);assert.equal(r.u32(),1252);assert.equal(r.u8(),255);assert.equal(r.u32(),8);assert.deepEqual(Array.from({length:8},()=>r.u32()),[0,0,1,2,2,2,2,0]);assert.equal(r.u8(),255);assert.equal(r.u32(),2);assert.equal(r.u32(),0x3001001f);assert.equal(r.u32(),0x39fe001f);assert.equal(r.u32(),4);
    const rows=[];for(let i=0;i<4;i++){assert.equal(r.u8(),1);const values=[];for(let j=0;j<2;j++){assert.equal(r.u8(),0);assert.equal(r.u8(),255);values.push(r.string(true));}rows.push(values);}assert.deepEqual(rows,[['Bób Example','bob@example.test'],['Bób Example','bob@example.test'],['Bób Example','bob@example.test'],['bobby@example.test','bobby@example.test']]);assert.equal(r.u32(),0);r.end();
    const replay=await c.call('ResolveNames',request(['','missing','bob','bob@example.test','Bób','SMTP:BOB@example.test',dn(bobby),'hidden@example.test']),{...response.request,body:Readable.from([request(['','missing','bob','bob@example.test','Bób','SMTP:BOB@example.test',dn(bobby),'hidden@example.test'])])});assert.deepEqual(replay.raw,response.raw);
    for(const [container,cp,code] of [[42,1252,0x80040405],[0,1200,0x8004011e]]){const fail=await c.call('ResolveNames',request(['bob'],container,cp),{target:'/mapi/nspi/'}),r=new Reader(fail.body);assert.equal(r.u32(),0);assert.equal(r.u32(),code);r.u32();assert.equal(r.u8(),0);assert.equal(r.u8(),0);assert.equal(r.u32(),0);r.end();}
});

test('Outlook submission automatically saves pending copied properties and refuses incomplete uploads',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));await uploadPut(c,ftUploadBytes());
    assert.equal(c.f.scope.list('messages').length,0);await c.rop(0x32,1,new Writer().u8(0));const entry=c.f.scope.list('outbox')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(entry.blob));assert.equal(parsed.subject,'Uploaded résumé');assert.equal(parsed.text.trim(),'Complete 🌍 body');assert.deepEqual(parsed.attachments[0].content,Buffer.from([0,255,128,13,10]));assert.equal(c.f.scope.list('messages').length,0);
    await c.draft();await c.rop(0x53,1,new Writer().u8(2).u8(1).u8(0));await uploadPut(c,ftUploadBytes().subarray(0,9));await c.rop(0x32,1,new Writer().u8(0),0x80070057);assert.equal(c.f.scope.list('outbox').length,1);
});

test('Outlook HTML streams retain native format and Unicode across transfer, save, codepage conversion and restart',async t=>{
    const c=await mailboxSession(t),getter=require('../server/coremx/mapi-rops').property;
    for(const [cp,encoding,html] of [[1252,'windows-1252','<p><b>café — Zoë</b></p>'],[65001,'utf8','<p><b>café — Zoë 🌍</b></p>'],[1200,'utf16le','<p>全体</p>']]) {
        await c.draft();assert.equal((await c.rop(10,1,setProperties([[0x3fde0003,cp]]))).r.u16(),0);
        const bytes=encoding==='windows-1252'?require('../server/coremx/mapi-binary').ansi(html):Buffer.from(html,encoding);
        await c.rop(0x2b,1,new Writer().u8(2).u32(0x10130102).u8(2));await c.rop(0x2d,2,new Writer().u16(bytes.length).bytes(bytes));
        await c.rop(0x69,1,ftFields(0x69,[0x10130102,0x3fde0003,0x10160003],1,8,0,3));const pending=ftEvents(await ftAll(c,3));assert.deepEqual(pending.find(e=>e.tag===0x10130102).value,bytes);assert.equal(pending.find(e=>e.tag===0x3fde0003).value,cp);assert.equal(pending.find(e=>e.tag===0x10160003).value,3);
        await c.save();const item=c.f.scope.list('messages').at(-1),parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.html.trimEnd(),html);
        assert.equal(await getter(c.f.mail,c.f.box,{type:'message',id:item.id},0x10160003),3);assert.equal(await getter(c.f.mail,c.f.box,{type:'message',id:item.id},0x3fde0003),65001);assert.equal(await getter(c.f.mail,c.f.box,{type:'message',id:item.id},0x0e1f000b),false);
        await c.rop(0x69,1,ftFields(0x69,[0x10130102,0x3fde0003,0x10160003],1,8,0,3));const events=ftEvents(await ftAll(c,3));assert.deepEqual(events.find(e=>e.tag===0x10130102).value,Buffer.from(parsed.html));assert.equal(events.find(e=>e.tag===0x3fde0003).value,65001);assert.equal(events.find(e=>e.tag===0x10160003).value,3);
    }
    const ids=c.f.scope.list('messages').map(m=>m.id);await c.f.restart();for(const id of ids)assert.equal(await getter(c.f.mail,c.f.box,{type:'message',id},0x10160003),3);
});

function deleteMessageFields(messages,notify=0) {const w=new Writer().u8(0).u8(notify).u16(messages.length);for(const mid of messages)w.u64(mid);return w;}
test('Outlook soft deletion retains exact recoverable content across restart and blob collection, and hard deletion is explicit',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{attachments:[{filename:'retained.bin',content:Buffer.from([0,255,128])}]}),mid=fid(c.f.box,message.id),folder=fid(c.f.box,message.folder),original=await c.f.store.getBlob(message.blob);
    await c.rop(2,0,new Writer().u8(1).u64(folder).u8(0));const before=c.f.scope.get('mailboxes',c.f.box.id).usedBytes;
    await c.rop(3,0,new Writer().u8(3).u16(1252).u64(folder).u8(1).u64(mid));
    assert.equal((await c.rop(0x1e,1,deleteMessageFields([mid]))).r.u8(),0);assert.equal(c.f.scope.get('messages',message.id),null);assert.equal(c.f.scope.get('mailboxes',c.f.box.id).usedBytes,before-message.size);assert.equal(c.f.scope.get('mapiDeletedMessages',message.id).blob,message.blob);
    await c.rop(12,0,new Writer().u8(3).u8(4),0x80040109);assert.equal(c.f.scope.get('messages',message.id),null);
    await c.f.store.checkpoint();await c.f.restart(store=>store.collectBlobs({before:Date.now()+1000}));assert.deepEqual(await c.f.store.getBlob(message.blob),original);
    const next=await mailboxSession(t,c.f);await next.rop(2,0,new Writer().u8(1).u64(folder).u8(0));await next.rop(3,0,new Writer().u8(3).u16(1252).u64(folder).u8(0).u64(mid),0x8004010f);await next.rop(3,0,new Writer().u8(3).u16(1252).u64(folder).u8(4).u64(mid));
    await next.rop(10,3,setProperties([[0x0037001f,'Cannot mutate retained source']]),0x80040102);await next.rop(5,1,new Writer().u8(2).u8(0x20));const count=await next.rop(5,1,new Writer().u8(2).u8(0x20));assert.equal(count.r.u32(),1);
    await next.rop(0x69,3,ftFields(0x69,[0x1000001f,0x0e13000d],0,8,0,4));const events=ftEvents(await ftAll(next,4));assert.equal(events.find(e=>e.tag===0x1000001f).value,'Complete body');assert.deepEqual(events.find(e=>e.tag===0x37010102).value,Buffer.from([0,255,128]));
    assert.equal((await next.rop(0x91,1,deleteMessageFields([mid]))).r.u8(),0);assert.equal(c.f.scope.get('mapiDeletedMessages',message.id),null);await c.f.restart(store=>store.collectBlobs({before:Date.now()+1000}));assert.equal(c.f.store.blobCatalog.has(message.blob),false);
});

test('Outlook deletion scopes each target to its mailbox/folder and never consumes a mutation before output continuation',async t=>{
    const c=await mailboxSession(t),own=await c.f.deliver('Owned'),otherBox=await c.f.mail.createMailbox({email:'other@example.test',owner:'other'}),foreign=await c.f.deliver('Foreign',new Date(),'Foreign',otherBox.email),folder=fid(c.f.box,own.folder);await c.rop(2,0,new Writer().u8(1).u64(folder).u8(0));
    const fields=deleteMessageFields([fid(c.f.box,own.id)]),operation=new Writer().u8(0x1e).u8(0).u8(1).bytes(fields.finish()).finish(),before=c.f.store.sequence;
    const short=ropResponse((await c.call('Execute',executeBody(operation,c.handles,10+c.handles.length*4+6))).body).operations;assert.equal(short.u8(),0xff);assert.equal(c.f.store.sequence,before);assert.ok(c.f.scope.get('messages',own.id));
    const result=await c.rop(0x1e,1,deleteMessageFields([fid(c.f.box,own.id),fid(otherBox,foreign.id)]));assert.equal(result.r.u8(),1);assert.ok(c.f.store.forMailbox(otherBox.id).get('messages',foreign.id));assert.ok(c.f.scope.get('mapiDeletedMessages',own.id));
});

test('Outlook recoverable capacity and unsupported requested non-read receipts fail before deleting content',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{headers:{'Disposition-Notification-To':'sender@example.test'}}),mid=fid(c.f.box,message.id);await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,message.folder)).u8(0));
    const before=c.f.store.sequence;assert.equal((await c.rop(0x1e,1,deleteMessageFields([mid],1),0x80040102)).r.u8(),0);assert.equal(c.f.store.sequence,before);assert.ok(c.f.scope.get('messages',message.id));
    await c.f.scope.transaction('small-recoverable-cap',s=>[{collection:'mailboxes',id:c.f.box.id,value:{...s.get('mailboxes',c.f.box.id),quotaBytes:1}}]);const start=c.f.store.sequence;
    assert.equal((await c.rop(0x1e,1,deleteMessageFields([mid]),0x8007000e)).r.u8(),0);assert.equal(c.f.store.sequence,start);assert.ok(c.f.scope.get('messages',message.id));assert.equal(c.f.scope.list('mapiDeletedMessages').length,0);
});

test('Outlook large HTML property errors request the specified stream fallback and stream reads preserve all bytes',async t=>{
    const c=await mailboxSession(t),html='<p><b>café — Zoë 🌍</b></p>'.repeat(1800),message=await deliverRecipientFixture(c,{html,text:'Large HTML fallback'});await c.rop(3,0,openMessageFields(c,message));
    const result=await c.rop(7,1,new Writer().u16(32768).u16(1).u16(2).u32(0x10130102).u32(0x10160003));assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),10);assert.equal(result.r.u32(),0x8007000e);assert.equal(result.r.u8(),0);assert.equal(result.r.u32(),3);result.r.end();
    const opened=await c.rop(0x2b,1,new Writer().u8(2).u32(0x10130102).u8(0)),size=opened.r.u32(),chunks=[];assert.ok(size>32768);
    for(let count=0;count<10;count++){const read=await c.rop(0x2c,2,new Writer().u16(32768)),bytes=Buffer.from(read.r.take(read.r.u16()));chunks.push(bytes);if(bytes.length<32768)break;}
    const parsed=await c.f.mail.parse(await c.f.store.getBlob(message.blob));assert.deepEqual(Buffer.concat(chunks),Buffer.from(parsed.html));assert.equal(Buffer.concat(chunks).length,size);
});

test('new ordinary messages report their default class before first save',async t=>{
    const c=await mailboxSession(t);await c.draft();
    const tags=[0x001a001f,0x001a001e];
    const read=await c.rop(7,1,new Writer().u16(4096).u16(1).u16(tags.length).u32(tags[0]).u32(tags[1]));
    assert.equal(read.r.u8(),1);
    for(const tag of tags){assert.equal(read.r.u8(),0);assert.equal(read.r.string((tag&0xffff)===31),'IPM.Note');}
    read.r.end();
    assert.equal(c.f.scope.list('messages').length,0,'Reading the default class must not publish an unsaved draft');
    await c.save();
    const message=c.f.scope.list('messages')[0];
    const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,message));
    const saved=await next.rop(7,1,new Writer().u16(4096).u16(1).u16(1).u32(0x001a001f));
    assert.equal(saved.r.u8(),1);assert.equal(saved.r.u8(),0);assert.equal(saved.r.string(true),'IPM.Note');saved.r.end();
});

async function messageSearchKey(c,input=1){
    const result=await c.rop(7,input,new Writer().u16(4096).u16(1).u16(1).u32(0x300b0102));
    assert.equal(result.r.u8(),1);assert.equal(result.r.u8(),0);
    const key=Buffer.from(result.r.take(result.r.u16()));result.r.end();return key;
}
test('message search keys exist before first save, remain stable and reject ordinary replacement or deletion',async t=>{
    const c=await mailboxSession(t);await c.draft();const original=await messageSearchKey(c);assert.equal(original.length,32);
    assert.equal(c.f.scope.list('messages').length,0);
    const replacement=await c.rop(10,1,setProperties([[0x300b0102,Buffer.from('foreign')]]));assert.equal(replacement.r.u16(),1);
    const removed=await c.rop(11,1,new Writer().u16(1).u32(0x300b0102));assert.equal(removed.r.u16(),1);
    assert.deepEqual(await messageSearchKey(c),original);
    await c.save();const message=c.f.scope.list('messages')[0];await c.f.restart();
    const next=await mailboxSession(t,c.f);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(next.f.box,message.folder)).u8(1).u64(fid(next.f.box,message.id)));assert.deepEqual(await messageSearchKey(next),original);
    await next.rop(10,1,setProperties([[0x0037001f,'Edited body identity']]));await next.save();assert.deepEqual(await messageSearchKey(next),original);
    await next.draft();assert.notDeepEqual(await messageSearchKey(next),original);
});
test('legacy message search keys survive FastTransfer copies with different record identities',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Search key copy',new Date(),'Body');await c.rop(3,0,openMessageFields(c,message));
    const original=await messageSearchKey(c);assert.equal(c.f.scope.get('messages',message.id).mapiProperties,undefined);
    const folder=c.f.scope.list('folders',f=>f.type===3)[0];await c.rop(6,0,new Writer().u8(3).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0));assert.deepEqual(await messageSearchKey(c,3),original);
    await c.rop(12,0,new Writer().u8(3).u8(2));const copy=c.f.scope.list('messages',m=>m.id!==message.id)[0];assert.notEqual(copy.id,message.id);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,copy));assert.deepEqual(await messageSearchKey(next),original);
    await next.rop(3,0,openMessageFields(next,message,3));
    const record=async input=>{const r=(await next.rop(7,input,new Writer().u16(4096).u16(1).u16(1).u32(0x0ff90102))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);return Buffer.from(r.take(r.u16()));};
    assert.notDeepEqual(await record(1),await record(3));
});

async function hierarchyNotifications(c){
    const r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations,handles=[];
    while(r.offset<r.bytes.length){assert.equal(r.u8(),0x2a);handles.push(r.u32());assert.equal(r.u8(),0);assert.equal(r.u16(),0x100);assert.equal(r.u16(),1);}
    return handles.sort((a,b)=>a-b);
}
test('hierarchy count notifications follow message delivery, read changes and deletion within the visible folder scope',async t=>{
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_ipm')).u8(0));
    await c.rop(4,1,new Writer().u8(2).u8(0));await c.rop(4,1,new Writer().u8(3).u8(16));
    await c.rop(2,0,new Writer().u8(4).u64(fid(c.f.box,'mapi_root')).u8(0));await c.rop(4,4,new Writer().u8(5).u8(4));
    await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(4,6,new Writer().u8(7).u8(0));
    await c.rop(0x1c,6,createFolderFields('Count child',1,8,1));const child=c.f.scope.list('folders',folder=>folder.name==='Count child')[0];
    const expected=[c.handles[2],c.handles[5]].sort((a,b)=>a-b),message=await c.f.deliver('Live count');
    assert.deepEqual(await hierarchyNotifications(c),expected);
    await c.f.scope.transaction('second-client-read',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),read:true}}]);
    assert.deepEqual(await hierarchyNotifications(c),expected);
    const moved=[...expected,c.handles[7]].sort((a,b)=>a-b);
    await c.f.scope.transaction('second-client-move',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),folder:child.id}}]);
    assert.deepEqual(await hierarchyNotifications(c),moved);
    await c.f.scope.transaction('second-client-restore',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),folder:inbox.id}}]);
    assert.deepEqual(await hierarchyNotifications(c),moved);
    await c.f.scope.transaction('second-client-subject',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),subject:'Changed subject'}}]);
    assert.deepEqual(await hierarchyNotifications(c),[]);
    await c.f.scope.transaction('second-client-delete',()=>[{collection:'messages',id:message.id,value:null}]);
    assert.deepEqual(await hierarchyNotifications(c),expected);
    const other=await c.f.mail.createMailbox({email:'hierarchy-other@example.test',owner:'another-owner'});
    await c.f.deliver('Other mailbox',new Date(),'Body',other.email);assert.deepEqual(await hierarchyNotifications(c),[]);
});
test('hierarchy search-folder counts invalidate on scoped message content changes',async t=>{
    const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_search')).u8(0));
    await c.rop(0x1c,1,createFolderFields('Count search',1,2,2));
    await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Keep'),[fid(c.f.box,inbox.id)]));
    await c.rop(4,1,new Writer().u8(3).u8(0));
    await c.rop(2,0,new Writer().u8(4).u64(fid(c.f.box,'mapi_ipm')).u8(0));await c.rop(4,4,new Writer().u8(5).u8(0));
    const message=await c.f.deliver('Discard');assert.deepEqual(await hierarchyNotifications(c),[c.handles[3],c.handles[5]].sort((a,b)=>a-b));
    await c.f.scope.transaction('second-client-search-change',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),subject:'Keep'}}]);
    assert.deepEqual(await hierarchyNotifications(c),[c.handles[3]]);
});

function moveCopyFields(destination,messages,copy=false,asynchronous=0){
    const w=new Writer().u8(destination).u16(messages.length);for(const id of messages)w.u64(id);
    return w.u8(asynchronous).u8(Number(copy));
}
async function binaryProperty(c,input,tag){
    const r=(await c.rop(7,input,new Writer().u16(4096).u16(1).u16(1).u32(tag))).r;
    assert.equal(r.u8(),1);assert.equal(r.u8(),0);const value=Buffer.from(r.take(r.u16()));r.end();return value;
}
test('Outlook message move and restore preserve exact MIME, stable identity and quota across restart',async t=>{
    const c=await mailboxSession(t),content=Buffer.from([0,255,128,13,10]),message=await deliverRecipientFixture(c,{attachments:[{filename:'move — café.bin',content}]}),trash=c.f.scope.list('folders',f=>f.type===4)[0];
    const bytes=await c.f.store.getBlob(message.blob),used=c.f.store.get('mailboxes',c.f.box.id).usedBytes;
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,message.folder)).u8(0));await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,trash.id)).u8(0));
    await c.rop(3,0,openMessageFields(c,message,3));const search=await messageSearchKey(c,3);
    await c.rop(0x22,3,new Writer().u8(4).u8(0).u32(0));const attachmentKey=await binaryProperty(c,4,0x0ff90102);
    const moved=await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id)],false,1));assert.equal(moved.r.u8(),0);moved.r.end();
    let current=c.f.scope.get('messages',message.id);assert.equal(current.folder,trash.id);assert.deepEqual(await c.f.store.getBlob(current.blob),bytes);assert.equal(c.f.store.get('mailboxes',c.f.box.id).usedBytes,used);
    await c.rop(3,0,openMessageFields(c,current,3));assert.deepEqual(await messageSearchKey(c,3),search);
    await c.rop(0x22,3,new Writer().u8(4).u8(0).u32(0));assert.deepEqual(await binaryProperty(c,4,0x0ff90102),attachmentKey);
    assert.equal((await c.rop(0x33,2,moveCopyFields(1,[fid(c.f.box,message.id)]))).r.u8(),0);
    await c.f.store.checkpoint();await c.f.restart();current=c.f.scope.get('messages',message.id);assert.equal(current.folder,message.folder);assert.deepEqual(await c.f.store.getBlob(current.blob),bytes);
    const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,current));assert.deepEqual(await messageSearchKey(next),search);
});
test('Outlook message copies preserve search keys and bytes, regenerate attachment identities, reject stale saves and replay once',async t=>{
    const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'Copy identity'],[0x1000001f,'Committed body']]));
    await c.rop(0x23,1,new Writer().u8(2));await c.rop(10,2,setProperties([[0x3707001f,'copy.bin'],[0x37010102,Buffer.from([0,255,128])]]));await c.rop(0x25,1,new Writer().u8(2).u8(2));await c.save();
    const original=c.f.scope.list('messages')[0],inbox=c.f.scope.list('folders',f=>f.type===2)[0],used=c.f.store.get('mailboxes',c.f.box.id).usedBytes,search=await messageSearchKey(c);
    await c.rop(10,1,setProperties([[0x0037001f,'Unsaved stale edit']]));
    await c.rop(2,0,new Writer().u8(5).u64(fid(c.f.box,original.folder)).u8(0));await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,inbox.id)).u8(0));
    await c.rop(0x33,5,moveCopyFields(6,[fid(c.f.box,original.id)]));await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);
    const copied=await c.rop(0x33,6,moveCopyFields(5,[fid(c.f.box,original.id),fid(c.f.box,original.id)],true));assert.equal(copied.r.u8(),0);copied.r.end();
    let copy=c.f.scope.list('messages',m=>m.id!==original.id)[0];assert.equal(copy.subject,'Copy identity');assert.equal(copy.folder,original.folder);assert.deepEqual(await c.f.store.getBlob(copy.blob),await c.f.store.getBlob(original.blob));
    assert.notDeepEqual(copy.attachmentIds,original.attachmentIds);assert.equal(copy.mapiAttachmentProperties[0].identity,copy.attachmentIds[0]);assert.equal(c.f.store.get('mailboxes',c.f.box.id).usedBytes,used+original.size);
    const sequence=c.f.store.sequence,replay=await c.handler({...copied.response.request,body:Readable.from([copied.wire])}),chunks=[];for await(const chunk of replay.body)chunks.push(Buffer.from(chunk));assert.deepEqual(Buffer.concat(chunks),copied.response.raw);assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.list('messages').length,2);
    await c.f.restart();const next=await mailboxSession(t,c.f);copy=c.f.scope.get('messages',copy.id);await next.rop(3,0,openMessageFields(next,copy));assert.deepEqual(await messageSearchKey(next),search);
    await next.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));assert.deepEqual((await next.f.mail.parse(await next.f.store.getBlob(copy.blob))).attachments[0].content,Buffer.from([0,255,128]));
    const copyKey=await binaryProperty(next,2,0x0ff90102),source=next.f.scope.get('messages',original.id);await next.rop(3,0,openMessageFields(next,source,3));await next.rop(0x22,3,new Writer().u8(4).u8(0).u32(0));assert.notDeepEqual(await binaryProperty(next,4,0x0ff90102),copyKey);
});
test('Outlook move/copy validates destinations, reports missing targets partially and preserves data on quota failure',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Move scope'),trash=c.f.scope.list('folders',f=>f.type===4)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,message.folder)).u8(0));await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,trash.id)).u8(0));
    const missing=await c.rop(0x33,1,moveCopyFields(15,[fid(c.f.box,message.id)]),0x503);assert.equal(missing.r.u32(),15);assert.equal(missing.r.u8(),0);missing.r.end();
    const wrong=await c.rop(0x33,1,moveCopyFields(0,[fid(c.f.box,message.id)]),0x80040102);assert.equal(wrong.r.u8(),0);wrong.r.end();
    await c.rop(2,0,new Writer().u8(3).u64(fid(c.f.box,'mapi_search')).u8(0));await c.rop(0x1c,3,createFolderFields('Invalid copy destination',1,4,2));
    const search=await c.rop(0x33,1,moveCopyFields(4,[fid(c.f.box,message.id)]),0x460);assert.equal(search.r.u8(),0);search.r.end();
    const box=c.f.store.get('mailboxes',c.f.box.id);await c.f.store.transaction('full-copy-quota',()=>[{collection:'mailboxes',id:box.id,value:{...box,quotaBytes:box.usedBytes}}]);const sequence=c.f.store.sequence;
    const denied=await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id)],true),0x8004060c);assert.equal(denied.r.u8(),0);denied.r.end();assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.get('messages',message.id).folder,message.folder);
    const other=await c.f.mail.createMailbox({email:'move-other@example.test',owner:'other'}),foreign=await c.f.deliver('Foreign',new Date(),'Body',other.email);
    const partial=await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id),fid(c.f.box,foreign.id)]));assert.equal(partial.r.u8(),1);partial.r.end();assert.equal(c.f.scope.get('messages',message.id).folder,trash.id);assert.equal(c.f.store.forMailbox(other.id).get('messages',foreign.id).folder,foreign.folder);
});
test('Outlook move/copy output continuation rejects unreturned copies and dynamic search sources expose only real links',async t=>{
    const c=await mailboxSession(t),keep=await c.f.deliver('Keep'),outside=await c.f.deliver('Outside'),trash=c.f.scope.list('folders',f=>f.type===4)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_search')).u8(0));await c.rop(0x1c,1,createFolderFields('Copy matching mail',1,2,2));await c.rop(0x30,2,searchFields(equalsString(0x0037001f,'Keep'),[fid(c.f.box,keep.folder)]));
    await c.rop(2,0,new Writer().u8(3).u64(fid(c.f.box,trash.id)).u8(0));
    const fields=moveCopyFields(3,[fid(c.f.box,keep.id),fid(c.f.box,outside.id)],true),op=new Writer().u8(0x33).u8(0).u8(2).bytes(fields.finish()).finish(),frame=10+c.handles.length*4,sequence=c.f.store.sequence;
    const short=ropResponse((await c.call('Execute',executeBody(op,c.handles,frame+10))).body).operations;assert.equal(short.u8(),0xff);assert.equal(short.u16(),frame+11);assert.deepEqual(short.take(short.bytes.length-short.offset),op.subarray(0,7));assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.list('messages').length,2);
    const copied=ropResponse((await c.call('Execute',executeBody(op,c.handles,frame+11))).body).operations;assert.equal(copied.u8(),0x33);assert.equal(copied.u8(),2);assert.equal(copied.u32(),0);assert.equal(copied.u8(),1);copied.end();assert.equal(c.f.scope.list('messages',m=>m.folder===trash.id).length,1);assert.equal(c.f.scope.list('messages',m=>m.subject==='Outside').length,1);
    const malformed=await c.rop(0x33,2,moveCopyFields(3,[fid(c.f.box,keep.id)],2),0x80070057);assert.equal(malformed.r.u8(),0);malformed.r.end();
});

test('Outlook copy metadata and request limits fail before publishing any new message',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Bounded copy'),trash=c.f.scope.list('folders',f=>f.type===4)[0];
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,message.folder)).u8(0));await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,trash.id)).u8(0));
    const properties=Object.fromEntries(Array.from({length:256},(_,i)=>[0x2000+i,{type:3,value:i}]));
    await c.f.scope.transaction('legacy-full-metadata',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),mapiProperties:properties}}]);
    let sequence=c.f.store.sequence;
    const denied=await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id)],true),0x8007000e);assert.equal(denied.r.u8(),0);denied.r.end();assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.list('messages').length,1);
    const op=new Writer().u8(0x33).u8(0).u8(1).u8(2).u16(501).bytes(Buffer.alloc(501*8)).u8(0).u8(0).finish();
    const invalid=new Reader((await c.call('Execute',executeBody(op,c.handles))).body);assert.equal(invalid.u32(),0);assert.equal(invalid.u32(),0x8007000e);assert.equal(c.f.store.sequence,sequence);
    const boundary=await c.rop(0x33,1,moveCopyFields(2,Array(500).fill(123n)));assert.equal(boundary.r.u8(),1);boundary.r.end();assert.equal(c.f.scope.list('messages').length,1);
});

test('Outlook copies preserve effective legacy attachment metadata without activating ignored identity-mismatched values',async t=>{
    const c=await mailboxSession(t),message=await deliverRecipientFixture(c,{attachments:[{filename:'proof.bin',content:Buffer.from('Exact content')}]}),trash=c.f.scope.list('folders',f=>f.type===4)[0];
    const legacy=require('node:crypto').createHash('sha256').update(c.f.box.id+':'+message.id+':0').digest('hex');
    await c.f.scope.transaction('legacy-attachment-values',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),mapiAttachmentProperties:[{identity:legacy,createdAt:new Date().toISOString(),values:{[0x3001]:'Legacy display'}}]}}]);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,message.folder)).u8(0));await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,trash.id)).u8(0));
    const display=async item=>{await c.rop(3,0,openMessageFields(c,item,3));await c.rop(0x22,3,new Writer().u8(4).u8(0).u32(0));const r=(await c.rop(7,4,new Writer().u16(4096).u16(1).u16(1).u32(0x3001001f))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const value=r.string(true);r.end();return value;};
    assert.equal(await display(c.f.scope.get('messages',message.id)),'Legacy display');
    await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id)],true));const first=c.f.scope.list('messages',m=>m.folder===trash.id)[0];assert.equal(await display(first),'Legacy display');
    await c.f.scope.transaction('ignored-attachment-values',s=>[{collection:'messages',id:message.id,value:{...s.get('messages',message.id),mapiAttachmentProperties:[{identity:'mismatched',values:{[0x3001]:'Must stay ignored'}}]}}]);
    assert.equal(await display(c.f.scope.get('messages',message.id)),'proof.bin');
    await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,message.id)],true));const second=c.f.scope.list('messages',m=>m.folder===trash.id&&m.id!==first.id)[0];assert.equal(await display(second),'proof.bin');
});

test('Outlook Contacts share validated Unicode fields with ActiveSync and survive restart without MIME',async t=>{
    const c=await mailboxSession(t),w=require('../server/coremx/wbxml'),folder=c.f.scope.list('folders',f=>f.type===9)[0];
    const address=require('../server/coremx/mapi-contacts').ADDRESS;
    const named=[{nameKind:0,guid:address,lid:0x8083},{nameKind:0,guid:address,lid:0x8005}];
    const ids=await require('../server/coremx/mapi-names').ids(c.f.scope,named,true),email=ids[0]*65536+31,fileAs=ids[1]*65536+31;
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    const fields=[[0x3a06001f,'Zoë'],[0x3a11001f,'Example'],[0x3a16001f,'CoreMX café'],[email,'zoe@example.test'],[fileAs,'Example, Zoë'],[0x1000001f,'Unicode contact — 🌍'],[0x001a001f,'IPM.Contact']];
    const set=(await c.rop(10,1,setProperties(fields))).r;assert.equal(set.u16(),0);set.end();
    await c.save();let item=c.f.scope.list('messages')[0];assert.equal(item.blob,undefined);assert.equal(item.draft,undefined);assert.equal(item.mapiClass,'IPM.Contact');
    const data=await c.f.eas.applicationData(item,{},128*1024,'14.1');
    assert.equal(w.value(data,'Contacts:FirstName'),'Zoë');assert.equal(w.value(data,'Contacts:Email1Address'),'zoe@example.test');
    assert.equal(w.value(w.child(data,'AirSyncBase:Body'),'AirSyncBase:Data'),'Unicode contact — 🌍');
    const initial=await c.f.sync(folder,'0',w.node('AirSync:Supported',w.node('Contacts:FirstName'),w.node('Contacts:CompanyName')));
    const received=await c.f.sync(folder,w.value(initial,'AirSync:SyncKey'));
    const changed=await c.f.sync(folder,w.value(received,'AirSync:SyncKey'),w.node('AirSync:Commands',w.node('AirSync:Change',w.node('AirSync:ServerId',item.id),w.node('AirSync:ApplicationData',w.node('Contacts:FirstName','Alicia')))));
    assert.equal(w.value(w.child(w.child(changed,'AirSync:Responses'),'AirSync:Change'),'AirSync:Status'),'1');
    const get=async(client,input,tag,expected)=>{const r=(await client.rop(7,input,new Writer().u16(8192).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);if(expected===undefined){assert.equal(r.u8(),10);assert.equal(r.u32(),0x8004010f);}else{assert.equal(r.u8(),0);assert.equal(r.string(true),expected);}r.end();};
    // Existing transactions retain their state; a newly opened instance reads
    // the shared edit and managed-field removal with its new version.
    await get(c,1,0x3a06001f,'Zoë');await get(c,1,0x3a16001f,'CoreMX café');
    await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',item.id),2));
    await get(c,2,0x3a06001f,'Alicia');await get(c,2,0x3a16001f,undefined);await get(c,2,email,'zoe@example.test');
    await c.f.restart();const next=await mailboxSession(t,c.f);item=c.f.scope.get('messages',item.id);
    const info=readMessageInfo((await next.rop(3,0,openMessageFields(next,item))).r);assert.equal(info.total,0);assert.equal(info.subject,'Alicia Example');
    await get(next,1,0x001a001f,'IPM.Contact');await get(next,1,0x3a06001f,'Alicia');await get(next,1,email,'zoe@example.test');
    await next.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,folder.id)).u8(0));
    const count=(await next.rop(5,2,new Writer().u8(3).u8(0))).r;assert.equal(count.u32(),1);count.end();
});

test('Outlook Contacts reject wrong-folder classes, invalid shared data and stale writes without publishing mail',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],pim=require('../server/coremx/mapi-contacts');
    await c.draft();const denied=(await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact']]))).r;assert.equal(denied.u16(),1);assert.equal(c.f.scope.list('messages').length,0);
    const [id]=await require('../server/coremx/mapi-names').ids(c.f.scope,[{nameKind:0,guid:pim.ADDRESS,lid:0x8083}],true);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Original'],[id*65536+31,'bad\r\naddress']]));
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80070057);assert.equal(c.f.scope.list('messages').length,0);
    await c.rop(10,1,setProperties([[id*65536+31,'safe@example.test']]));await c.save();
    let item=c.f.scope.list('messages')[0];const stale=await mailboxSession(t,c.f);
    await stale.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(1).u64(fid(c.f.box,item.id)));
    await stale.rop(10,1,setProperties([[0x3a06001f,'Stale']]));
    await c.f.scope.transaction('external-contact-edit',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),applicationData:[require('../server/coremx/wbxml').node('Contacts:FirstName','Current')]}}]);
    const sequence=c.f.store.sequence;await stale.rop(12,0,new Writer().u8(1).u8(2),0x80040109);assert.equal(c.f.store.sequence,sequence);
    assert.equal(require('../server/coremx/wbxml').value(require('../server/coremx/wbxml').node('AirSync:ApplicationData',c.f.scope.get('messages',item.id).applicationData),'Contacts:FirstName'),'Current');
    assert.equal(c.f.scope.list('outbox').length,0);assert.equal(c.f.scope.list('messages').length,1);
});

test('Outlook Contacts retain native RTF and share its Unicode notes without replaying stale bodies',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],rtf=require('../server/coremx/mapi-rtf'),w=require('../server/coremx/wbxml');
    const text='CoreMX native contact proof: café — Zoë 🌍.',compressed=rtf.fromText(text);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    const properties=(await c.rop(10,1,setProperties([[0x10090102,compressed],[0x3a06001f,'Zoë'],[0x001a001f,'IPM.Contact']]))).r;assert.equal(properties.u16(),0);properties.end();await c.save();
    let item=c.f.scope.list('messages')[0];assert.equal(w.value(w.child(w.node('AirSync:ApplicationData',item.applicationData),'AirSyncBase:Body'),'AirSyncBase:Data'),text);
    assert.deepEqual(await binaryProperty(c,1,0x10090102),compressed);
    await c.rop(0x69,1,ftFields(0x69,[0x001a001f,0x1000001f,0x10090102],1));const events=ftEvents(await ftAll(c));
    assert.equal(events.find(e=>e.tag===0x001a001f).value,'IPM.Contact');assert.equal(events.find(e=>e.tag===0x1000001f).value,text);assert.deepEqual(events.find(e=>e.tag===0x10090102).value,compressed);
    await c.f.scope.transaction('shared-contact-notes',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),applicationData:[w.node('Contacts:FirstName','Zoë'),w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','1'),w.node('AirSyncBase:Data','Changed on mobile — café'))]}}]);
    assert.equal(rtf.toText(await binaryProperty(c,1,0x10090102)),text);
    await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',item.id),2));
    assert.equal(rtf.toText(await binaryProperty(c,2,0x10090102)),'Changed on mobile — café');
    await c.f.restart();const next=await mailboxSession(t,c.f);item=c.f.scope.get('messages',item.id);await next.rop(3,0,openMessageFields(next,item));
    assert.equal(rtf.toText(await binaryProperty(next,1,0x10090102)),'Changed on mobile — café');
    assert.equal(c.f.scope.list('outbox').length,0);assert.equal(item.blob,undefined);
});

test('Outlook shared contacts retain their class and notes through move, copy and recoverable deletion',async t=>{
    const c=await mailboxSession(t),w=require('../server/coremx/wbxml'),contacts=c.f.scope.list('folders',f=>f.type===9)[0],trash=c.f.scope.list('folders',f=>f.type===4)[0];
    const id=require('node:crypto').randomUUID();
    await c.f.scope.transaction('legacy-shared-contact',()=>[{collection:'messages',id,value:{mailbox:c.f.box.id,folder:contacts.id,size:0,date:new Date().toISOString(),applicationData:[w.node('Contacts:FirstName','Zoë'),w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','1'),w.node('AirSyncBase:Data','Keep café — 🌍'))]}}]);
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,contacts.id)).u8(0));await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,trash.id)).u8(0));
    assert.equal((await c.rop(0x33,1,moveCopyFields(2,[fid(c.f.box,id)],false))).r.u8(),0);
    const moved=c.f.scope.get('messages',id);assert.equal(moved.folder,trash.id);assert.equal(moved.mapiClass,'IPM.Contact');
    await c.rop(3,0,openMessageFields(c,moved,3));assert.equal(require('../server/coremx/mapi-rtf').toText(await binaryProperty(c,3,0x10090102)),'Keep café — 🌍');
    assert.equal((await c.rop(0x33,2,moveCopyFields(1,[fid(c.f.box,id)],true))).r.u8(),0);
    const copy=c.f.scope.list('messages',m=>m.id!==id)[0];assert.equal(copy.folder,contacts.id);assert.equal(copy.mapiClass,'IPM.Contact');assert.deepEqual(copy.applicationData,moved.applicationData);
    assert.equal((await c.rop(0x1e,2,deleteMessageFields([fid(c.f.box,id)],1))).r.u8(),0);assert.equal(c.f.scope.get('messages',id),null);
    await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,trash.id)).u8(4).u64(fid(c.f.box,id)));
    assert.equal(require('../server/coremx/mapi-rtf').toText(await binaryProperty(next,1,0x10090102)),'Keep café — 🌍');assert.ok(c.f.scope.get('messages',copy.id));assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook People rows read contact sensitivity without attempting a transport MIME parse',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0];
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[0x00360003,2]]));await c.save();
    await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(5,2,new Writer().u8(3).u8(0));
    await c.rop(0x12,3,new Writer().u8(0).u16(3).u32(0x001a001f).u32(0x00360003).u32(0x0e1d001f));
    const rows=(await c.rop(0x15,3,new Writer().u8(0).u8(1).u16(100))).r;assert.equal(rows.u8(),2);assert.equal(rows.u16(),1);assert.equal(rows.u8(),1);
    assert.equal(rows.u8(),0);assert.equal(rows.string(true),'IPM.Contact');assert.equal(rows.u8(),0);assert.equal(rows.u32(),2);assert.equal(rows.u8(),0);assert.equal(rows.string(true),'Zoë');rows.end();
});

test('webmail contact edits preserve native notes and filing fields and exclude contacts moved to Deleted Items',async t=>{
    const c=await mailboxSession(t),w=require('../server/coremx/wbxml'),folder=c.f.scope.list('folders',f=>f.type===9)[0],trash=c.f.scope.list('folders',f=>f.type===4)[0],web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    const [fileId]=await require('../server/coremx/mapi-names').ids(c.f.scope,[{nameKind:0,guid:require('../server/coremx/mapi-contacts').ADDRESS,lid:0x8005}],true);
    await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[fileId*65536+31,'Keep native filing'],[0x10090102,require('../server/coremx/mapi-rtf').fromText('Keep native notes — 🌍')]]));await c.save();
    let item=c.f.scope.list('messages')[0];
    await web.contacts({action:'save',id:item.id,revision:item.revision,firstName:'Zoë',company:'Shared café edit',email:'zoe@example.test'});
    item=c.f.scope.get('messages',item.id);const data=w.node('AirSync:ApplicationData',item.applicationData);
    assert.equal(w.value(data,'Contacts:FileAs'),'Keep native filing');assert.equal(w.value(w.child(data,'AirSyncBase:Body'),'AirSyncBase:Data'),'Keep native notes — 🌍');
    assert.equal(require('../server/coremx/mapi-rtf').toText(await binaryProperty(c,1,0x10090102)),'Keep native notes — 🌍');
    await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(2,0,new Writer().u8(3).u64(fid(c.f.box,trash.id)).u8(0));
    assert.equal((await c.rop(0x33,2,moveCopyFields(3,[fid(c.f.box,item.id)],false))).r.u8(),0);assert.equal((await web.contacts({})).items.length,0);
    await assert.rejects(web.contacts({action:'save',id:item.id,revision:c.f.scope.get('messages',item.id).revision,firstName:'Do not resurrect'}),/Contact changed/);
    assert.equal(c.f.scope.get('messages',item.id).folder,trash.id);assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook contact reopen advertises its persisted named properties and coherent native RTF',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],get=require('../server/coremx/mapi-rops').property;
    const [email]=await require('../server/coremx/mapi-names').ids(c.f.scope,[{nameKind:0,guid:require('../server/coremx/mapi-contacts').ADDRESS,lid:0x8083}],true);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[email*65536+31,'zoe@example.test'],[0x10090102,require('../server/coremx/mapi-rtf').fromText('Native notes — 🌍')]]));await c.save();
    const item=c.f.scope.list('messages')[0],object={type:'message',id:item.id};
    assert.equal(await get(c.f.mail,c.f.box,object,0x0e1f000b),true);assert.equal(await get(c.f.mail,c.f.box,object,0x10160003),2);
    await c.f.restart();const next=await mailboxSession(t,c.f);const opened=(await next.rop(3,0,openMessageFields(next,c.f.scope.get('messages',item.id)))).r;
    assert.equal(opened.u8(),1,'Persisted canonical named email is advertised on OpenMessage');
    assert.equal(await get(c.f.mail,c.f.box,object,0x0e1f000b),true);assert.equal(await get(c.f.mail,c.f.box,object,0x10160003),2);
});

test('native contact notifications invalidate the object while retaining canonical field tracking for views',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],w=require('../server/coremx/wbxml');
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[0x3a16001f,'Original']]));await c.save();
    let item=c.f.scope.list('messages')[0];await c.rop(0x29,0,new Writer().u8(2).u16(16).u8(0).u64(fid(c.f.box,item.folder)).u64(fid(c.f.box,item.id)));
    await new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).contacts({action:'save',id:item.id,revision:item.revision,firstName:'Zoë',company:'Shared edit'});
    const invalidated=async()=>{const r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;assert.equal(r.u8(),0x2a);r.u32();r.u8();assert.equal(r.u16(),0x8010);r.u64();r.u64();assert.equal(r.u16(),0);r.end();};
    await invalidated();const contacts=require('../server/coremx/mapi-contacts');let current=c.f.scope.get('messages',item.id),changed=new Set(contacts.changedTags(c.f.scope,item,current));
    assert.ok(changed.has(0x3a16001f));assert.ok(!changed.has(0x10090102));item=current;
    await c.f.scope.transaction('mobile-contact-note-notification',s=>{const current=s.get('messages',item.id);return [{collection:'messages',id:item.id,value:{...current,applicationData:[...current.applicationData,w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','1'),w.node('AirSyncBase:Data','Mobile notes — 🌍'))]}}];});
    await invalidated();changed=new Set(contacts.changedTags(c.f.scope,item,c.f.scope.get('messages',item.id)));for(const tag of [0x1000001f,0x10090102,0x0e1f000b,0x10160003])assert.ok(changed.has(tag));
});

test('shared contact edits publish a native TableRowModified using the actual columns and sorted predecessor',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],w=require('../server/coremx/wbxml'),id=require('node:crypto').randomUUID(),prior=require('node:crypto').randomUUID();
    await c.f.scope.transaction('contacts-for-row-notify',()=>[prior,id].map((key,i)=>({collection:'messages',id:key,value:{mailbox:c.f.box.id,folder:folder.id,size:0,date:new Date().toISOString(),applicationData:[w.node('Contacts:FirstName',i?'Zoë':'Alice'),w.node('Contacts:CompanyName','Original')]}})));
    await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(0));
    await c.rop(0x12,2,new Writer().u8(0).u16(3).u32(0x674a0014).u32(0x3a06001f).u32(0x3a16001f));
    await c.rop(0x13,2,new Writer().u8(0).u16(1).u16(0).u16(0).u32(0x3a06001f).u8(0));
    const item=c.f.scope.get('messages',id);await new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth).contacts({action:'save',id,revision:item.revision,firstName:'Zoë',company:'Shared café — 🌍'});
    await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
    const r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;
    assert.equal(r.u8(),0x2a);assert.equal(r.u32(),c.handles[2]);assert.equal(r.u8(),0);assert.equal(r.u16(),0x8100);assert.equal(r.u16(),5);
    assert.equal(r.u64(),fid(c.f.box,folder.id));assert.equal(r.u64(),fid(c.f.box,id));assert.equal(r.u32(),0);assert.equal(r.u64(),fid(c.f.box,folder.id));assert.equal(r.u64(),fid(c.f.box,prior));assert.equal(r.u32(),0);
    const row=new Reader(r.take(r.u16()));assert.equal(row.u8(),1);assert.equal(row.u8(),0);assert.equal(row.u64(),fid(c.f.box,id));assert.equal(row.u8(),0);assert.equal(row.string(true),'Zoë');assert.equal(row.u8(),0);assert.equal(row.string(true),'Shared café — 🌍');row.end();r.end();
});

test('in-flight native contact notifications respect changed columns and released table handles',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],rops=require('../server/coremx/mapi-rops'),web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë']]));await c.save();
    const id=c.f.scope.list('messages')[0].id;await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(5,1,new Writer().u8(2).u8(0));
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x3a16001f));
    const original=rops.contactNotification;let enter,release;
    const blocked=()=>{let resolveEntered,resolveGate;const entered=new Promise(resolve=>resolveEntered=resolve),gate=new Promise(resolve=>resolveGate=resolve);enter=resolveEntered;release=resolveGate;return {entered,gate};};
    let block=blocked();rops.contactNotification=async(...args)=>{enter();await block.gate;return original(...args);};
    t.after(()=>{rops.contactNotification=original;release?.();});
    const edit=async company=>{const item=c.f.scope.get('messages',id);await web.contacts({action:'save',id,revision:item.revision,firstName:'Zoë',company});};
    await edit('Before schema change');await block.entered;
    await c.rop(0x12,2,new Writer().u8(0).u16(1).u32(0x3a06001f));release();await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
    let r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;assert.equal(r.u8(),0x2a);assert.equal(r.u32(),c.handles[2]);r.u8();assert.equal(r.u16(),0x8100);assert.equal(r.u16(),1);r.end();
    block=blocked();await edit('After release');await block.entered;await c.rop(1,2);release();await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
    r=ropResponse((await c.call('Execute',executeBody(Buffer.alloc(0),c.handles))).body).operations;r.end();assert.equal(c.f.scope.get('messages',id).applicationData.find(n=>n.name==='Contacts:CompanyName').children[0],'After release');
});

test('native contact RTF retains its codepage metadata while HTML conversion validates and normalizes bytes',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],get=require('../server/coremx/mapi-rops').property,rtf=require('../server/coremx/mapi-rtf');
    for(const codepage of [0,20127,1251,28591]) {
        await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
        const r=(await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3fde0003,codepage],[0x3a06001f,'Zoë'],[0x10090102,rtf.fromText('RTF café — 🌍')]]))).r;assert.equal(r.u16(),0);r.end();await c.save();
        const item=c.f.scope.list('messages').at(-1);assert.equal(await get(c.f.mail,c.f.box,{type:'message',id:item.id},0x3fde0003),codepage);assert.equal(rtf.toText(await binaryProperty(c,1,0x10090102)),'RTF café — 🌍');
    }
    for(const [cp,bytes,expected]of [[1252,require('../server/coremx/mapi-binary').ansi('<p>café — Zoë</p>'),'<p>café — Zoë</p>'],[65001,Buffer.from('<p>🌍</p>'),'<p>🌍</p>']]) {
        await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3fde0003,cp],[0x10130102,bytes]]));await c.save();
        const item=c.f.scope.list('messages').at(-1);assert.equal(await get(c.f.mail,c.f.box,{type:'message',id:item.id},0x3fde0003),65001);assert.deepEqual(await binaryProperty(c,1,0x10130102),Buffer.from(expected));
    }
    for(const [cp,bytes,code]of [[0,Buffer.from('<p>Unsupported encoding</p>'),0x8004011e],[65001,Buffer.from([255]),0x80070057],[20127,Buffer.from([233]),0x80070057]]) {
        await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3fde0003,cp],[0x10130102,bytes]]));
        const sequence=c.f.store.sequence;await c.rop(12,0,new Writer().u8(1).u8(2),code);assert.equal(c.f.store.sequence,sequence);
    }
});

test('separate Outlook contact handles keep content and change keys in the same transaction snapshot',async t=>{
    const c=await mailboxSession(t),folder=c.f.scope.list('folders',f=>f.type===9)[0],web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[0x3a16001f,'Before']]));await c.save();
    const item=c.f.scope.list('messages')[0],oldKey=await binaryProperty(c,1,0x65e20102);
    const text=async(handle,tag)=>{const r=(await c.rop(7,handle,new Writer().u16(8192).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const value=r.string(true);r.end();return value;};
    await web.contacts({action:'save',id:item.id,revision:item.revision,firstName:'Zoë',company:'After'});
    assert.deepEqual(await binaryProperty(c,1,0x65e20102),oldKey,'An older handle must not advertise the new version over its old cached values');
    assert.equal(await text(1,0x3a16001f),'Before');
    await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',item.id),2));assert.equal(await text(2,0x3a16001f),'After');assert.notDeepEqual(await binaryProperty(c,2,0x65e20102),oldKey);
    await c.rop(10,1,setProperties([[0x3a16001f,'Staged old transaction']]));assert.equal(await text(1,0x3a16001f),'Staged old transaction');assert.equal(await text(2,0x3a16001f),'After');
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);assert.equal(c.f.scope.get('messages',item.id).applicationData.find(n=>n.name==='Contacts:CompanyName').children[0],'After');
});

test('an opened Outlook mail handle does not advance its change key after an external flag edit',async t=>{
    const c=await mailboxSession(t),message=await c.f.deliver('Consistent transaction'),web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    await c.rop(3,0,openMessageFields(c,message,1));const key=await binaryProperty(c,1,0x65e20102);
    await web.mutate({ids:[message.id],action:'star',value:true});assert.deepEqual(await binaryProperty(c,1,0x65e20102),key);
    await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',message.id),2));assert.notDeepEqual(await binaryProperty(c,2,0x65e20102),key);
    const r=(await c.rop(7,2,new Writer().u16(8192).u16(1).u16(1).u32(0x10900003))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);assert.equal(r.u32(),2);r.end();
});


test('Outlook Contacts share canonical Unicode categories with ActiveSync and clear without stale metadata',async t=>{
    const c=await mailboxSession(t),w=require('../server/coremx/wbxml'),names=require('../server/coremx/mapi-names'),rops=require('../server/coremx/mapi-rops');
    const folder=c.f.scope.list('folders',f=>f.type===9)[0];
    const [id]=await names.ids(c.f.scope,[{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}],true),tag=id*65536+0x101f;
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
    const categories=['Work','Résumé — 🌍'];
    const set=(await c.rop(10,1,setProperties([[tag,categories],[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë'],[0x1000001f,'Keep exact notes']]))).r;assert.equal(set.u16(),0);set.end();await c.save();
    const original=c.f.scope.list('messages')[0],shared=()=>w.node('AirSync:ApplicationData',c.f.scope.get('messages',original.id).applicationData);
    assert.deepEqual(w.children(w.child(shared(),'Contacts:Categories'),'Contacts:Category').map(node=>w.value(node)),categories);
    const web=new(require('../server/coremx/webmail').Webmail)(c.f.mail,c.f.auth);
    assert.deepEqual((await web.contacts({})).items[0].categories,categories);
    assert.equal(c.f.scope.get('messages',original.id).categories,undefined);assert.equal(c.f.scope.get('messages',original.id).blob,undefined);
    const read=async(client,input)=>{const r=(await client.rop(7,input,new Writer().u16(4096).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const values=Array.from({length:r.u32()},()=>r.string(true));r.end();return values;};
    assert.deepEqual(await read(c,1),categories);
    const initial=await c.f.sync(folder,'0',w.node('AirSync:Supported',w.node('Contacts:Categories'))),received=await c.f.sync(folder,w.value(initial,'AirSync:SyncKey'));
    const changed=await c.f.sync(folder,w.value(received,'AirSync:SyncKey'),w.node('AirSync:Commands',w.node('AirSync:Change',w.node('AirSync:ServerId',original.id),w.node('AirSync:ApplicationData',w.node('Contacts:Categories',w.node('Contacts:Category','Mobile café')),w.child(shared(),'AirSyncBase:Body')))));
    assert.equal(w.value(w.child(w.child(changed,'AirSync:Responses'),'AirSync:Change'),'AirSync:Status'),'1');
    assert.deepEqual(await read(c,1),categories,'Old transaction remains coherent');
    const latest=c.f.scope.get('messages',original.id);await c.rop(3,0,new Writer().u8(2).u16(1252).u64(fid(c.f.box,folder.id)).u8(1).u64(fid(c.f.box,latest.id)));assert.deepEqual(await read(c,2),['Mobile café']);
    assert.ok(require('../server/coremx/mapi-contacts').changedTags(c.f.scope,{...original,recordId:original.id},{...latest,recordId:latest.id}).includes(tag));
    assert.ok((await rops.property(c.f.mail,c.f.box,{type:'message',id:original.id},tag)).includes('Mobile café'));
    const removed=(await c.rop(0x0b,2,new Writer().u16(1).u32(tag))).r;assert.equal(removed.u16(),0);removed.end();await c.rop(12,0,new Writer().u8(2).u8(2));
    assert.equal(w.child(shared(),'Contacts:Categories'),undefined);assert.equal(w.value(w.child(shared(),'AirSyncBase:Body'),'AirSyncBase:Data'),'Keep exact notes');
    assert.deepEqual((await web.contacts({})).items[0].categories,[]);
    await c.f.store.checkpoint();await c.f.restart();const next=await mailboxSession(t,c.f);await next.rop(3,0,openMessageFields(next,c.f.scope.get('messages',original.id)));assert.deepEqual(await read(next,1),[]);
    assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook Contacts reject excessive or wrong-type categories and never revive stale generic keywords',async t=>{
    const c=await mailboxSession(t),w=require('../server/coremx/wbxml'),names=require('../server/coremx/mapi-names'),rops=require('../server/coremx/mapi-rops');
    const folder=c.f.scope.list('folders',f=>f.type===9)[0],[id]=await names.ids(c.f.scope,[{nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'}],true),tag=id*65536+0x101f;
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë']]));await c.save();
    for(const [badTag,value]of [[id*65536+31,'Wrong type'],[tag,Array(21).fill('Excess')],[tag,['x'.repeat(65)]]]){const r=(await c.rop(10,1,setProperties([[badTag,value]]))).r;assert.equal(r.u16(),1);}
    const item=c.f.scope.list('messages')[0];await c.f.scope.transaction('legacy-keywords',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),mapiProperties:{[id]:{type:0x101f,encoding:'multi',value:[{type:31,value:'Stale native'}]}},applicationData:item.applicationData.concat(w.node('Contacts:Categories',w.node('Contacts:Category','Canonical')))}}]);
    assert.deepEqual(await rops.property(c.f.mail,c.f.box,{type:'message',id:item.id},tag),['Canonical']);
    await c.f.scope.transaction('mobile-clears-categories',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),applicationData:item.applicationData}}]);
    assert.deepEqual(await rops.property(c.f.mail,c.f.box,{type:'message',id:item.id},tag),[]);
});


test('Outlook message creation times exist before save and remain durable across mail and Contact edits',async t=>{
    let c=await mailboxSession(t);const filetime=date=>(BigInt(Date.parse(date))+11644473600000n)*10000n;
    const get=async(input,tag)=>{const r=(await c.rop(7,input,new Writer().u16(4096).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0,'Required creation timestamp');const time=r.u64();r.end();return time;};
    const rootCreated=box=>require('../server/coremx/mapi-rops').property(c.f.mail,box,{type:'folder',id:'mapi_root'},0x30070040);
    const virtualCreated=await rootCreated(c.f.store.get('mailboxes',c.f.box.id));
    await new Promise(resolve=>setTimeout(resolve,5));
    await c.f.store.transaction('creation-quota-update',store=>[{collection:'mailboxes',id:c.f.box.id,value:{...store.get('mailboxes',c.f.box.id),quotaBytes:c.f.box.quotaBytes+1}}]);
    assert.equal(await rootCreated(c.f.store.get('mailboxes',c.f.box.id)),virtualCreated,'Virtual folder creation must not follow mailbox quota changes');
    for(const type of [3,9]) {
        const folder=c.f.scope.list('folders',f=>f.type===type)[0];await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
        const created=await get(1,0x30070040);assert.equal(await get(1,0x30080040),created);
        await c.rop(10,1,setProperties(type===9?[[0x001a001f,'IPM.Contact'],[0x3a06001f,'Zoë']]:[[0x0037001f,'Creation timestamp proof']]));await c.save();
        const item=c.f.scope.list('messages',m=>m.folder===folder.id)[0],original=c.f.scope.get('messages',item.id);assert.equal(filetime(original.mapiCreatedAt),created);assert.equal(await get(1,0x30070040),created);
        assert.equal((await c.rop(10,1,setProperties([[0x30070040,1n]]))).r.u16(),1);
        await c.rop(0x4d,1,ftFields(0x4d));assert.equal(ftEvents(await ftAll(c)).find(p=>p.tag===0x30070040).value,created);
        await c.f.scope.transaction('external-creation-proof-'+type,current=>[{collection:'messages',id:item.id,value:{...current.get('messages',item.id),date:'2000-01-01T00:00:00.000Z',subject:'External edit'}}]);
        assert.equal(filetime(c.f.scope.get('messages',item.id).mapiCreatedAt),created);
        await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',item.id)));assert.equal(await get(1,0x30070040),created);
        await c.f.store.checkpoint();await c.f.restart();assert.equal(filetime(c.f.scope.get('messages',item.id).mapiCreatedAt),created);c=await mailboxSession(t,c.f);
    }
    const inbox=c.f.scope.list('folders',f=>f.type===2)[0];await associatedMessage(c,inbox);const before=Date.now(),beforeSave=await get(2,0x30070040);
    assert.equal(await get(2,0x30080040),beforeSave);assert.equal((await c.rop(0x0a,2,setProperties([[0x30070040,1n]]))).r.u16(),1);
    await c.rop(12,0,new Writer().u8(2).u8(2));const associated=c.f.scope.list('mapiAssociatedMessages')[0];assert.ok(Date.parse(associated.mapiCreatedAt)<=before);assert.equal(filetime(associated.mapiCreatedAt),beforeSave);assert.equal(await get(2,0x30070040),beforeSave);
});

test('MAPI creation timestamps retain legacy boundaries without generating false content changes',()=>{
    const tracking=require('../server/coremx/mapi-change-tracking'),base={kind:'messages',mailbox:'box',recordId:'item',subject:'Keep',recordedAt:'2026-01-01T00:00:00.000Z',revision:1,mapiChangeId:1000,mapiReadChangeId:1000,mapiModifiedAt:'2026-01-01T00:00:00.000Z'};
    const record={sequence:2,at:'2026-02-01T00:00:00.000Z'};
    const migrated=tracking.project({...base,read:true},base,record,0,'mailbox_box');assert.equal(migrated.mapiCreatedAt,base.recordedAt);assert.equal(migrated.mapiChangeId,base.mapiChangeId);assert.equal(migrated.mapiModifiedAt,base.mapiModifiedAt);
    const changed=tracking.project({...migrated,subject:'Changed',mapiCreatedAt:'2099-01-01T00:00:00.000Z'},migrated,{sequence:3,at:'2026-03-01T00:00:00.000Z'},0,'mailbox_box');assert.equal(changed.mapiCreatedAt,base.recordedAt);assert.equal(changed.mapiChangeId,3000);
    const readLater={...base,recordedAt:'2026-01-02T00:00:00.000Z'};
    assert.equal(tracking.createdAt(readLater),base.mapiModifiedAt);assert.equal(tracking.project(readLater,readLater,record,0,'mailbox_box').mapiCreatedAt,base.mapiModifiedAt);
});


test('unsupported Outlook item classes cannot acknowledge their staged data as ordinary transport mail',async t=>{
    const c=await mailboxSession(t);
    await c.draft();const set=(await c.rop(10,1,setProperties([[0x0037001f,'Unsupported item must stay private'],[0x1000001f,'Exact staged body'],[0x001a001f,'IPM.UnsupportedFixture']]))).r;assert.equal(set.u16(),1);
    await c.rop(0x32,1,new Writer().u8(0),0x80040102);assert.equal(c.f.scope.list('messages').length,0);
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);await c.rop(12,0,new Writer().u8(1).u8(6),0x80040102);
    assert.equal(c.f.scope.list('messages').length,0);assert.equal(c.f.scope.list('outbox').length,0);
    // An explicit supported class can recover the same staged object.
    assert.equal((await c.rop(10,1,setProperties([[0x001a001f,'IPM.Note']]))).r.u16(),0);await c.save();
    const item=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.equal(parsed.subject,'Unsupported item must stay private');assert.equal(parsed.text.trim(),'Exact staged body');
    const contactFolder=c.f.scope.list('folders',f=>f.type===9)[0];
    await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,contactFolder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact'],[0x3a06001f,'Original']]));await c.save();
    const contact=c.f.scope.list('messages',m=>m.folder===contactFolder.id)[0];assert.equal((await c.rop(10,1,setProperties([[0x001a001f,'IPM.UnsupportedFixture'],[0x3a06001f,'Staged']]))).r.u16(),1);
    await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);assert.deepEqual(c.f.scope.get('messages',contact.id),contact);
    await c.rop(10,1,setProperties([[0x001a001f,'IPM.Contact']]));await c.save();assert.equal(c.f.scope.get('messages',contact.id).subject,'Staged');
});

test('Outlook appointments share canonical Calendar data, native RTF and stable identity across ActiveSync and restart',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),w=require('../server/coremx/wbxml');
 const folder=c.f.scope.list('folders',f=>f.type===8)[0],names=require('../server/coremx/mapi-names');
 const requested=[[cal.APPOINTMENT,0x820d,64],[cal.APPOINTMENT,0x820e,64],[cal.APPOINTMENT,0x8208,31],[cal.APPOINTMENT,0x8205,3],
  [cal.COMMON,0x8503,11],[cal.COMMON,0x8501,3],[cal.MEETING,3,258],[cal.MEETING,0x23,258]];
 const ids=await names.ids(c.f.scope,requested.map(([guid,lid])=>({nameKind:0,guid,lid})),true),tags=ids.map((id,i)=>id*65536+requested[i][2]);
 const ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n,start='2026-11-17T14:00:00.000Z',end='2026-11-17T15:00:00.000Z';
 const text='CoreMX appointment café — Zoë 🌍.\n',compressed=require('../server/coremx/mapi-rtf').fromText(text),goid=require('../server/coremx/mapi-calendar-binary').makeGlobalId('native-appointment-proof');
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 const fields=[[tags[0],ft(start)],[tags[1],ft(end)],[tags[2],'CoreMX Lab London'],[tags[3],2],[tags[4],true],[tags[5],15],[tags[6],goid],[tags[7],goid],
  [0x0037001f,'Native appointment café'],[0x10090102,compressed],[0x001a001f,'IPM.Appointment']];
 assert.equal((await c.rop(10,1,setProperties(fields))).r.u16(),0);await c.save();
 let item=c.f.scope.list('messages')[0];assert.equal(item.mapiClass,'IPM.Appointment');assert.equal(item.blob,undefined);assert.equal(item.draft,undefined);
 assert.equal(item.calendar.start,start);assert.equal(item.calendar.end,end);assert.equal(item.calendar.location,'CoreMX Lab London');assert.equal(item.calendar.body,text);
 assert.equal(item.calendar.reminder,15);assert.equal(c.f.scope.list('outbox').length,0);
 const app=await c.f.eas.applicationData(item,{},128*1024,'14.1');assert.equal(w.value(app,'Calendar:Subject'),'Native appointment café');assert.equal(w.value(w.child(app,'AirSyncBase:Body'),'AirSyncBase:Data'),text);
 const read=async(client,input,tag)=>{const r=(await client.rop(7,input,new Writer().u16(65535).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const out=require('../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return out;};
 assert.deepEqual(await read(c,1,0x10090102),compressed);assert.deepEqual(await read(c,1,tags[6]),goid);
 const uid=item.calendar.uid,id=item.id;
 const initial=await c.f.sync(folder,'0'),received=await c.f.sync(folder,w.value(initial,'AirSync:SyncKey'));
 const changed=await c.f.sync(folder,w.value(received,'AirSync:SyncKey'),w.node('AirSync:Commands',w.node('AirSync:Change',w.node('AirSync:ServerId',id),w.node('AirSync:ApplicationData',w.node('Calendar:Subject','Shared updated appointment'),w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','1'),w.node('AirSyncBase:Data','Shared updated notes — 🌍'))))));
 assert.equal(w.value(w.child(w.child(changed,'AirSync:Responses'),'AirSync:Change'),'AirSync:Status'),'1');
 await c.rop(3,0,openMessageFields(c,c.f.scope.get('messages',id),2));assert.equal(await read(c,2,0x0037001f),'Shared updated appointment');
 assert.equal(await read(c,2,0x1000001f),'Shared updated notes — 🌍');assert.equal(require('../server/coremx/mapi-rtf').toText(await read(c,2,0x10090102)),'Shared updated notes — 🌍');
 assert.deepEqual(await read(c,2,tags[6]),goid);assert.equal(c.f.scope.get('messages',id).calendar.uid,uid);
 const shared=c.f.scope.get('messages',id);await c.f.mail.calendar.save(c.f.auth,{id,revision:shared.revision,subject:'Web updated appointment',body:'Web notes café — 🌍'});
 item=c.f.scope.get('messages',id);assert.equal(item.mapiClass,'IPM.Appointment');assert.ok(item.mapiProperties);assert.equal(item.calendar.uid,uid);
 await c.rop(3,0,openMessageFields(c,item,2));assert.deepEqual(await read(c,2,tags[6]),goid);assert.equal(require('../server/coremx/mapi-rtf').toText(await read(c,2,0x10090102)),'Web notes café — 🌍');

 await c.f.restart();const next=await mailboxSession(t,c.f);item=c.f.scope.get('messages',id);await next.rop(3,0,openMessageFields(next,item));
 assert.equal(await read(next,1,tags[0]),ft(start));assert.equal(await read(next,1,0x0037001f),'Web updated appointment');assert.deepEqual(await read(next,1,tags[6]),goid);
 const trash=c.f.scope.list('folders',f=>f.type===4)[0];
 await next.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,folder.id)).u8(0));await next.rop(2,0,new Writer().u8(3).u64(fid(c.f.box,trash.id)).u8(0));
 assert.equal((await next.rop(0x33,2,moveCopyFields(3,[fid(c.f.box,id)],false))).r.u8(),0);
 assert.equal(c.f.mail.calendar.list(c.f.auth,'2026-11-16T00:00:00Z','2026-11-19T00:00:00Z').length,0);
 item=c.f.scope.get('messages',id);assert.equal(item.mapiClass,'IPM.Appointment');assert.equal(item.calendar.uid,uid);
 await assert.rejects(c.f.mail.calendar.save(c.f.auth,{id,revision:item.revision,subject:'Must not resurrect'}));
 assert.equal((await next.rop(0x33,3,moveCopyFields(2,[fid(c.f.box,id)],false))).r.u8(),0);
 assert.equal(c.f.mail.calendar.list(c.f.auth,'2026-11-16T00:00:00Z','2026-11-19T00:00:00Z').length,1);

});

test('Outlook calendar rejects incomplete, unsupported and stale saves before any partial event is acknowledged',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),names=require('../server/coremx/mapi-names'),folder=c.f.scope.list('folders',f=>f.type===8)[0];
 const ids=await names.ids(c.f.scope,[0x820d,0x820e,0x8223,0x8217].map(lid=>({nameKind:0,guid:cal.APPOINTMENT,lid})),true),tags=ids.map((id,i)=>id*65536+[64,64,11,3][i]);
 await c.draft();assert.equal((await c.rop(10,1,setProperties([[0x001a001f,'IPM.Appointment']]))).r.u16(),1);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 await c.rop(10,1,setProperties([[0x001a001f,'IPM.Appointment'],[0x0037001f,'Must not be partial']]));await c.rop(12,0,new Writer().u8(1).u8(2),0x80070057);
 const ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n;
 await c.rop(10,1,setProperties([[tags[0],ft('2026-11-17T14:00:00Z')],[tags[1],ft('2026-11-17T15:00:00Z')]]));
 assert.equal((await c.rop(10,1,setProperties([[tags[2],true]]))).r.u16(),0);await c.rop(12,0,new Writer().u8(1).u8(6),0x80070057);assert.equal(c.f.scope.list('messages').length,0);
 await c.rop(10,1,setProperties([[tags[2],false]]));assert.equal((await c.rop(10,1,setProperties([[tags[3],1]]))).r.u16(),1);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);
 await c.rop(10,1,setProperties([[tags[3],0]]));await c.save();let item=c.f.scope.list('messages')[0];
 await c.rop(10,1,setProperties([[0x0037001f,'Stale must not win']]));
 await c.f.scope.transaction('external-calendar-edit',s=>[{collection:'messages',id:item.id,value:{...s.get('messages',item.id),calendar:{...item.calendar,subject:'Current shared event'}}}]);
 const sequence=c.f.store.sequence;await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.get('messages',item.id).calendar.subject,'Current shared event');assert.equal(c.f.scope.list('outbox').length,0);
});

test('a rolled-back Outlook class batch cannot leave default mail eligible for SaveChanges',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),folder=c.f.scope.list('folders',f=>f.type===8)[0];
 const [zone]=await require('../server/coremx/mapi-names').ids(c.f.scope,[{nameKind:0,guid:cal.APPOINTMENT,lid:0x825e}],true);
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 await c.rop(10,1,setProperties([[zone*65536+258,Buffer.from([1,2,3])],[0x001a001f,'IPM.Appointment']]),0x80070057);
 await c.rop(10,1,setProperties([[0x0037001f,'Later subject cannot authorize the failed batch']]));
 await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);await c.rop(12,0,new Writer().u8(1).u8(6),0x80040102);
 assert.equal(c.f.scope.list('messages').length,0);assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook calendar HTML streams retain formatting and share Unicode text without stale markup after edits',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),folder=c.f.scope.list('folders',f=>f.type===8)[0],w=require('../server/coremx/wbxml');
 const ids=await require('../server/coremx/mapi-names').ids(c.f.scope,[0x820d,0x820e].map(lid=>({nameKind:0,guid:cal.APPOINTMENT,lid})),true);
 const ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n;
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 const html='<html><body><p>CoreMX <b>café — Zoë 🌍</b>.</p></body></html>',bytes=Buffer.from(html);
 // Outlook streams its default HTML notes before it sends the item class.
 await c.rop(0x2b,1,new Writer().u8(2).u32(0x10130102).u8(2));await c.rop(0x2d,2,new Writer().u16(bytes.length).bytes(bytes));await c.rop(1,2);
 const set=(await c.rop(10,1,setProperties([[ids[0]*65536+64,ft('2026-11-17T14:00:00Z')],[ids[1]*65536+64,ft('2026-11-17T15:00:00Z')],[0x0037001f,'HTML appointment'],[0x3fde0003,65001],[0x001a001f,'IPM.Appointment']]))).r;assert.equal(set.u16(),0);await c.save();
 let item=c.f.scope.list('messages')[0];assert.equal(item.calendar.body,'CoreMX café — Zoë 🌍.');assert.equal(item.calendar.bodyHtml,html);assert.equal(item.blob,undefined);
 const shared=require('../server/coremx/calendar-codec').toEas(item.calendar);const body=shared.find(n=>n.name==='AirSyncBase:Body');assert.equal(w.value(body,'AirSyncBase:Type'),'2');assert.equal(w.value(body,'AirSyncBase:Data'),html);
 const read=async(tag,input=1)=>{const r=(await c.rop(7,input,new Writer().u16(65535).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const v=require('../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return v;};
 assert.deepEqual(await read(0x10130102),bytes);assert.equal(await read(0x10160003),3);
 const easHtml=await c.f.eas.applicationData(item,{preferences:[{type:2}]},128*1024,'14.1');assert.equal(w.value(w.child(easHtml,'AirSyncBase:Body'),'AirSyncBase:Data'),html);
 const easPlain=await c.f.eas.applicationData(item,{preferences:[{type:1}]},128*1024,'14.1');assert.equal(w.value(w.child(easPlain,'AirSyncBase:Body'),'AirSyncBase:Data'),'CoreMX café — Zoë 🌍.');
 assert.equal((await c.rop(11,1,new Writer().u16(1).u32(0x10130102))).r.u16(),0);await c.save();item=c.f.scope.get('messages',item.id);assert.equal(item.calendar.bodyHtml,undefined);assert.equal(item.calendar.body,'CoreMX café — Zoë 🌍.');
 await c.rop(10,1,setProperties([[0x10130102,bytes]]));await c.save();item=c.f.scope.get('messages',item.id);assert.equal(item.calendar.bodyHtml,html);

 await c.f.mail.calendar.save(c.f.auth,{id:item.id,revision:item.revision,subject:'Shared plain edit',body:'Current plain notes café — 🌍'});
 item=c.f.scope.get('messages',item.id);await c.rop(3,0,openMessageFields(c,item,2));assert.equal(await read(0x1000001f,2),'Current plain notes café — 🌍');assert.equal(await read(0x10160003,2),1);
 const current=require('../server/coremx/calendar-codec').toEas(item.calendar).find(n=>n.name==='AirSyncBase:Body');assert.equal(w.value(current,'AirSyncBase:Type'),'1');assert.equal(w.value(current,'AirSyncBase:Data'),'Current plain notes café — 🌍');
 const restored=require('../server/coremx/calendar-codec').fromEas([w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','2'),w.node('AirSyncBase:Data',html))],item.calendar);
 assert.equal(restored.body,'CoreMX café — Zoë 🌍.');assert.equal(restored.bodyHtml,html);
 const cleared=require('../server/coremx/calendar-codec').fromEas([w.node('AirSyncBase:Body',w.node('AirSyncBase:Type','1'),w.node('AirSyncBase:Data',''))],restored);assert.equal(cleared.body,'');assert.equal(cleared.bodyHtml,undefined);
});

test('native standalone appointments preserve the owner recipient without creating attendees or sending mail',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),folder=c.f.scope.list('folders',f=>f.type===8)[0];
 const ids=await require('../server/coremx/mapi-names').ids(c.f.scope,[0x820d,0x820e].map(lid=>({nameKind:0,guid:cal.APPOINTMENT,lid})),true),ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n;
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 await c.rop(10,1,setProperties([[0x001a001f,'IPM.Appointment'],[ids[0]*65536+64,ft('2026-11-17T14:00:00Z')],[ids[1]*65536+64,ft('2026-11-17T15:00:00Z')],[0x0037001f,'Owner appointment']]));
 const rows=(email,type=1)=>{const row=new Writer().u16(0x031b).string(email,true).string('Appointment owner',true).u16(0).u8(0).finish();return new Writer().u16(0).u16(1).u32(7).u8(type).u16(row.length).bytes(row);};
 await c.rop(0x0d,1,new Writer().u32(0));await c.rop(0x0e,1,rows(c.f.box.email));await c.save();
 let item=c.f.scope.list('messages')[0];assert.deepEqual(item.calendar.attendees,[]);assert.equal(item.calendar.organizer.email,c.f.box.email);assert.equal(c.f.scope.list('outbox').length,0);assert.equal(item.blob,undefined);
 const fresh=await mailboxSession(t,c.f),info=readMessageInfo((await fresh.rop(3,0,openMessageFields(fresh,item))).r);
 assert.deepEqual(info.rows,[{id:0,type:1,email:c.f.box.email,name:'Appointment owner'}]);
 await c.f.restart();const restarted=await mailboxSession(t,c.f);item=c.f.scope.get('messages',item.id);assert.equal(readMessageInfo((await restarted.rop(3,0,openMessageFields(restarted,item))).r).total,1);
 await restarted.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,item.folder)).u8(1).u64(fid(c.f.box,item.id)));
 // Outlook's modification after reopen can assign a different row ID to the
 // same owner. Both the implicit and explicit row APIs must remain coherent.
 await restarted.rop(0x0e,1,rows(c.f.box.email));await restarted.save();item=c.f.scope.get('messages',item.id);
 assert.equal(item.calendarOrganizerRecipients.length,1);assert.equal(item.calendarOrganizerRecipients[0].id,0);assert.equal(c.f.scope.list('outbox').length,0);
 const recipientRows=(await restarted.rop(0x0f,1,new Writer().u32(0).u16(0))).r;assert.equal(readRecipientRows(recipientRows,true)[0].id,0);
 await restarted.rop(0x0d,1,new Writer().u32(0));await restarted.rop(0x0e,1,rows('attendee@example.test'));await restarted.rop(12,0,new Writer().u8(1).u8(2),0x80040102);assert.equal(c.f.scope.list('outbox').length,0);
});

test('Outlook delegate tombstone metadata streams persist without rewriting transport mail',async t=>{
 const c=await mailboxSession(t),message=await deliverRecipientFixture(c),before=await c.f.store.getBlob(message.blob);
 await c.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,message.folder)).u8(1).u64(fid(c.f.box,message.id)));
 const bytes=Buffer.from('Opaque bounded client tombstone cache\0\xff','latin1');
 await c.rop(0x2b,1,new Writer().u8(2).u32(0x686a0102).u8(2));await c.rop(0x2d,2,new Writer().u16(bytes.length).bytes(bytes));await c.rop(1,2);
 assert.deepEqual(await binaryProperty(c,1,0x686a0102),bytes);await c.save();
 let item=c.f.scope.get('messages',message.id);assert.equal(item.blob,message.blob);assert.deepEqual(await c.f.store.getBlob(item.blob),before);assert.equal(c.f.scope.list('outbox').length,0);
 await c.f.restart();const next=await mailboxSession(t,c.f);item=c.f.scope.get('messages',message.id);await next.rop(3,0,openMessageFields(next,item));
 const opened=(await next.rop(0x2b,1,new Writer().u8(2).u32(0x686a0102).u8(0))).r;assert.equal(opened.u32(),bytes.length);opened.end();
 const read=(await next.rop(0x2c,2,new Writer().u16(4096))).r;assert.deepEqual(Buffer.from(read.take(read.u16())),bytes);read.end();
 await next.rop(0x2b,1,new Writer().u8(3).u32(0x686a0102).u8(2),0x80040102);
 await next.rop(3,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,item.folder)).u8(1).u64(fid(c.f.box,item.id)));
 await next.rop(0x2b,1,new Writer().u8(3).u32(0x65e20102).u8(2),0x80040102);
 assert.equal((await next.rop(11,1,new Writer().u16(1).u32(0x686a0102))).r.u16(),0);await next.save();
 item=c.f.scope.get('messages',message.id);assert.equal(item.mapiProperties[0x686a],undefined);assert.equal(item.blob,message.blob);assert.deepEqual(await c.f.store.getBlob(item.blob),before);
 await next.rop(0x2b,1,new Writer().u8(3).u32(0x686a0102).u8(2));const chunk=Buffer.alloc(60000,7);
 for(let i=0;i<2;i++)await next.rop(0x2d,3,new Writer().u16(chunk.length).bytes(chunk));
 const sequence=c.f.store.sequence;await next.rop(12,0,new Writer().u8(1).u8(2),0x8007000e);assert.equal(c.f.store.sequence,sequence);assert.equal(c.f.scope.get('messages',message.id).mapiProperties[0x686a],undefined);
 await next.rop(0x2b,1,new Writer().u8(4).u32(0x686a0102).u8(2));await next.save();assert.deepEqual(await binaryProperty(next,1,0x686a0102),Buffer.alloc(0));

});

test('native daily and weekly calendar recurrences persist in the shared model, retain deleted instances and reject partial unsupported saves',async t=>{
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),recurrence=require('../server/coremx/mapi-calendar-recurrence'),codec=require('../server/coremx/calendar-codec');
 const folder=c.f.scope.list('folders',f=>f.type===8)[0],lids=[0x820d,0x820e,0x8223,0x8216,0x8208],types=[64,64,11,258,31];
 const ids=await require('../server/coremx/mapi-names').ids(c.f.scope,lids.map(lid=>({nameKind:0,guid:cal.APPOINTMENT,lid})),true),tags=ids.map((id,i)=>id*65536+types[i]);
 const vector=Buffer.from('043004300B2001000000C0210000010000000000000032000000222000000C0000000000000000000000000000008020BC0C20ADBC0C0630000009300000580200007602000000000000000000000000','hex');
 const ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n,open=(client,item,output=1)=>new Writer().u8(output).u16(1252).u64(fid(client.f.box,item.folder)).u8(1).u64(fid(client.f.box,item.id));
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));
 const set=(await c.rop(10,1,setProperties([[0x001a001f,'IPM.Appointment'],[0x0037001f,'Weekly café — 🌍'],[0x1000001f,'Exact recurring notes'],[tags[0],ft('2007-03-26T10:00:00Z')],[tags[1],ft('2007-03-26T10:30:00Z')],[tags[2],true],[tags[3],vector]]))).r;
 assert.equal(set.u16(),0);set.end();await c.save();let item=c.f.scope.list('messages')[0];
 assert.equal(item.mapiClass,'IPM.Appointment');assert.equal(item.blob,undefined);assert.equal(c.f.scope.list('outbox').length,0);
 const window={from:'2007-03-01T00:00:00Z',to:'2007-05-01T00:00:00Z'};
 assert.equal((await c.f.mail.calendar.list(c.f.auth,window.from,window.to)).length,12);assert.deepEqual(await binaryProperty(c,1,tags[3]),vector);
 await c.f.mail.calendar.save(c.f.auth,{id:item.id,revision:item.revision,location:'Shared edit'});item=c.f.scope.get('messages',item.id);
 await c.rop(3,0,open(c,item,2));assert.deepEqual(await binaryProperty(c,2,tags[3]),vector);
 const deleted=recurrence.encode({...item.calendar,exceptions:[{instance:'2007-04-02T10:00:00.000Z',deleted:true}]});
 await c.rop(10,2,setProperties([[tags[3],deleted]]));await c.rop(12,0,new Writer().u8(2).u8(2));item=c.f.scope.get('messages',item.id);
 assert.equal((await c.f.mail.calendar.list(c.f.auth,window.from,window.to)).length,11);assert.equal(item.calendar.location,'Shared edit');assert.equal(item.calendar.body,'Exact recurring notes');
 await c.f.restart();const fresh=await mailboxSession(t,c.f);item=c.f.scope.get('messages',item.id);await fresh.rop(3,0,open(fresh,item));assert.deepEqual(await binaryProperty(fresh,1,tags[3]),deleted);
 const original=item;const modified=Buffer.from(vector);modified.writeUInt32LE(1,42);
 assert.equal((await fresh.rop(10,1,setProperties([[tags[3],modified],[tags[4],'Must not partially commit']]))).r.u16(),1);
 await fresh.rop(12,0,new Writer().u8(1).u8(2),0x80040102);assert.deepEqual(c.f.scope.get('messages',item.id),original);
 await fresh.rop(10,1,setProperties([[tags[3],deleted]]));await fresh.save();item=c.f.scope.get('messages',item.id);assert.equal(item.calendar.location,'Must not partially commit');
 await fresh.rop(11,1,new Writer().u16(1).u32(tags[3]));await fresh.rop(12,0,new Writer().u8(1).u8(2),0x80040102);
 await fresh.rop(10,1,setProperties([[tags[2],false]]));await fresh.save();item=c.f.scope.get('messages',item.id);assert.equal(item.calendar.rrule,undefined);assert.deepEqual(item.calendar.exceptions,[]);
 assert.equal(recurrence.encode(item.calendar),undefined);assert.equal(codec.toEas(item.calendar).some(n=>n.name==='Calendar:Recurrence'),false);assert.equal(c.f.scope.list('outbox').length,0);
});

function icsFields(flags=0x101,extra=1,tags=[]) {
 const fields=new Writer().u8(2).u8(2).u8(1).u16(flags).u16(0).u32(extra).u16(tags.length);for(const tag of tags)fields.u32(tag);return fields;
}
async function icsUpload(c,tag,bytes) {
 await c.rop(0x75,2,new Writer().u32(tag).u32(bytes.length));
 for(let i=0;i<bytes.length;i+=13){const part=bytes.subarray(i,i+13);await c.rop(0x76,2,new Writer().u32(part.length).bytes(part));}
 await c.rop(0x77,2);
}
async function icsStart(c,state,flags=0x101,extra=1,tags=[]) {
 await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,'mapi_root')).u8(0));await c.rop(0x70,1,icsFields(flags,extra,tags));
 if(state)for(const tag of [0x40170003,0x67960102])await icsUpload(c,tag,state.get(tag));
}
async function icsState(c) {
 await c.rop(0x82,2,new Writer().u8(5));const result=ftEvents(await ftAll(c,5));await c.rop(1,5);
 assert.deepEqual(result.filter(e=>e.marker).map(e=>e.marker),[0x403a0003,0x403b0003]);
 return new Map(result.filter(e=>e.tag).map(e=>[e.tag,e.value]));
}
const icsChanges=events=>{
 const rows=[];let current;
 for(const event of events){if(event.marker){current=event.marker===0x40120003?new Map():null;if(current)rows.push(current);}else if(current)current.set(event.tag,event.value);}
 return rows;
};
test('ICS hierarchy download exports real parent-ordered folders and advances state only after the full transfer',async t=>{
 const c=await mailboxSession(t),idset=require('../server/coremx/mapi-idset');
 await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,'mapi_ipm')).u8(0));await c.rop(0x1c,6,createFolderFields('ICS parent café',1,7));await c.rop(0x1c,7,createFolderFields('ICS child Zoë',1,8));
 const parent=c.f.scope.list('folders',f=>f.name==='ICS parent café')[0],child=c.f.scope.list('folders',f=>f.name==='ICS child Zoë')[0],sequence=c.f.store.sequence;
 await icsStart(c);await c.rop(0x86,2,new Writer().u16(16).u16(0).u16(0));
 const initial=await icsState(c);assert.equal(initial.get(0x40170003).length,0);assert.equal(initial.get(0x67960102).length,0);
 const first=ftChunk((await c.rop(0x4e,2,new Writer().u16(64))).r);assert.equal(first.status,1);assert.deepEqual(await icsState(c),initial);
 const events=ftEvents(Buffer.concat([first.bytes,await ftAll(c,2,64)])),rows=icsChanges(events),final=await icsState(c);
 assert.equal(rows.length,c.f.scope.list('folders').length+8);assert.equal(events.at(-1).marker,0x40140003);
 const byId=new Map(rows.map((row,i)=>[row.get(0x67480014),i]));assert.ok(byId.get(fid(c.f.box,parent.id))<byId.get(fid(c.f.box,child.id)));
 for(const row of rows) {
  for(const tag of [0x65e00102,0x65e10102,0x65e20102,0x65e30102,0x30080040,0x3001001f])assert.ok(row.has(tag),tag.toString(16));
  assert.equal(row.get(0x65e00102).length,22);assert.deepEqual(row.get(0x65e30102),Buffer.concat([Buffer.from([22]),row.get(0x65e20102)]));
  if(row.get(0x67490014)===fid(c.f.box,'mapi_root'))assert.equal(row.get(0x65e10102).length,0);
  else assert.ok(byId.get(row.get(0x67490014))<byId.get(row.get(0x67480014)));
 }
 const given=idset.decode(final.get(0x40170003));assert.equal(given[0].ranges.length,rows.length);
 assert.deepEqual(new Map(events.filter(e=>[0x40170003,0x67960102].includes(e.tag)).map(e=>[e.tag,e.value])),final);
 const virtualKey=await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'folder',id:'mapi_ipm'},0x65e20102);assert.deepEqual(rows[byId.get(fid(c.f.box,'mapi_ipm'))].get(0x65e20102),virtualKey);
 assert.equal(c.f.store.sequence,sequence);await c.f.store.checkpoint();await c.f.restart();const next=await mailboxSession(t,c.f);await icsStart(next,final);
 assert.equal(icsChanges(ftEvents(await ftAll(next,2))).length,0);assert.deepEqual(await icsState(next),final);
});
test('ICS hierarchy deltas retain exact IDs, include changed parents before new children and represent deletions without enumerating counters',async t=>{
 const c=await mailboxSession(t),idset=require('../server/coremx/mapi-idset'),identifiers=require('../server/coremx/mapi-identifiers');
 await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,'mapi_ipm')).u8(0));await c.rop(0x1c,6,createFolderFields('ICS retained parent',1,7));await c.rop(0x1c,7,createFolderFields('ICS removed child',1,8));
 const parent=c.f.scope.list('folders',f=>f.name==='ICS retained parent')[0],child=c.f.scope.list('folders',f=>f.name==='ICS removed child')[0];
 await icsStart(c);await ftAll(c,2);const original=await icsState(c);
 await c.f.scope.transaction('independent-hierarchy-edit',current=>[
  {collection:'folders',id:parent.id,value:{...current.get('folders',parent.id),name:'ICS changed café'}},
  {collection:'folders',id:child.id,value:null},
  {collection:'folders',id:'ics-new-child',value:{parent:parent.id,name:'ICS new Zoë',type:12}}
 ]);
 await icsStart(c,original);const events=ftEvents(await ftAll(c,2,64)),rows=icsChanges(events),state=await icsState(c);
 assert.deepEqual(rows.map(row=>row.get(0x3001001f)),['ICS changed café','ICS new Zoë']);assert.equal(rows[0].get(0x67480014),fid(c.f.box,parent.id));
 assert.deepEqual(idset.decode(events.find(e=>e.tag===0x67e50102).value,'replid'),[{replica:1,ranges:[[identifiers.counter(c.f.box,child.id).readUIntBE(0,6),identifiers.counter(c.f.box,child.id).readUIntBE(0,6)]]}]);
 await icsStart(c,state);assert.equal(icsChanges(ftEvents(await ftAll(c,2))).length,0);
 await icsStart(c,original,0x103,0,[0x3001001f,0x3613001f]);const noDelete=ftEvents(await ftAll(c,2));assert.equal(noDelete.some(e=>e.tag===0x67e50102),false);assert.ok(icsChanges(noDelete).every(row=>row.has(0x3001001f)&&!row.has(0x3613001f)&&!row.has(0x67480014)));
 const retained=idset.decode((await icsState(c)).get(0x40170003)),key=identifiers.counter(c.f.box,child.id).readUIntBE(0,6);
 assert.ok(idset.has(retained,require('../server/coremx/mapi-binary').guid(c.f.box.id).toString('hex'),key));
});
test('ICS hierarchy includes default calendar references and replicates real and virtual folder metadata with coherent change keys',async t=>{
 const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0],calendar=c.f.scope.list('folders',f=>f.type===8)[0],identifier=require('../server/coremx/mapi-identifiers');
 await icsStart(c);const initial=icsChanges(ftEvents(await ftAll(c,2))),row=initial.find(row=>row.get(0x67480014)===fid(c.f.box,inbox.id));
 assert.deepEqual(row.get(0x36d00102),identifier.folderEntryId(c.f.box,calendar.id));const state=await icsState(c);
 await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(10,6,setProperties([[0x7c040102,Buffer.from('Inbox metadata café')]]));
 await c.rop(2,0,new Writer().u8(7).u64(fid(c.f.box,'mapi_common')).u8(0));await c.rop(10,7,setProperties([[0x7c040102,Buffer.from('Virtual metadata Zoë')]]));
 await icsStart(c,state);const delta=icsChanges(ftEvents(await ftAll(c,2)));assert.equal(delta.length,2);
 for(const [id,expected]of [[inbox.id,'Inbox metadata café'],['mapi_common','Virtual metadata Zoë']]) {
  const row=delta.find(row=>row.get(0x67480014)===fid(c.f.box,id));assert.deepEqual(row.get(0x7c040102),Buffer.from(expected));
  const key=await require('../server/coremx/mapi-rops').property(c.f.mail,c.f.box,{type:'folder',id},0x65e20102);assert.deepEqual(row.get(0x65e20102),key);
 }
 const retained=await icsState(c);await c.f.store.checkpoint();await c.f.restart();const next=await mailboxSession(t,c.f);await icsStart(next,retained);assert.equal(icsChanges(ftEvents(await ftAll(next,2))).length,0);
});
test('ICS no-replicate folder metadata removal keeps the visible synchronization version until a replicated edit',async t=>{
 const c=await mailboxSession(t),inbox=c.f.scope.list('folders',f=>f.type===2)[0];await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,inbox.id)).u8(0));await c.rop(10,6,setProperties([[0x7c040102,Buffer.from('Replicated')]]));
 await icsStart(c);await ftAll(c,2);const state=await icsState(c),tracking=require('../server/coremx/mapi-rops'),key=await tracking.property(c.f.mail,c.f.box,{type:'folder',id:inbox.id},0x65e20102);
 await c.rop(0x7a,6,new Writer().u16(1).u32(0x7c040102));await icsStart(c,state);assert.equal(icsChanges(ftEvents(await ftAll(c,2))).length,0);assert.deepEqual(await tracking.property(c.f.mail,c.f.box,{type:'folder',id:inbox.id},0x65e20102),key);
 await c.rop(10,6,setProperties([[0x7c040102,Buffer.from('Replicated next')]]));await icsStart(c,state);const rows=icsChanges(ftEvents(await ftAll(c,2)));assert.equal(rows.length,1);assert.deepEqual(rows[0].get(0x7c040102),Buffer.from('Replicated next'));assert.notDeepEqual(rows[0].get(0x65e20102),key);
});
test('ICS incomplete and invalid state uploads preserve the previous state and unsupported scope cannot acknowledge a download',async t=>{
 const c=await mailboxSession(t),idset=require('../server/coremx/mapi-idset');await icsStart(c);await ftAll(c,2);const state=await icsState(c);await icsStart(c,state);const before=await icsState(c),sequence=c.f.store.sequence;
 await c.rop(0x75,2,new Writer().u32(0x40170003).u32(17));await c.rop(0x76,2,new Writer().u32(1).u8(0));
 await c.rop(0x77,2,new Writer(),0x80070057);await c.rop(0x4e,2,new Writer().u16(100),0x80040109);await c.rop(0x82,2,new Writer().u8(5),0x80040109);
 await c.rop(0x76,2,new Writer().u32(18).bytes(Buffer.alloc(18)),0x80070057);
 await c.rop(0x76,2,new Writer().u32(16).bytes(Buffer.alloc(16)));await c.rop(0x77,2);assert.equal((await icsState(c)).get(0x40170003).length,0);
 await icsStart(c,before);await c.rop(0x75,2,new Writer().u32(0x40170102).u32(17));await c.rop(0x76,2,new Writer().u32(17).bytes(Buffer.alloc(17,0xff)));await c.rop(0x77,2,new Writer(),0x4b6);
 await icsStart(c,before);assert.deepEqual(await icsState(c),before);
 await c.rop(0x75,2,new Writer().u32(0x67da0102).u32(0),0x80070057);await c.rop(0x75,2,new Writer().u32(0x40170003).u32(idset.MAX_BYTES+1),0x8007000e);
 const foreign=idset.encode([{replica:'00112233445566778899aabbccddeeff',ranges:[[0,idset.MAX_COUNTER]]}]);await icsUpload(c,0x40170003,foreign);await c.rop(0x4e,2,new Writer().u16(32768),0x80040102);assert.deepEqual((await icsState(c)).get(0x40170003),foreign);
 assert.equal(c.f.store.sequence,sequence);
});
test('ICS snapshot state cannot suppress a folder edit committed during an interrupted download',async t=>{
 const c=await mailboxSession(t);await icsStart(c);const first=ftChunk((await c.rop(0x4e,2,new Writer().u16(64))).r);assert.equal(first.status,1);
 const folder=c.f.scope.list('folders',f=>f.type===2)[0];await c.f.scope.transaction('edit-during-ics',current=>[{collection:'folders',id:folder.id,value:{...current.get('folders',folder.id),name:'Changed while downloading café'}}]);
 const old=ftEvents(Buffer.concat([first.bytes,await ftAll(c,2)]));assert.equal(icsChanges(old).some(row=>row.get(0x3001001f)==='Changed while downloading café'),false);
 const state=await icsState(c);await icsStart(c,state);const next=icsChanges(ftEvents(await ftAll(c,2)));assert.deepEqual(next.map(row=>row.get(0x3001001f)),['Changed while downloading café']);
 await c.rop(0x75,2,new Writer().u32(0x40170003).u32(0),0x80040109);
});

async function icsContents(c,folder,state,{flags=0xa139,extra=13,tags=[],restriction=Buffer.alloc(0)}={}) {
 await c.rop(2,0,new Writer().u8(1).u64(fid(c.f.box,folder)).u8(0));const fields=new Writer().u8(2).u8(1).u8(29).u16(flags).u16(restriction.length).bytes(restriction).u32(extra).u16(tags.length);for(const tag of tags)fields.u32(tag);
 await c.rop(0x70,1,fields);
 if(state)for(const tag of [0x40170003,0x67960102,0x67da0102,0x67d20102])await icsUpload(c,tag,state.get(tag));
}
function icsMessages(events) {
 const result=[];let current,body=false;
 for(const e of events) {
  if(e.marker===0x40120003){current={header:new Map(),content:[]};body=false;result.push(current);}
  else if(e.marker===0x40150003)body=true;
  else if([0x40130003,0x402f0003,0x403a0003,0x4075000b].includes(e.marker))current=null;
  else if(current){if(body)current.content.push(e);else current.header.set(e.tag,e.value);}
 }
 return result;
}
test('ICS content download exports exact Unicode MIME, recipients, large binary attachments and typed FAI with separate seen state',async t=>{
 const c=await mailboxSession(t),content=Buffer.alloc(192*1024);for(let i=0;i<content.length;i++)content[i]=i%251;
 const message=await deliverRecipientFixture(c,{subject:'ICS café — Zoë 🌍',text:'Exact body café — Zoë 🌍',attachments:[{filename:'proof.bin',content,contentType:'application/octet-stream'}]}),inbox=c.f.scope.list('folders',f=>f.type===2)[0];
 await associatedMessage(c,inbox);await c.rop(0x0a,2,setProperties([[0x001a001f,'IPM.Configuration.CoreMX.ICS'],[0x70010102,Buffer.from([0,255,128])],[0x7002001f,'Typed configuration café — 🌍']]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
 const sequence=c.f.store.sequence;await icsContents(c,inbox.id);const initial=await icsState(c);assert.equal(initial.size,4);
 const first=ftChunk((await c.rop(0x4e,2,new Writer().u16(64))).r);assert.equal(first.status,1);assert.deepEqual(await icsState(c),initial);
 const events=ftEvents(Buffer.concat([first.bytes,await ftAll(c,2)])),messages=icsMessages(events);assert.equal(messages.length,2);assert.equal(events[0].marker,0x4074000b);
 const progress=new Reader(events[1].value);assert.equal(progress.u16(),0);progress.u16();assert.equal(progress.u32(),1);assert.ok(progress.u64()>0n);assert.equal(progress.u32(),1);progress.u32();assert.ok(progress.u64()>0n);progress.end();
 assert.equal(events.filter(e=>e.marker===0x4075000b).length,2);
 for(const m of messages)assert.deepEqual([...m.header.keys()],[0x65e00102,0x30080040,0x65e20102,0x65e30102,0x67aa000b,0x674a0014,0x67a40014]);
 const normal=messages.find(m=>!m.header.get(0x67aa000b)),fai=messages.find(m=>m.header.get(0x67aa000b));assert.equal(normal.header.get(0x674a0014),fid(c.f.box,message.id));
 assert.equal(normal.content.find(e=>e.tag===0x1000001f).value,'Exact body café — Zoë 🌍');assert.deepEqual(normal.content.find(e=>e.tag===0x37010102).value,content);assert.ok(normal.content.some(e=>e.marker===0x40030003));
 assert.equal(fai.content.find(e=>e.tag===0x001a001f).value,'IPM.Configuration.CoreMX.ICS');assert.deepEqual(fai.content.find(e=>e.tag===0x70010102).value,Buffer.from([0,255,128]));assert.equal(fai.content.find(e=>e.tag===0x7002001f).value,'Typed configuration café — 🌍');
 const final=await icsState(c);assert.ok(final.get(0x67960102).length>0&&final.get(0x67da0102).length>0);assert.equal(final.get(0x67d20102).length,0);assert.equal(c.f.store.sequence>=sequence,true);assert.equal(c.f.scope.get('messages',message.id).blob,message.blob);
 await icsContents(c,inbox.id,final);const repeat=ftEvents(await ftAll(c,2));assert.equal(icsMessages(repeat).length,0);assert.ok(repeat.some(e=>e.marker===0x402f0003));const readState=await icsState(c);
 await c.f.store.checkpoint();await c.f.restart();const next=await mailboxSession(t,c.f);await icsContents(next,inbox.id,readState);const unchanged=ftEvents(await ftAll(next,2));assert.equal(icsMessages(unchanged).length,0);assert.equal(unchanged.some(e=>e.marker===0x402f0003),false);assert.deepEqual(await icsState(next),readState);
});
test('ICS content deltas distinguish full edits, read-only changes, deletions and restriction exits with exact state invariants',async t=>{
 const c=await mailboxSession(t),a=await c.f.deliver('ICS content A'),b=await c.f.deliver('ICS content B'),gone=await c.f.deliver('ICS deleted C'),ids=require('../server/coremx/mapi-idset'),binary=require('../server/coremx/mapi-binary'),identifier=require('../server/coremx/mapi-identifiers');
 await icsContents(c,a.folder);await ftAll(c,2);await icsContents(c,a.folder,await icsState(c));await ftAll(c,2);const original=await icsState(c);
 await c.f.scope.transaction('independent-content-delta',current=>[
  {collection:'messages',id:a.id,value:{...current.get('messages',a.id),subject:'ICS changed café'}},
  {collection:'messages',id:b.id,value:{...current.get('messages',b.id),read:true}},
  {collection:'messages',id:gone.id,value:null}
 ]);
 await icsContents(c,a.folder,original);const events=ftEvents(await ftAll(c,2)),messages=icsMessages(events);assert.equal(messages.length,1);assert.equal(messages[0].header.get(0x674a0014),fid(c.f.box,a.id));assert.equal(messages[0].content.find(e=>e.tag===0x0037001f).value,'ICS changed café');
 const n=item=>identifier.counter(c.f.box,item.id).readUIntBE(0,6),replica=binary.guid(c.f.box.id).toString('hex');
 assert.deepEqual(ids.decode(events.find(e=>e.tag===0x67e50102).value,'replid'),[{replica:1,ranges:[[n(gone),n(gone)]]}]);
 assert.deepEqual(ids.decode(events.find(e=>e.tag===0x402d0102).value,'replid'),[{replica:1,ranges:[[n(b),n(b)]]}]);
 const updated=await icsState(c),given=ids.decode(updated.get(0x40170003));assert.ok(ids.has(given,replica,n(a))&&ids.has(given,replica,n(b))&&!ids.has(given,replica,n(gone)));
 const restriction=new Writer().u8(4).u8(4).u32(0x0037001f).u32(0x0037001f).string('ICS changed café',true).finish();await icsContents(c,a.folder,updated,{restriction});
 const filtered=ftEvents(await ftAll(c,2));assert.equal(icsMessages(filtered).length,0);assert.deepEqual(ids.decode(filtered.find(e=>e.tag===0x40210102).value,'replid'),[{replica:1,ranges:[[n(b),n(b)]]}]);assert.ok(!ids.has(ids.decode((await icsState(c)).get(0x40170003)),replica,n(b)));
 await icsContents(c,a.folder,updated,{restriction,flags:0xa13d});const ignored=ftEvents(await ftAll(c,2));assert.equal(ignored.some(e=>e.tag===0x40210102),false);assert.deepEqual((await icsState(c)).get(0x40170003),updated.get(0x40170003));
});
test('ICS FAI-only and specified-property downloads cannot acknowledge unseen ordinary messages or strip ignored FAI fields',async t=>{
 const c=await mailboxSession(t),message=await c.f.deliver('Ordinary unchanged'),folder=c.f.scope.get('folders',message.folder);
 await associatedMessage(c,folder);await c.rop(0x0a,2,setProperties([[0x7001001f,'Preserve this FAI value']]));await c.rop(0x0c,0,new Writer().u8(2).u8(2));
 await icsContents(c,message.folder,null,{flags:0x6191,extra:0,tags:[0x0037001f]});const events=ftEvents(await ftAll(c,2)),messages=icsMessages(events);assert.equal(messages.length,1);assert.equal(messages[0].header.get(0x67aa000b),true);assert.equal(messages[0].content.find(e=>e.tag===0x7001001f).value,'Preserve this FAI value');
 const state=await icsState(c),set=require('../server/coremx/mapi-idset').decode(state.get(0x40170003)),source=require('../server/coremx/mapi-identifiers').counter(c.f.box,message.id);assert.equal(require('../server/coremx/mapi-idset').has(set,binaryGuid(c.f.box.id),source.readUIntBE(0,6)),false);assert.equal(state.get(0x67960102).length,0);
 await icsContents(c,message.folder,state,{flags:0x21a1,extra:3,tags:[0x0037001f]});const normal=icsMessages(ftEvents(await ftAll(c,2)));assert.equal(normal.length,1);assert.deepEqual(normal[0].content.filter(e=>e.tag).map(e=>e.tag),[0x0037001f]);assert.ok(normal[0].header.has(0x0e080003));
 function binaryGuid(id){return require('../server/coremx/mapi-binary').guid(id).toString('hex');}
});
test('ICS content snapshot retains interrupted state and cannot acknowledge a concurrent edit or unsupported body',async t=>{
 const c=await mailboxSession(t),message=await c.f.deliver('Snapshot initial',new Date(),'Retained content');await icsContents(c,message.folder);const initial=await icsState(c),first=ftChunk((await c.rop(0x4e,2,new Writer().u16(64))).r);assert.equal(first.status,1);
 await c.f.scope.transaction('ics-content-race',current=>[{collection:'messages',id:message.id,value:{...current.get('messages',message.id),subject:'Snapshot next'}}]);assert.deepEqual(await icsState(c),initial);
 assert.equal(icsMessages(ftEvents(Buffer.concat([first.bytes,await ftAll(c,2)])))[0].content.find(e=>e.tag===0x0037001f).value,'Snapshot initial');const state=await icsState(c);
 await icsContents(c,message.folder,state);assert.equal(icsMessages(ftEvents(await ftAll(c,2)))[0].content.find(e=>e.tag===0x0037001f).value,'Snapshot next');
 await c.f.scope.transaction('unknown-pim',()=>[{collection:'messages',id:'unknown-ics-body',value:{folder:message.folder,mapiClass:'IPM.Task',subject:'Unsupported task'}}]);
 await icsContents(c,message.folder);await c.rop(0x4e,2,new Writer().u16(32768),0x80040102);assert.equal((await icsState(c)).get(0x40170003).length,0);assert.equal(c.f.scope.get('messages',message.id).blob,message.blob);
});
test('ICS collector initialization and checkpoint state do not acknowledge rejected item, hierarchy, move, delete or read imports',async t=>{
 const c=await mailboxSession(t),identifier=require('../server/coremx/mapi-identifiers'),idset=require('../server/coremx/mapi-idset'),{guid}=require('../server/coremx/mapi-binary');
 await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'Collector data guard'],[0x1000001f,'Retain exact acknowledged content']]));await c.save();const before=c.f.scope.list('messages')[0],sequence=c.f.store.sequence;
 await c.rop(2,0,new Writer().u8(6).u64(fid(c.f.box,'mapi_ipm')).u8(0));await c.rop(0x7e,6,new Writer().u8(2).u8(1));const initial=await icsState(c);assert.equal(initial.size,3);assert.equal(initial.has(0x40170003),false);assert.ok([...initial.values()].every(b=>b.length===0));
 const given=idset.encode([{replica:guid(c.f.box.id).toString('hex'),ranges:[[1,3]]}]);await icsUpload(c,0x40170003,given);assert.deepEqual(await icsState(c),initial);
 const values=setProperties([[0x65e00102,Buffer.concat([guid(c.f.box.id),identifier.counter(c.f.box,before.id)])]]).finish().subarray(2);
 const imports=[
  [0x72,new Writer().u8(3).u8(0).bytes(values),3],
  [0x73,new Writer().bytes(values).u16(0),2],
  [0x74,new Writer().u8(0).bytes(values),2],
  [0x78,new Writer().u32(0).u32(0).u32(0).u32(0).u32(0),2],
  [0x80,new Writer().u16(0),2]
 ];
 for(const [id,fields,index]of imports) {
  const request=new Writer().u8(id).u8(0).u8(2).bytes(fields.finish()).u8(4).u8(0).u8(6).u8(4).u8(0).finish();
  const response=ropResponse((await c.call('Execute',executeBody(request,c.handles))).body),r=response.operations;assert.equal(r.u8(),id);assert.equal(r.u8(),index);assert.equal(r.u32(),0x80040102);assert.equal(r.u8(),4);assert.equal(r.u8(),4);assert.equal(r.u32(),0);assert.ok(r.u32()>0);r.end();assert.equal(response.handles[3],0xffffffff);
  assert.deepEqual(await icsState(c),initial);assert.deepEqual(c.f.scope.get('messages',before.id),before);assert.equal(c.f.store.sequence,sequence);
 }
 await c.rop(0x4e,2,new Writer().u16(100),0x80070057);await c.rop(1,2);await c.rop(0x7e,6,new Writer().u8(2).u8(0));assert.equal((await icsState(c)).size,1);
 await c.rop(0x7e,6,new Writer().u8(3).u8(2),0x80070057);await c.rop(0x7e,1,new Writer().u8(3).u8(1),0x4b9);
});

test('unsupported cached synchronization requests return individual ROP errors without aborting ordinary requests or acknowledging state',async t=>{
 const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'ICS rejection guard'],[0x1000001f,'Retain exact acknowledged content']]));await c.save();
 const before=c.f.scope.list('messages')[0],sequence=c.f.store.sequence;
 await c.rop(2,0,new Writer().u8(2).u64(fid(c.f.box,'mapi_ipm')).u8(0));
 const requests=[
  [0x70,new Writer().u8(3).u8(2).u8(1).u16(1).u16(0).u32(1).u16(0),3],
  [0x70,new Writer().u8(3).u8(1).u8(1).u16(0x21).u16(5).u8(8).u32(0x0037001f).u32(0xf).u16(1).u32(0x1000001f),3],
  [0x75,new Writer().u32(0x40170003).u32(32),2],
  [0x76,new Writer().u32(3).bytes(Buffer.from([0,0,0])),2],
  [0x77,new Writer(),2],[0x82,new Writer().u8(3),3],[0x7e,new Writer().u8(3).u8(2),3,0x80070057]
 ];
 for(const [id,fields,index,expected=0x80040102]of requests) {
  const request=new Writer().u8(id).u8(0).u8(2).bytes(fields.finish()).u8(4).u8(0).u8(2).u8(4).u8(0).finish();
  const response=ropResponse((await c.call('Execute',executeBody(request,c.handles))).body),r=response.operations;
  assert.equal(r.u8(),id);assert.equal(r.u8(),index);assert.equal(r.u32(),expected);
  assert.equal(r.u8(),4);assert.equal(r.u8(),4);assert.equal(r.u32(),0);assert.ok(r.u32()>0);r.end();
  assert.equal(response.handles[3],0xffffffff);assert.notEqual(response.handles[4],0xffffffff);
  assert.deepEqual(c.f.scope.get('messages',before.id),before);assert.equal(c.f.store.sequence,sequence);
 }
});

test('known unsupported embedded-message requests return a framed ROP error and retain the enclosing message',async t=>{
 const c=await mailboxSession(t);await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'Embedded request guard'],[0x1000001f,'Keep exact acknowledged notes']]));await c.save();
 const before=c.f.scope.list('messages')[0],sequence=c.f.store.sequence;
 await c.rop(0x23,1,new Writer().u8(2));
 await c.rop(0x46,2,new Writer().u8(3).u16(1252).u8(2),0x80040102);
 assert.equal(c.handles[3],0xffffffff);assert.equal(c.f.store.sequence,sequence);assert.deepEqual(c.f.scope.get('messages',before.id),before);
 await c.rop(0x46,1,new Writer().u8(3).u16(1252).u8(2),0x4b9);
 await c.rop(0x46,2,new Writer().u8(3).u16(7777).u8(2),0x3ef);
 await c.rop(0x46,2,new Writer().u8(3).u16(1252).u8(4),0x80070057);
 await c.rop(1,2);assert.deepEqual(c.f.scope.get('messages',before.id),before);
});

async function embeddedCalendarFixture(t) {
 const c=await mailboxSession(t),cal=require('../server/coremx/mapi-calendar'),recurrence=require('../server/coremx/mapi-calendar-recurrence');
 const folder=c.f.scope.list('folders',f=>f.type===8)[0],lids=[0x820d,0x820e,0x8228,0x8206,0x8223,0x8216],types=[64,64,64,11,11,258];
 const ids=await require('../server/coremx/mapi-names').ids(c.f.scope,lids.map(lid=>({nameKind:0,guid:cal.APPOINTMENT,lid})),true),tags=ids.map((id,i)=>id*65536+types[i]);
 const event={uid:'embedded-series',subject:'Embedded series',body:'Inherited notes café — 🌍',sequence:0,timeZone:'UTC',start:'2026-11-18T10:00:00.000Z',end:'2026-11-18T11:00:00.000Z',rrule:'FREQ=WEEKLY;BYDAY=WE;COUNT=3;WKST=SU',exceptions:[],organizer:{email:c.f.box.email},attendees:[]};
 const ft=s=>(BigInt(Date.parse(s))+11644473600000n)*10000n;
 await c.rop(6,0,new Writer().u8(1).u16(1252).u64(fid(c.f.box,folder.id)).u8(0));await c.rop(10,1,setProperties([[0x001a001f,'IPM.Appointment'],[0x0037001f,event.subject],[0x1000001f,event.body],[tags[0],ft(event.start)],[tags[1],ft(event.end)],[tags[4],true],[tags[5],recurrence.encode(event)]]));await c.save();
 const item=c.f.scope.list('messages')[0],number=(await c.rop(0x23,1,new Writer().u8(2))).r.u32();
 const opened=(await c.rop(0x46,2,new Writer().u8(3).u16(1252).u8(2))).r;assert.equal(opened.u8(),0);const mid=opened.u64();assert.notEqual(mid,fid(c.f.box,item.id));readMessageInfo(opened);
 // Outlook initializes the blank embedded object before setting its class or
 // exception fields. ResponseHandleIndex is only echoed, not a parent handle.
 const initialized=(await c.rop(12,0,new Writer().u8(3).u8(0x0a))).r;assert.equal(initialized.u8(),3);assert.equal(initialized.u64(),mid);initialized.end();
 const instance='2026-11-25T10:00:00.000Z',body='Exception notes café — Zoë 🌍.';
 assert.equal((await c.rop(10,3,setProperties([[0x001a001f,require('../server/coremx/mapi-embedded').CLASS],[tags[0],ft(instance)],[tags[1],ft('2026-11-25T11:00:00.000Z')],[tags[2],ft(instance)],[tags[3],true],[0x1000001f,body]]))).r.u16(),0);
 const read=async(client,input,tag)=>{const r=(await client.rop(7,input,new Writer().u16(65535).u16(1).u16(1).u32(tag))).r;assert.equal(r.u8(),1);assert.equal(r.u8(),0);const v=require('../server/coremx/mapi-compose').value(r,tag&0xffff);r.end();return v;};
 const saveChild=(input=3,flags=2,expected=0)=>c.rop(12,2,new Writer().u8(input).u8(flags),expected);
 return {c,item,event,tags,number,instance,body,ft,read,saveChild,recurrence};
}
test('embedded calendar exceptions commit only with their attachment and enclosing master, then reopen read-only across restart',async t=>{
 const {c,item,event,tags,number,instance,body,read,saveChild,recurrence}=await embeddedCalendarFixture(t),sequence=c.f.store.sequence;
 await saveChild();const key=await binaryProperty(c,3,0x65e20102);assert.equal(c.f.store.sequence,sequence);assert.deepEqual(c.f.scope.get('messages',item.id),item);assert.equal(c.f.scope.list('messages').length,1);
 await c.rop(10,2,setProperties([[0x37050003,5],[0x7ffe000b,true],[0x7ffd0003,2]]));await c.rop(0x25,1,new Writer().u8(2).u8(2));
 assert.equal(c.f.store.sequence,sequence);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040102);assert.deepEqual(c.f.scope.get('messages',item.id),item);
 const deleted=recurrence.encode({...event,exceptions:[{instance,deleted:true}]});await c.rop(10,1,setProperties([[tags[5],deleted]]));await c.save();
 let current=c.f.scope.get('messages',item.id);assert.equal(current.calendarAttachments.length,1);assert.equal(current.hasAttachments,true);assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.list('outbox').length,0);
 assert.deepEqual(c.f.mail.calendar.list(c.f.auth,'2026-11-01T00:00:00Z','2027-01-01T00:00:00Z').map(e=>e.start),['2026-11-18T10:00:00.000Z','2026-12-02T10:00:00.000Z']);
 await c.f.restart();const fresh=await mailboxSession(t,c.f);current=c.f.scope.get('messages',item.id);await fresh.rop(3,0,openMessageFields(fresh,current));
 await fresh.rop(0x22,1,new Writer().u8(2).u8(0).u32(number));const reopened=(await fresh.rop(0x46,2,new Writer().u8(3).u16(1252).u8(0))).r;reopened.u8();reopened.u64();readMessageInfo(reopened);
 assert.equal(await read(fresh,3,0x001a001f),require('../server/coremx/mapi-embedded').CLASS);assert.equal(await read(fresh,3,0x1000001f),body);assert.deepEqual(await binaryProperty(fresh,3,0x65e20102),key);
 await fresh.rop(10,3,setProperties([[0x1000001f,'Readonly must reject']]),0x80070005);await fresh.rop(12,2,new Writer().u8(3).u8(2),0x80070005);await fresh.rop(0x23,3,new Writer().u8(4),0x80040102);await fresh.rop(0x32,3,new Writer().u8(0),0x80040102);
 assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.get('messages',item.id).calendar.body,event.body);
});
test('embedded exception conflicts and invalid instances block the parent while releasing uncommitted children leaves no mailbox record',async t=>{
 const {c,item,tags,ft,read,saveChild}=await embeddedCalendarFixture(t),sequence=c.f.store.sequence;
 await saveChild();await c.rop(0x46,2,new Writer().u8(4).u16(1252).u8(1));
 await c.rop(10,3,setProperties([[0x1000001f,'First independent transaction']]));await saveChild();
 await c.rop(10,4,setProperties([[0x1000001f,'Stale independent transaction']]));await saveChild(4,2,0x80040109);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);
 assert.equal(await read(c,3,0x1000001f),'First independent transaction');await saveChild();
 await c.rop(10,3,setProperties([[tags[2],ft('2026-12-30T10:00:00Z')]]));await saveChild(3,2,0x80070057);await c.rop(12,0,new Writer().u8(1).u8(2),0x80040109);
 assert.equal(c.f.store.sequence,sequence);assert.deepEqual(c.f.scope.get('messages',item.id),item);
 await c.rop(1,1);await c.rop(7,3,new Writer().u16(1024).u16(1).u16(1).u32(0x001a001f),0x8004010f);
 await c.f.restart();assert.deepEqual(c.f.scope.get('messages',item.id),item);assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.list('outbox').length,0);
});

test('calendar CopyTo can stage an embedded exception and unchanged exception notes inherit the current enclosing series',async t=>{
 const {c,item,event,tags,instance,ft,saveChild,recurrence,read}=await embeddedCalendarFixture(t);
 await c.rop(0x39,1,new Writer().u8(3).u8(0).u8(1).u8(0).u16(0));
 await c.rop(10,3,setProperties([[0x001a001f,require('../server/coremx/mapi-embedded').CLASS],[tags[0],ft(instance)],[tags[1],ft('2026-11-25T11:00:00Z')],[tags[2],ft(instance)],[tags[3],false]]));await saveChild();
 assert.equal(await read(c,3,0x1000001f),event.body);
 await c.rop(10,2,setProperties([[0x37050003,5],[0x7ffe000b,true],[0x7ffd0003,2]]));await c.rop(0x25,1,new Writer().u8(2).u8(2));
 await c.rop(10,1,setProperties([[tags[5],recurrence.encode({...event,exceptions:[{instance,deleted:true}]})]]));await c.save();
 const current=c.f.scope.get('messages',item.id);await c.f.mail.calendar.save(c.f.auth,{id:item.id,revision:current.revision,body:'Current shared master notes café — 🌍'});
 assert.equal(await read(c,3,0x1000001f),event.body,'An already-open child retains its inherited parent snapshot');
 const fresh=await mailboxSession(t,c.f);await fresh.rop(3,0,openMessageFields(fresh,c.f.scope.get('messages',item.id)));await fresh.rop(0x22,1,new Writer().u8(2).u8(0).u32(0));await fresh.rop(0x46,2,new Writer().u8(3).u16(1252).u8(0));
 assert.equal(await read(fresh,3,0x1000001f),'Current shared master notes café — 🌍');assert.equal(c.f.scope.list('messages').length,1);assert.equal(c.f.scope.list('outbox').length,0);
});

test('attachment save echoes its independent response index and retains real bytes without granting write access',async t=>{
 const c=await mailboxSession(t),bytes=Buffer.from('Exact response-index attachment');await c.draft();await c.rop(10,1,setProperties([[0x0037001f,'Attachment response reference']]));
 await c.rop(0x23,1,new Writer().u8(2));await c.rop(10,2,setProperties([[0x3707001f,'response.bin'],[0x37010102,bytes]]));
 const saved=await c.rop(0x25,15,new Writer().u8(2).u8(2));const frame=ropResponse(saved.response.body).operations;assert.equal(frame.u8(),0x25);assert.equal(frame.u8(),15);assert.equal(frame.u32(),0);frame.end();await c.save();
 const item=c.f.scope.list('messages')[0],parsed=await c.f.mail.parse(await c.f.store.getBlob(item.blob));assert.deepEqual(parsed.attachments[0].content,bytes);
 await c.rop(3,0,openMessageFields(c,item,4));await c.rop(0x22,4,new Writer().u8(5).u8(0).u32(0));await c.rop(0x25,15,new Writer().u8(5).u8(2),0x80070005);assert.deepEqual(c.f.scope.get('messages',item.id),item);
});
