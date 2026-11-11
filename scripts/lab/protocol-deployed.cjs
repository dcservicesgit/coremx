'use strict';
// Real HTTPS protocol traffic from the owned guest; device secrets travel only over SSH stdin.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { node: n, encode, decode, child, children, value } = require('../../server/coremx/wbxml');
const { Reader, Writer, pack, unpack } = require('../../server/coremx/mapi-binary');
const { dn, fid } = require('../../server/coremx/mapi-rops');
const root = path.resolve(__dirname, '../..');
const python = `import base64,json,ssl,sys,urllib.request,urllib.error
r=json.load(sys.stdin)
context=ssl.create_default_context(cafile='/home/coremxlab/incoming/lab-ca.pem')
request=urllib.request.Request('https://mail.coremx.test'+r['path'],data=base64.b64decode(r['body']),headers=r['headers'],method='POST')
try:
 with urllib.request.urlopen(request,context=context,timeout=20) as response:status=response.status;body=response.read();headers=response.headers
except urllib.error.HTTPError as error:status=error.code;body=error.read();headers=error.headers
print(json.dumps({'status':status,'body':base64.b64encode(body).decode(),'headers':dict(headers),'cookies':headers.get_all('Set-Cookie',[])}))`;
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
const https = request => new Promise((resolve, reject) => {
    const process = execFile('ssh', ['-F', path.join(root, '.cache/live-acceptance/ssh_config'), 'coremx-lab',
        'python3 -c ' + quote(python)], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    process.stdin.end(JSON.stringify(request));
});
module.exports = async (page, evidence) => {
    const prior = JSON.parse(await fs.readFile(path.join(evidence, 'deployed-mailflow.json'), 'utf8'));
    const api = async (handle, data) => {
        const response = await page.evaluate(async ({ handle, data }) => {
            const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({ Controller: 'coremx', handle, data, networkOnly: true, suppressAlerts: true });
        }, { handle, data });
        assert.equal(response.status, 100, 'Guarded protocol administration: ' + handle);
        return response.payload;
    };
    const device = await api('issueDevice', { mailbox: prior.mailbox, label: 'Synthetic HTTPS protocol acceptance', protocol: 'eas' });
    let revoked = false;
    try {
        const headers = { Authorization: 'Basic ' + Buffer.from('admin@mail.coremx.test:' + device.secret).toString('base64'),
            'Content-Type': 'application/vnd.ms-sync.wbxml', 'MS-ASProtocolVersion': '14.1' };
        const protocol = async (command, node, policy) => https({
            path: '/Microsoft-Server-ActiveSync?Cmd=' + command + '&DeviceId=CoremxAcceptance&DeviceType=Test',
            headers: { ...headers, ...(policy ? { 'X-MS-PolicyKey': policy } : {}) }, body: encode(node).toString('base64') });
        const discoveryBody = '<Autodiscover><Request><EMailAddress>admin@mail.coremx.test</EMailAddress></Request></Autodiscover>';
        const discovery = await https({ path: '/autodiscover/autodiscover.xml', headers: { ...headers, 'Content-Type': 'text/xml' }, body: Buffer.from(discoveryBody).toString('base64') });
        assert.equal(discovery.status, 200);
        assert.ok(Buffer.from(discovery.body, 'base64').toString().includes('https://mail.coremx.test/Microsoft-Server-ActiveSync'));
        const policy = node => child(child(node, 'Provision:Policies'), 'Provision:Policy');
        const pendingResponse = await protocol('Provision', n('Provision:Provision', n('Provision:Policies', n('Provision:Policy', n('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML')))));
        assert.equal(pendingResponse.status, 200);
        const pending = value(policy(decode(Buffer.from(pendingResponse.body, 'base64'))), 'Provision:PolicyKey');
        assert.match(pending, /^[1-9]\d*$/);
        const acknowledged = await protocol('Provision', n('Provision:Provision', n('Provision:Policies', n('Provision:Policy',
            n('Provision:PolicyType', 'MS-EAS-Provisioning-WBXML'), n('Provision:PolicyKey', pending), n('Provision:Status', '1')))));
        assert.equal(acknowledged.status, 200);
        const final = value(policy(decode(Buffer.from(acknowledged.body, 'base64'))), 'Provision:PolicyKey');
        assert.match(final, /^[1-9]\d*$/);
        const folders = await protocol('FolderSync', n('FolderHierarchy:FolderSync', n('FolderHierarchy:SyncKey', '0')), final);
        assert.equal(folders.status, 200);
        const folderResult = decode(Buffer.from(folders.body, 'base64'));
        assert.equal(value(folderResult, 'FolderHierarchy:Status'), '1');
        const inbox = children(child(folderResult, 'FolderHierarchy:Changes'), 'FolderHierarchy:Add').find(f => value(f, 'FolderHierarchy:Type') === '2');
        assert.ok(inbox, 'Actual Inbox returned by FolderSync');
        const fetchNode = n('ItemOperations:ItemOperations', n('ItemOperations:Fetch', n('ItemOperations:Store', 'Mailbox'),
            n('AirSync:CollectionId', value(inbox, 'FolderHierarchy:ServerId')), n('AirSync:ServerId', prior.inbound.id),
            n('ItemOperations:Options', n('AirSyncBase:BodyPreference', n('AirSyncBase:Type', '1')))));
        const fetched = await protocol('ItemOperations', fetchNode, final);
        assert.equal(fetched.status, 200);
        const fetchResult = child(child(decode(Buffer.from(fetched.body, 'base64')), 'ItemOperations:Response'), 'ItemOperations:Fetch');
        assert.equal(value(fetchResult, 'ItemOperations:Status'), '1');
        assert.ok(value(child(child(fetchResult, 'ItemOperations:Properties'), 'AirSyncBase:Body'), 'AirSyncBase:Data').includes(prior.marker));
        await api('revokeDevice', { device: device.id }); revoked = true;
        const denied = await protocol('ItemOperations', fetchNode, final);
        assert.equal(denied.status, 401, 'Revoked credential must fail actual HTTPS authentication');
        await fs.writeFile(path.join(evidence, 'deployed-protocol.json'), JSON.stringify({ status: 'passed', synthetic: true,
            qualification: 'Protocol simulator, not physical-client interoperability', device: device.id,
            tls: 'strict verification', autodiscover: discovery.status, provisioningAcknowledged: true,
            folderSync: '1', itemFetch: '1', existingMessageBodyVerified: true, revokedCredential: denied.status }, null, 2));
        console.log('Deployed EAS HTTPS discovery, policy acknowledgement, FolderSync, message fetch and credential revocation passed');
    } finally { if (!revoked) await api('revokeDevice', { device: device.id }); }
    await mapi(api, prior, evidence);
};

async function mapi(api, prior, evidence) {
    const device = await api('issueDevice', { mailbox: prior.mailbox, label: 'Synthetic MAPI HTTPS acceptance', protocol: 'mapi' });
    let revoked = false, cookies = '', sequence = 0;
    const box = { id: prior.mailbox };
    try {
        const call = async (type, bytes = Buffer.alloc(0)) => {
            const response = await https({ path: '/mapi/emsmdb/', headers: {
                Authorization: 'Basic ' + Buffer.from('admin@mail.coremx.test:' + device.secret).toString('base64'),
                'Content-Type': 'application/mapi-http', 'X-RequestType': type, 'X-RequestId': 'lab:' + ++sequence, Cookie: cookies
            }, body: bytes.toString('base64') });
            const returned = response.cookies.map(cookie => cookie.split(';')[0]).join('; ');
            if (returned) cookies = returned;
            const wire = Buffer.from(response.body, 'base64'), boundary = wire.indexOf('\r\n\r\n');
            return { ...response, headers: Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k.toLowerCase(), v])),
                body: boundary < 0 ? wire : wire.subarray(boundary + 4) };
        };
        const connect = await call('Connect', new Writer().string(dn(box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish());
        assert.equal(connect.status, 200); assert.equal(connect.headers['x-responsecode'], '0');
        const connected = new Reader(connect.body);
        assert.equal(connected.u32(), 0); assert.equal(connected.u32(), 0); connected.take(12);
        assert.equal(connected.string(), '/o=CoreMX/ou=Mail/cn=Recipients/');
        assert.equal(connected.string(true), 'admin@mail.coremx.test'); assert.equal(connected.u32(), 0); connected.end();
        const execute = async (ops, handles) => {
            const buffer = new Writer().u16(ops.length + 2).bytes(ops);
            for (const handle of handles) buffer.u32(handle);
            const response = await call('Execute', new Writer().u32(3).sized(pack(buffer.finish())).u32(65535).u32(0).finish());
            assert.equal(response.status, 200); assert.equal(response.headers['x-responsecode'], '0');
            const reader = new Reader(response.body);
            assert.equal(reader.u32(), 0); assert.equal(reader.u32(), 0); assert.equal(reader.u32(), 0);
            const result = new Reader(unpack(reader.sized())); assert.equal(reader.u32(), 0); reader.end();
            const operations = new Reader(result.take(result.u16() - 2)), returned = [];
            while (result.offset < result.bytes.length) returned.push(result.u32());
            return { operations, handles: returned };
        };
        const essdn = Buffer.from(dn(box) + '\0');
        const logon = await execute(new Writer().u8(0xfe).u8(0).u8(0).u8(1).u32(4).u32(0).u16(essdn.length).bytes(essdn).finish(), [0xffffffff]);
        assert.equal(logon.operations.u8(), 0xfe); assert.equal(logon.operations.u8(), 0); assert.equal(logon.operations.u32(), 0);
        const overview = await api('mail.overview', { mailbox: prior.mailbox });
        const inbox = overview.folders.find(f => f.type === 2);
        const read = await execute(new Writer().u8(2).u8(0).u8(0).u8(1).u64(fid(box, inbox.id)).u8(0)
            .u8(7).u8(0).u8(1).u16(4096).u16(1).u16(1).u32(0x3001001f).finish(), [...logon.handles, 0xffffffff]);
        assert.deepEqual(read.operations.take(8), Buffer.from('0201000000000000', 'hex'));
        assert.deepEqual(read.operations.take(8), Buffer.from('0701000000000100', 'hex'));
        assert.equal(read.operations.string(true), 'Inbox'); read.operations.end();
        const disconnected = await call('Disconnect', new Writer().u32(0).u32(0).finish());
        assert.equal(disconnected.headers['x-responsecode'], '0');
        await api('revokeDevice', { device: device.id }); revoked = true;
        assert.equal((await call('Connect', new Writer().string(dn(box)).u32(0).u32(1252).u32(1033).u32(1033).u32(0).finish())).status, 401);
        await fs.writeFile(path.join(evidence, 'deployed-mapi.json'), JSON.stringify({ status: 'passed', synthetic: true,
            qualification: 'Bounded protocol subset; not Outlook interoperability', tls: 'strict verification',
            connect: true, logon: true, inboxPropertyRead: true, disconnect: true, revokedCredential: 401 }, null, 2));
        console.log('Deployed MAPI HTTPS Connect/Logon/Inbox property read/Disconnect and credential revocation passed');
    } finally { if (!revoked) await api('revokeDevice', { device: device.id }); }
}
