'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createHttpHandler } = require('../server/coremx/http');
test('HTTP body slots are held until response consumption or cancellation', async () => {
    const handler = createHttpHandler(
        {},
        { store: { failed: false } },
        { publicOrigin: 'https://mail.test', experimentalActiveSync: false }
    );
    const controllers = [];
    const request = () => {
        const c = new AbortController();
        controllers.push(c);
        return { method: 'GET', target: '/healthz', headers: [], body: Readable.from([]), signal: c.signal };
    };
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await handler(request()));
    assert.equal((await handler(request())).status, 503);
    for await (const chunk of results[0].body) assert.ok(chunk.length);
    assert.equal((await handler(request())).status, 200);
    controllers[1].abort();
    assert.equal((await handler(request())).status, 200);
    controllers.forEach((c) => c.abort());
});

test('authenticated Outlook notification waits release heavy operation slots while retaining bounded response slots', async t => {
    const f=await require('./helpers/mail')(t);
    const {Writer}=require('../server/coremx/mapi-binary');
    const {dn}=require('../server/coremx/mapi-identifiers');
    const handler=createHttpHandler({},f.mail,{publicOrigin:'https://mail.test',experimentalMAPI:true});
    const held=[];
    t.after(async()=>{for(const {abort} of held)abort.abort();await Promise.all(held.map(({iterator})=>iterator.return()));});
    for(let i=0;i<5;i++) {
        const device=await f.mail.issueDevice(f.box,'wait '+i,'mapi');
        const authorization='Basic '+Buffer.from(f.box.email+':'+device.secret).toString('base64');
        const request=(type,bytes,cookie='',signal=new AbortController().signal)=>({method:'POST',target:'/mapi/emsmdb/',peer:'local',signal,
            headers:[['authorization',authorization],['content-type','application/mapi-http'],['x-requesttype',type],['x-requestid','slots:'+i+':'+type],['cookie',cookie]],body:Readable.from([bytes])});
        const connect=await handler(request('Connect',new Writer().string(dn(f.box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish()));
        for await(const _ of connect.body){}
        const cookie=connect.headers.filter(([name])=>name==='set-cookie').map(([,value])=>value.split(';')[0]).join('; ');
        const abort=new AbortController();
        const response=await handler(request('NotificationWait',new Writer().u32(0).u32(0).finish(),cookie,abort.signal));
        assert.equal(response.status,200);
        const iterator=response.body[Symbol.asyncIterator]();held.push({abort,iterator});
        assert.equal((await iterator.next()).value.toString(),'PROCESSING\r\n');
    }
    const health=await handler({method:'GET',target:'/healthz',headers:[],body:Readable.from([]),signal:new AbortController().signal});
    assert.equal(health.status,200);for await(const _ of health.body){}
});

test('HTTP ActiveSync negotiates multipart fetch and advertises only supported commands', async (t) => {
    const fixture = require('./helpers/mail');
    const { node: n, encode, decode, child, value } = require('../server/coremx/wbxml');
    const f = await fixture(t);
    const message = await f.deliver('Through HTTP');
    const credential = await f.mail.issueDevice(f.box, 'HTTP phone');
    const handler = createHttpHandler({}, f.mail, {
        publicOrigin: 'https://mail.test',
        experimentalActiveSync: true
    });
    const bytes = encode(
        n(
            'ItemOperations:ItemOperations',
            n(
                'ItemOperations:Fetch',
                n('ItemOperations:Store', 'Mailbox'),
                n('AirSync:CollectionId', message.folder),
                n('AirSync:ServerId', message.id)
            )
        )
    );
    const request = {
        method: 'POST',
        target: '/Microsoft-Server-ActiveSync?Cmd=ItemOperations&DeviceId=httpphone&DeviceType=Test',
        peer: '127.0.0.1',
        headers: [
            [
                'Authorization',
                'Basic ' + Buffer.from(f.box.email + ':' + credential.secret).toString('base64')
            ],
            ['MS-ASProtocolVersion', '14.1'],
            ['MS-ASAcceptMultiPart', 'T']
        ],
        body: Readable.from([bytes]),
        signal: new AbortController().signal
    };
    const provision = async (body) => {
        const response = await handler({
            ...request,
            target: request.target.replace('Cmd=ItemOperations', 'Cmd=Provision'),
            body: Readable.from([encode(body)])
        });
        const chunks = [];
        for await (const chunk of response.body) chunks.push(chunk);
        return decode(Buffer.concat(chunks));
    };
    const policyRequest = n(
        'Provision:Provision',
        n('Provision:Policies', n('Provision:Policy', n('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML')))
    );
    const pending = value(
        child(child(await provision(policyRequest), 'Provision:Policies'), 'Provision:Policy'),
        'Provision:PolicyKey'
    );
    const ack = n(
        'Provision:Provision',
        n(
            'Provision:Policies',
            n(
                'Provision:Policy',
                n('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML'),
                n('Provision:PolicyKey', pending),
                n('Provision:Status', '1')
            )
        )
    );
    const final = value(
        child(child(await provision(ack), 'Provision:Policies'), 'Provision:Policy'),
        'Provision:PolicyKey'
    );
    request.headers.push(['X-MS-PolicyKey', final]);
    const response = await handler(request);
    assert.equal(response.status, 200);
    assert.equal(new Map(response.headers).get('content-type'), 'application/vnd.ms-sync.multipart');
    const chunks = [];
    for await (const chunk of response.body) chunks.push(chunk);
    const result = Buffer.concat(chunks);
    const metadata = decode(
        result.subarray(result.readUInt32LE(4), result.readUInt32LE(4) + result.readUInt32LE(8))
    );
    assert.equal(
        value(
            child(child(metadata, 'ItemOperations:Response'), 'ItemOperations:Fetch'),
            'ItemOperations:Status'
        ),
        '1'
    );
    const options = await handler({ ...request, method: 'OPTIONS', body: Readable.from([]) });
    const headers = new Map(options.headers);
    assert.equal(headers.get('ms-asprotocolversions'), '14.1,16.0,16.1');
    assert.ok(headers.get('ms-asprotocolcommands').includes('ItemOperations'));
    assert.equal(headers.get('ms-asprotocolcommands').includes('MeetingResponse'), true);
    for await (const _ of options.body) {
        /* Release the response slot. */
    }
});

test('parallel static assets do not consume bounded mail-operation slots', async (t) => {
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const directory = await fs.mkdtemp(path.resolve('.cache/http-static-'));
    await fs.mkdir(path.join(directory, '_nuxt'));
    await fs.writeFile(path.join(directory, '_nuxt/app.js'), 'export const boot = true;');
    const controllers = [];
    t.after(async () => { controllers.forEach(c => c.abort()); await fs.rm(directory, { recursive: true, force: true }); });
    const handler = createHttpHandler({}, { store: { failed: false } }, {
        publicOrigin: 'https://mail.test', portalDirectory: directory
    });
    function request(target) {
        const controller = new AbortController(); controllers.push(controller);
        return { method: 'GET', target, headers: [], body: Readable.from([]), signal: controller.signal };
    }
    const assets = await Promise.all(Array.from({ length: 16 }, () => handler(request('/_nuxt/app.js'))));
    assert.ok(assets.every(result => result.status === 200));
    const operations = [];
    for (let i = 0; i < 4; i++) operations.push(await handler(request('/healthz')));
    assert.ok(operations.every(result => result.status === 200));
    assert.equal((await handler(request('/healthz'))).status, 503);
    for (const result of [...assets, ...operations]) for await (const chunk of result.body) assert.ok(chunk.length);
    const next = await handler(request('/healthz'));
    assert.equal(next.status, 200);
    for await (const chunk of next.body) assert.ok(chunk.length);
});
