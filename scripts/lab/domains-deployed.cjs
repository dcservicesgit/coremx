'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { execFile } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const remote = (language, program, input = {}) => new Promise((resolve, reject) => {
    const binary = language === 'node' ? '/opt/coremx-lab/node/bin/node' : 'python3';
    const child = execFile('ssh', ['-F', path.join(root, '.cache/live-acceptance/ssh_config'), 'coremx-lab',
        binary + (language === 'node' ? ' -e ' : ' -c ') + quote(program)],
    { timeout: 60000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(input));
});
const capture = () => remote('python', `import json,pathlib
p=pathlib.Path('/var/lib/coremx-lab-domain-peer')
rows=[json.loads(l) for l in (p/'receipts.jsonl').read_text().splitlines()] if (p/'receipts.jsonl').exists() else []
print(json.dumps({'receipts':[{**r,'mime':(p/r['file']).read_text()} for r in rows],'unavailable':len((p/'unavailable.jsonl').read_text().splitlines()) if (p/'unavailable.jsonl').exists() else 0}))`);
const smtp = input => remote('python', `import base64,ipaddress,json,smtplib,ssl,sys,socket
r=json.load(sys.stdin)
assert ipaddress.ip_address(socket.gethostbyname(r['host'])).is_loopback
c=ssl.create_default_context(cafile='/home/coremxlab/incoming/lab-ca.pem')
with smtplib.SMTP(r['host'],25,timeout=30) as s:
 s.ehlo('mx.beta.coremx.test');plain=s.mail(r['sender'])[0];assert plain==530
 s.starttls(context=c);s.ehlo('mx.beta.coremx.test')
 refused=s.sendmail(r['sender'],[r['recipient']],base64.b64decode(r['bytes']));assert not refused
print(json.dumps({'accepted':True,'starttls':True,'plaintextMailRefused':plain}))`, input);

