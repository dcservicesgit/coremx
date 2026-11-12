'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { simpleParser } = require('mailparser');
const root = path.resolve(__dirname, '../..');
const ssh = async command => (await execFile('ssh', ['-F', path.join(root, '.cache/live-acceptance/ssh_config'),
    'coremx-lab', command], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 })).stdout;

module.exports = async (page, evidence) => {
    const marker = 'coremx-lab-' + Date.now();
    const result = await page.evaluate(async marker => {
        const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
        const call = async (handle, data = {}, Controller = 'coremx') => {
            const response = await app.$dcsajax({ Controller, handle, data, networkOnly: true, suppressAlerts: true });
            if (response.status !== 100) throw new Error(handle + ': ' + JSON.stringify(response));
            return response.payload;
        };
        const identity = await call('thisdevice', {}, 'auth');
        const state = await call('list');
        if (!state.domains.some(d => d.name === 'mail.coremx.test'))
            await call('createDomain', { domain: 'mail.coremx.test' });
        const box = state.ownedMailboxes.find(b => b.email === 'admin@mail.coremx.test') ||
            await call('createMailbox', { email: 'admin@mail.coremx.test', owner: identity.user.eguid, quotaBytes: 67108864 });
        const mail = (handle, data = {}) => call('mail.' + handle, { ...data, mailbox: box.id });
        const overview = await mail('overview');
        const attachmentText = 'Synthetic attachment ' + marker + '\n';
        const upload = await mail('upload', { index: 0, filename: marker + '.txt', contentType: 'text/plain', base64: btoa(attachmentText) });
        const submission = { clientId: marker, subject: marker, text: 'Synthetic outgoing body ' + marker,
            to: 'recipient@capture.coremx.test', attachments: [{ upload: upload.id }] };
        await mail('send', submission);
        await mail('send', submission); // Same submission ID must not send a second message.
        const contact = await mail('contacts', { action: 'save', firstName: marker, lastName: 'Synthetic', email: 'contact@capture.coremx.test' });
        const contacts = await mail('contacts');
        if (!contacts.items.some(c => c.id === contact.id && c.firstName === marker)) throw new Error('Contact readback mismatch');
        const start = new Date(Date.now() + 86400000).toISOString();
        const end = new Date(Date.parse(start) + 3600000).toISOString();
        const event = await mail('calendarSave', { clientId: marker, subject: marker, start, end, timeZone: 'Europe/London', attendees: [] });
        const events = await mail('calendarList', { from: start, to: end });
        if (!events.items.some(e => e.id === event.id && e.subject === marker)) throw new Error('Calendar readback mismatch');
        const sentFolder = overview.folders.find(f => f.type === 5);
        let sent;
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
            const listing = await mail('list', { folder: sentFolder.id, query: marker });
            if (listing.items.length > 1) throw new Error('Duplicate sent message');
            if (listing.items.length === 1) { sent = await mail('read', { id: listing.items[0].id, peek: true }); break; }
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        if (!sent || !sent.text.includes(marker) || sent.attachments.length !== 1) throw new Error('Sent message or attachment missing');
        const downloaded = await mail('attachment', { id: sent.id, index: 0 });
        if (atob(downloaded.base64) !== attachmentText) throw new Error('Sent attachment mismatch');
        return { mailbox: box.id, sent: sent.id, contact: contact.id, event: event.id, marker, attachmentText };
    }, marker);

    // The SMTP peer fsyncs message + receipt before acknowledging DATA. Check actual MIME delivery.
    const capture = JSON.parse(await ssh(`python3 -c 'import json,pathlib; print(json.dumps([{**json.loads(l),"mime":(p/(json.loads(l)["id"]+".eml")).read_text()} for p in [pathlib.Path("/var/lib/coremx-lab-capture"),pathlib.Path("/var/lib/coremx-lab-domain-peer")] if (p/"receipts.jsonl").exists() for l in (p/"receipts.jsonl").read_text().splitlines()]))'`));
    const received = [];
    for (const receipt of capture) {
        const parsed = await simpleParser(receipt.mime);
        if (parsed.subject !== marker) continue;
        assert.ok(receipt.sender.includes('<admin@mail.coremx.test>'));
        assert.ok(receipt.recipients.some(recipient => recipient.includes('<recipient@capture.coremx.test>')));
        assert.ok(parsed.text.includes('Synthetic outgoing body ' + marker));
        assert.equal(parsed.attachments.length, 1);
        assert.equal(parsed.attachments[0].content.toString(), result.attachmentText);
        received.push({ id: receipt.id, sha256: receipt.sha256, bytes: receipt.bytes });
    }
    assert.equal(received.length, 1, 'Exactly one SMTP receipt for retried submission');
    // Submit a separate MIME message to the actual inbound worker, then review/approve through HTTPS.
    await ssh(`python3 - <<'PY'
import smtplib,socket,ssl
from email.message import EmailMessage
try:socket.gethostbyname('mx.alpha.coremx.test');host,port='mx.alpha.coremx.test',25
except socket.gaierror:host,port='127.0.0.1',2525
m=EmailMessage();m['From']='sender@inbound.coremx.test';m['To']='admin@mail.coremx.test';m['Subject']='inbound-${marker}'
m.set_content('Synthetic inbound body ${marker}');m.add_attachment(b'Synthetic inbound attachment ${marker}',maintype='application',subtype='octet-stream',filename='inbound.txt')
with smtplib.SMTP(host,port,timeout=30) as client:
 client.ehlo()
 if client.has_extn('starttls'):client.starttls(context=ssl.create_default_context(cafile='/home/coremxlab/incoming/lab-ca.pem'));client.ehlo()
 client.send_message(m)
PY`);
    const inbound = await page.evaluate(async ({ marker, mailbox }) => {
        const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
        const mail = async (handle, data = {}) => {
            const response = await app.$dcsajax({ Controller: 'coremx', handle: 'mail.' + handle,
                data: { ...data, mailbox }, networkOnly: true, suppressAlerts: true });
            if (response.status !== 100) throw new Error(handle + ': ' + JSON.stringify(response));
            return response.payload;
        };
        let held;
        for (let n = 0; n < 30 && !held; n++) {
            held = (await mail('inbound')).items.find(m => m.subject === 'inbound-' + marker);
            if (!held) await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (!held) throw new Error('Inbound message not held for review');
        const review = await mail('inbound', { action: 'read', id: held.id });
        if (!review.text.includes(marker)) throw new Error('Inbound review mismatch');
        await mail('inbound', { action: 'approve', id: held.id });
        if ((await mail('inbound')).items.some(m => m.id === held.id)) throw new Error('Approval did not remove quarantine record');
        const inbox = (await mail('overview')).folders.find(f => f.type === 2);
        const items = (await mail('list', { folder: inbox.id, query: 'inbound-' + marker })).items;
        if (items.length !== 1) throw new Error('Expected one approved Inbox message');
        const read = await mail('read', { id: items[0].id, peek: true });
        if (!read.text.includes(marker) || read.attachments.length !== 1) throw new Error('Inbound body/attachment missing');
        const attachment = await mail('attachment', { id: read.id, index: 0 });
        if (atob(attachment.base64) !== 'Synthetic inbound attachment ' + marker) throw new Error('Inbound attachment mismatch');
        return { id: read.id, reviewed: true, attachmentVerified: true };
    }, result);
    const report = { synthetic: true, status: 'passed', marker, mailbox: result.mailbox, sent: result.sent,
        contact: result.contact, event: result.event, smtpReceipts: received, inbound };
    await fs.writeFile(path.join(evidence, 'deployed-mailflow.json'), JSON.stringify(report, null, 2));
    console.log('Deployed send/retry/SMTP receipt, inbound review/approval, attachments and contacts/calendar passed');
};

module.exports.verify = async (page, evidence) => {
    const prior = JSON.parse(await fs.readFile(path.join(evidence, 'deployed-mailflow.json'), 'utf8'));
    try {
        const load = JSON.parse(await fs.readFile(path.join(evidence, 'deployed-bounded-load.json'), 'utf8'));
        prior.load = { marker: load.marker, messages: load.messages };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const verified = await page.evaluate(async prior => {
        const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
        const call = async (handle, data = {}) => {
            const response = await app.$dcsajax({ Controller: 'coremx', handle: 'mail.' + handle,
                data: { ...data, mailbox: prior.mailbox }, networkOnly: true, suppressAlerts: true });
            if (response.status !== 100) throw new Error(handle + ': ' + JSON.stringify(response));
            return response.payload;
        };
        for (const id of [prior.sent, prior.inbound.id]) {
            const message = await call('read', { id, peek: true });
            if (!message.text.includes(prior.marker) || message.attachments.length !== 1) throw new Error('Recovered message mismatch');
            const attachment = await call('attachment', { id, index: 0 });
            if (!atob(attachment.base64).includes(prior.marker)) throw new Error('Recovered attachment mismatch');
        }
        const contact = (await call('contacts')).items.find(c => c.id === prior.contact);
        if (contact?.firstName !== prior.marker) throw new Error('Recovered contact mismatch');
        const event = await call('calendarGet', { id: prior.event });
        if (event.calendar?.subject !== prior.marker) throw new Error('Recovered event mismatch');
        let loadMessages = 0;
        if (prior.load) {
            for (let offset = 0; ; offset += 50) {
                const held = await call('inbound', { offset });
                loadMessages += held.items.filter(m => m.subject.startsWith(prior.load.marker + '-')).length;
                if (offset + 50 >= held.total) break;
            }
            if (loadMessages !== prior.load.messages) throw new Error('Recovered load-message count mismatch');
        }
        return { messages: 2, attachments: 2, contacts: 1, events: 1, loadMessages };
    }, prior);
    await fs.writeFile(path.join(evidence, 'deployed-recovery-readback.json'), JSON.stringify({ status: 'passed', marker: prior.marker, verified, at: new Date().toISOString() }, null, 2));
    console.log('Existing deployed mailbox, attachments, contacts and calendar verified after recovery');
};

module.exports.load = async (page, evidence) => {
    const prior = JSON.parse(await fs.readFile(path.join(evidence, 'deployed-mailflow.json'), 'utf8'));
    const marker = 'coremx-load-' + Date.now();
    const measured = JSON.parse(await ssh(`python3 - <<'PY'
import concurrent.futures,json,smtplib,socket,ssl,time,urllib.request
from email.message import EmailMessage
assert __import__('socket').gethostname()=='coremx-lab'
context=ssl.create_default_context(cafile='/home/coremxlab/incoming/lab-ca.pem')
try:socket.gethostbyname('mx.alpha.coremx.test');host,port='mx.alpha.coremx.test',25
except socket.gaierror:host,port='127.0.0.1',2525
def submit(i):
 start=time.monotonic();m=EmailMessage();m['From']='sender@load.coremx.test';m['To']='admin@mail.coremx.test';m['Subject']='${marker}-'+str(i);m.set_content('Synthetic bounded load message '+str(i))
 with smtplib.SMTP(host,port,timeout=30) as client:
  client.ehlo()
  if client.has_extn('starttls'):client.starttls(context=context);client.ehlo()
  client.send_message(m)
 return time.monotonic()-start
def health():
 values=[]
 for i in range(20):
  start=time.monotonic()
  with urllib.request.urlopen('https://mail.coremx.test/healthz',context=context,timeout=10) as response:assert json.load(response)['ready']
  values.append(time.monotonic()-start);time.sleep(0.1)
 return values
start=time.monotonic()
with concurrent.futures.ThreadPoolExecutor(max_workers=1) as monitor, concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
 observer=monitor.submit(health);futures=[pool.submit(submit,i) for i in range(40)]
 durations=[f.result() for f in futures];health_times=observer.result()
durations.sort();health_times.sort()
print(json.dumps({'messages':40,'smtpConcurrencyAtMost':2,'elapsedSeconds':round(time.monotonic()-start,3),'smtpP95Seconds':round(durations[37],3),'healthChecks':len(health_times),'healthP95Seconds':round(health_times[18],3),'errors':0}))
PY`));
    const count = await page.evaluate(async ({ marker, mailbox }) => {
        const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
        let count = 0;
        for (let offset = 0; ; offset += 50) {
            const response = await app.$dcsajax({ Controller: 'coremx', handle: 'mail.inbound',
                data: { mailbox, offset }, networkOnly: true, suppressAlerts: true });
            if (response.status !== 100) throw new Error('Review reconciliation failed');
            count += response.payload.items.filter(m => m.subject.startsWith(marker + '-')).length;
            if (offset + 50 >= response.payload.total) break;
        }
        return count;
    }, { marker, mailbox: prior.mailbox });
    assert.equal(count, 40, 'Reconcile every acknowledged load message through the authenticated API');
    await fs.writeFile(path.join(evidence, 'deployed-bounded-load.json'), JSON.stringify({ status: 'passed', synthetic: true,
        qualification: 'Bounded smoke load, not production capacity or soak acceptance', marker, reconciled: count, ...measured }, null, 2));
    console.log('Bounded deployed SMTP/HTTPS load passed; all 40 acknowledged messages reconciled');
};