module.exports = async (page, evidence) => {
    const startedAt = new Date().toISOString();
    const marker = 'coremx-domains-' + Date.now();
    const dns = await remote('node', `const dns=require('node:dns').promises;const r=new dns.Resolver();r.setServers(['127.0.0.2']);
(async()=>{const result={alpha:await r.resolveMx('alpha.coremx.test'),beta:await r.resolveMx('beta.coremx.test'),
 peer:await r.resolve4('mx.beta.coremx.test'),srv:await r.resolveSrv('_autodiscover._tcp.alpha.coremx.test'),
 spf:await r.resolveTxt('beta.coremx.test'),dkim:await r.resolveTxt('lab._domainkey.beta.coremx.test'),dmarc:await r.resolveTxt('_dmarc.beta.coremx.test'),
 ptr:await r.reverse('127.0.0.3'),nullMx:await r.resolveMx('null.coremx.test'),systemLookup:await dns.lookup('mx.beta.coremx.test')};
 try{await r.resolveMx('missing.coremx.test');throw Error('Expected NXDOMAIN')}catch(e){if(e.code!=='ENOTFOUND')throw e;result.missing=e.code}
 console.log(JSON.stringify(result))})().catch(e=>{console.error(e.message);process.exitCode=1});`);
    assert.equal(dns.alpha[0].exchange, 'mx.alpha.coremx.test');
    assert.deepEqual(dns.beta.map(r => r.priority).sort((a,b)=>a-b), [10,20]);
    assert.deepEqual(dns.peer, ['127.0.0.3']); assert.equal(dns.systemLookup.address, '127.0.0.3');
    assert.equal(dns.srv[0].name, 'mail.coremx.test'); assert.equal(dns.srv[0].port, 443);
    assert.ok(dns.spf[0].join('').startsWith('v=spf1 ')); assert.ok(dns.dkim[0].join('').startsWith('v=DKIM1;'));
    assert.ok(dns.dmarc[0].join('').includes('p=reject')); assert.ok(dns.ptr.includes('mx.beta.coremx.test'));
    // c-ares represents the DNS root (null MX exchange) as an empty string.
    assert.ok(['', '.'].includes(dns.nullMx[0].exchange));
    const before = await capture();
    const api = async (handle, data = {}, Controller = 'coremx') => {
        const result = await page.evaluate(async ({ handle, data, Controller }) => {
            const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({ Controller, handle, data, networkOnly: true, suppressAlerts: true });
        }, { handle, data, Controller });
        assert.equal(result.status, 100, 'Guarded domain operation: ' + handle);
        return result.payload;
    };
    const state = await api('list');
    if (!state.domains.some(d => d.name === 'alpha.coremx.test')) await api('createDomain', { domain: 'alpha.coremx.test' });
    const identity = await api('thisdevice', {}, 'auth');
    const box = state.ownedMailboxes.find(m => m.email === 'admin@alpha.coremx.test') ||
        await api('createMailbox', { email: 'admin@alpha.coremx.test', owner: identity.user.eguid, quotaBytes: 67108864 });
    const mail = (handle, data = {}) => api('mail.' + handle, { ...data, mailbox: box.id });
    const folders = (await mail('overview')).folders;
    const sentFolder = folders.find(f => f.type === 5).id, inbox = folders.find(f => f.type === 2).id;
    const outbound = [
        { suffix: 'fallback', to: 'recipient@beta.coremx.test' },
        { suffix: 'implicit', to: 'recipient@implicit.coremx.test' },
        { suffix: 'null', to: 'recipient@null.coremx.test', code: 556 },
        { suffix: 'missing', to: 'recipient@missing.coremx.test', code: 550 },
        { suffix: 'certificate', to: 'recipient@wrongcert.coremx.test', code: 451 }
    ];
    for (const item of outbound) {
        item.subject = marker + '-' + item.suffix;
        const data = { clientId: item.subject, subject: item.subject, text: 'Synthetic DNS/MX body ' + marker, to: item.to };
        await mail('send', data);
        if (item.suffix === 'fallback') await mail('send', data);
    }
    const outcomes = {};
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline && Object.keys(outcomes).length !== outbound.length) {
        const sent = (await mail('list', { folder: sentFolder, query: marker })).items;
        const queued = (await mail('outbox')).items;
        for (const item of outbound) {
            if (outcomes[item.suffix]) continue;
            if (!item.code) {
                const found = sent.filter(m => m.subject === item.subject);
                assert.ok(found.length <= 1, 'No duplicate Sent copy');
                if (found.length) outcomes[item.suffix] = { sent: found[0].id };
            } else {
                const entry = queued.find(m => m.subject === item.subject && m.attempts > 0 && m.status !== 'sending');
                if (!entry) continue;
                const recipient = entry.recipientResults?.[item.to];
                assert.equal(recipient?.code, item.code, item.suffix + ' recipient response');
                assert.equal(recipient.state, item.code === 451 ? 'deferred' : 'rejected');
                outcomes[item.suffix] = { state: recipient.state, code: recipient.code };
                await mail('outbox', { action: 'cancel', id: entry.id });
            }
        }
        if (Object.keys(outcomes).length !== outbound.length) await new Promise(resolve => setTimeout(resolve, 1500));
    }
    assert.equal(Object.keys(outcomes).length, outbound.length, 'All DNS/TLS transport outcomes observed');
    const peer = await capture();
    const receipts = peer.receipts.filter(r => r.mime.includes(marker));
    assert.equal(receipts.length, 2, 'Exactly one fallback and one implicit-MX delivery; failures sent no DATA');
    assert.ok(receipts.every(r => r.tls && r.sender.includes('<admin@alpha.coremx.test>')));
    assert.ok(receipts.every(r => r.mime.includes('Synthetic DNS/MX body ' + marker)));
    assert.ok(peer.unavailable > before.unavailable, 'First-priority MX actually received a connection before fallback');

    const signer = require('../../server/coremx/central')('node_modules/nodemailer/lib/dkim/sign');
    const privateKey = await fs.readFile(path.join(evidence, 'domain-lab/dkim.key'), 'utf8');
    const signed = (suffix, text) => {
        const body = text + '\r\n';
        const header = 'From: sender@beta.coremx.test\r\nTo: ' + box.email + '\r\nSubject: ' + marker + '-' + suffix;
        const headers = header.split('\r\n').map(line => ({ key: line.split(':')[0].toLowerCase(), line }));
        const signature = signer(headers, 'sha256', crypto.createHash('sha256').update(body).digest('base64'),
            { domainName: 'beta.coremx.test', keySelector: 'lab', privateKey });
        assert.ok(signature);
        return signature + '\r\n' + header + '\r\n\r\n' + body;
    };
    // Ensure each run begins with an unknown sender and requires explicit review.
    await mail('inbound', { action: 'removeRule', sender: 'sender@beta.coremx.test' });
    const original = signed('incoming', 'Signed incoming ' + marker);
    const incoming = await smtp({ host: dns.alpha[0].exchange, sender: 'sender@beta.coremx.test', recipient: box.email,
        bytes: Buffer.from(original).toString('base64') });
    const held = (await mail('inbound')).items.find(m => m.subject === marker + '-incoming');
    assert.ok(held, 'Unknown signed sender held for review');
    const review = await mail('inbound', { action: 'read', id: held.id });
    assert.equal(review.authentication.spf.result, 'pass');
    assert.ok(review.authentication.dkim.some(d => d.result === 'pass' && d.domain === 'beta.coremx.test'));
    assert.equal(review.authentication.tls, true);
    await mail('inbound', { action: 'allowSender', id: held.id });
    const approved = (await mail('list', { folder: inbox, query: marker + '-incoming' })).items;
    assert.equal(approved.length, 1);
    const tampered = 'Authentication-Results: forged.coremx.test; spf=pass; dkim=pass\r\n' +
        signed('tampered', 'Original signed body').replace('Original signed body', 'Altered signed body');
    await smtp({ host: dns.alpha[0].exchange, sender: 'spoof@spoof.coremx.test', recipient: box.email,
        bytes: Buffer.from(tampered).toString('base64') });
    const quarantined = (await mail('inbound')).items.find(m => m.subject === marker + '-tampered');
    assert.ok(quarantined, 'Tampering must not bypass a saved sender rule');
    const failed = await mail('inbound', { action: 'read', id: quarantined.id });
    assert.equal(failed.authentication.spf.result, 'fail');
    assert.ok(failed.authentication.dkim.every(d => d.result !== 'pass'));
    assert.equal((await mail('list', { folder: inbox, query: marker + '-tampered' })).items.length, 0);

    const discovery = {};
    for (const protocol of ['eas', 'mapi']) {
        const device = await api('issueDevice', { mailbox: box.id, label: 'Private-domain discovery simulator', protocol });
        try {
            discovery[protocol] = await remote('python', `import base64,json,ssl,sys,urllib.request
r=json.load(sys.stdin);c=ssl.create_default_context(cafile='/home/coremxlab/incoming/lab-ca.pem')
schema='<AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>' if r['protocol']=='mapi' else ''
body=('<Autodiscover><Request><EMailAddress>'+r['email']+'</EMailAddress>'+schema+'</Request></Autodiscover>').encode()
authorization='Basic '+base64.b64encode((r['email']+':'+r['secret']).encode()).decode()
headers={'Authorization':authorization,'Content-Type':'text/xml'}
if r['protocol']=='mapi':headers['X-MapiHttpCapability']='1'
with urllib.request.urlopen(urllib.request.Request('https://autodiscover.alpha.coremx.test/Autodiscover/Autodiscover.xml',data=body,headers=headers),context=c,timeout=20) as response:
 text=response.read().decode();expected='https://mail.coremx.test/mapi/emsmdb/?MailboxId='+r['mailbox'] if r['protocol']=='mapi' else 'https://mail.coremx.test/Microsoft-Server-ActiveSync'
 print(json.dumps({'status':response.status,'endpointPresent':expected in text}))`, { email: box.email, secret: device.secret, protocol, mailbox: box.id });
            assert.equal(discovery[protocol].status, 200); assert.equal(discovery[protocol].endpointPresent, true);
        } finally { await api('revokeDevice', { device: device.id }); }
    }
    const report = { status: 'passed', synthetic: true, marker, startedAt, mailbox: box.id,
        qualification: 'Private DNS/SMTP peers on one VM; no public provider or real-client acceptance',
        dns, transport: outcomes, peerReceipts: receipts.map(({ id, sha256, tls }) => ({ id, sha256, tls })),
        firstMxConnections: peer.unavailable - before.unavailable, incoming,
        signedIncoming: { spf: 'pass', dkim: 'pass', approved: approved[0].id },
        tampered: { spf: 'fail', dkim: 'fail', held: quarantined.id, forgedHeaderIgnored: true }, discovery,
        dmarc: 'Published and resolved; DMARC enforcement/reporting is not implemented' };
    await fs.writeFile(path.join(evidence, 'deployed-domains.json'), JSON.stringify(report, null, 2));
    console.log('Private DNS/MX/SRV, STARTTLS delivery/fallback, negative routes/certificate, SPF/DKIM/tamper and discovery passed');
};
