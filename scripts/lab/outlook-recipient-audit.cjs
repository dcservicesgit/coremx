'use strict';
// Only the owned private Outlook lab, using the ordinary passkey-authorized API.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { simpleParser } = require('mailparser');
const {fid}=require('../../server/coremx/mapi-identifiers');
const normalize = value => String(value || '').replace(/\s/g, '');
module.exports = async (page, evidence, mode = 'audit') => {
    assert.equal(new URL(page.url()).hostname, 'mail.coremx.test');
    assert.ok(['restore-weekly-series', 'audit-calendar-recurrence', 'audit-calendar-trash', 'web-edit-calendar-location', 'quarantine-calendar-note', 'audit-calendar', 'web-edit-clean-contact-company-cycle', 'web-edit-keyboard-contact-company', 'web-edit-clean-contact-company', 'audit-contact-trash', 'web-edit-contact-company-cycle', 'web-edit-contact-company-third', 'web-edit-contact-company-again', 'web-edit-contact-company', 'audit-contacts', 'prepare', 'prepare-uncached-resolution', 'audit', 'approve', 'seed-reply-all', 'approve-reply-source', 'approve-reply-all', 'seed-count', 'approve-count', 'approve-directory', 'approve-resolution', 'approve-uncached-resolution', 'web-edit-metadata', 'web-clear-metadata', 'approve-change-key'].includes(mode));
    const root = path.join(evidence, 'windows');
    const credential = JSON.parse(await fs.readFile(path.join(root, 'outlook-device.json'), 'utf8'));
    assert.equal(credential.synthetic, true);
    assert.equal(credential.email, 'admin@alpha.coremx.test');
    const call = async (handle, data = {}) => {
        const result = await page.evaluate(async ({ handle, data }) => {
            const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({ Controller: 'coremx', handle, data, networkOnly: true, suppressAlerts: true });
        }, { handle, data });
        assert.equal(result.status, 100, 'Owned Outlook recipient fixture API');
        return result.payload;
    };
    const mail = (box, handle, data = {}) => call('mail.' + handle, { ...data, mailbox: box.id });
    const state = await call('list');
    assert.equal(state.admin, true);
    const primary = state.ownedMailboxes.find(box => box.id === credential.mailbox);
    assert.equal(primary?.email, credential.email);
    if(mode==='restore-weekly-series')return require('./outlook-weekly-restore.cjs')(root,credential,primary,mail);
    if(mode==='audit-calendar-trash')return require('./outlook-calendar-trash-audit.cjs')(root,credential,primary,mail);
    if(mode==='web-edit-calendar-location') {
        const fixture=JSON.parse(await fs.readFile(path.join(root,'outlook-calendar-fixture-20261116.json'),'utf8'));
        assert.equal(fixture.owner,'coremx-outlook-20261115');assert.equal(fixture.synthetic,true);
        const audit=require('./outlook-calendar-audit.cjs'),before=await audit(root,credential,primary,mail);assert.equal(before.apiCount,1);
        const item=before.items[0],expected=fixture.item;
        for(const key of ['idSha256','mapiMessageIdSha256','uidSha256','subject','start','end','notesSha256','allDay','busy','reminder'])assert.equal(item[key],expected[key]);
        assert.equal(item.location,'CoreMX Lab London');
        const list=await mail(primary,'calendarList',{from:'2026-11-16T00:00:00Z',to:'2026-11-20T00:00:00Z'});assert.equal(list.items.length,1);
        const entry=list.items[0];assert.equal(crypto.createHash('sha256').update(entry.id).digest('hex'),expected.idSha256);
        const current=await mail(primary,'calendarGet',{id:entry.id});assert.equal(current.revision,item.revision);assert.deepEqual(current.calendar.attendees,[]);
        assert.equal((await mail(primary,'outbox')).total,0);
        await mail(primary,'calendarSave',{id:entry.id,revision:item.revision,location:'CoreMX Lab London / shared edit'});
        const after=await audit(root,credential,primary,mail);assert.equal(after.apiCount,1);assert.equal(after.mapiCount,1);
        for(const key of ['idSha256','mapiMessageIdSha256','uidSha256','subject','start','end','notesSha256','allDay','busy','reminder','htmlSha256'])assert.equal(after.items[0][key],item[key]);
        assert.equal(after.items[0].location,'CoreMX Lab London / shared edit');assert.ok(after.items[0].revision>item.revision);
        assert.equal((await mail(primary,'outbox')).total,0);return after;
    }
    if(['restore-weekly-series', 'audit-calendar-recurrence','audit-calendar','quarantine-calendar-note'].includes(mode))return require('./outlook-calendar-audit.cjs')(root,credential,primary,mail,mode);
    if(mode==='audit-contacts')return require('./outlook-contacts-audit.cjs')(root,credential,primary,mail);
    if(mode==='audit-contact-trash')return require('./outlook-contact-trash-audit.cjs')(root,credential,primary,mail);
    if(['web-edit-clean-contact-company','web-edit-keyboard-contact-company','web-edit-clean-contact-company-cycle'].includes(mode)) {
        const keyboard=mode==='web-edit-keyboard-contact-company',cycle=mode==='web-edit-clean-contact-company-cycle';
        const fixture=JSON.parse(await fs.readFile(path.join(root,'outlook-contact-codepage-fixture-20261116.json'),'utf8'));
        assert.equal(fixture.owner,'coremx-outlook-20261115');assert.equal(fixture.synthetic,true);
        const audit=require('./outlook-contacts-audit.cjs'),before=await audit(root,credential,primary,mail);assert.equal(before.apiCount,2);assert.equal(before.mapiCount,2);
        const expected=fixture.item,item=before.items.find(item=>item.idSha256===expected.idSha256);assert.ok(item);
        for(const key of ['mapiMessageIdSha256','firstName','lastName','email','notesSha256','internetCodepage'])assert.equal(item[key],expected[key]);
        if(cycle)assert.ok(['CoreMX codepage acceptance / shared edit','CoreMX codepage acceptance / shared edit 2'].includes(item.company));
        else assert.equal(item.company,keyboard?'CoreMX native keyboard company':expected.company);
        const current=(await mail(primary,'contacts')).items,contact=current.find(contact=>crypto.createHash('sha256').update(contact.id).digest('hex')===expected.idSha256);
        const nextCompany=cycle?'CoreMX codepage acceptance / shared edit'+(item.company.endsWith(' 2')?'':' 2'):
            keyboard?'CoreMX keyboard company / shared edit':'CoreMX codepage acceptance / shared edit';
        assert.equal(contact.revision,item.revision);await mail(primary,'contacts',{...contact,action:'save',company:nextCompany});
        const after=await audit(root,credential,primary,mail);assert.equal(after.apiCount,2);assert.equal(after.mapiCount,2);
        const changed=after.items.find(item=>item.idSha256===expected.idSha256);assert.equal(changed.company,nextCompany);
        for(const key of ['mapiMessageIdSha256','notesSha256','rtfSha256','internetCodepage'])assert.equal(changed[key],item[key]);assert.notEqual(changed.changeKeySha256,item.changeKeySha256);
        for(const prior of before.items.filter(item=>item.idSha256!==expected.idSha256))assert.deepEqual(after.items.find(item=>item.idSha256===prior.idSha256),prior);
        return;
    }
    if(['web-edit-contact-company','web-edit-contact-company-again','web-edit-contact-company-third','web-edit-contact-company-cycle'].includes(mode)) {
        const planned=JSON.parse(await fs.readFile(path.join(root,'outlook-contact-fixture-20261116.json'),'utf8'));
        assert.equal(planned.owner,'coremx-outlook-20261115');assert.equal(planned.synthetic,true);
        const before=await require('./outlook-contacts-audit.cjs')(root,credential,primary,mail);
        assert.equal(before.apiCount,1);assert.equal(before.mapiCount,1);const item=before.items[0];
        const transition={'web-edit-contact-company':['native edit','shared edit'],'web-edit-contact-company-again':['shared edit','shared edit 2'],'web-edit-contact-company-third':['shared edit 2','shared edit 3']}[mode];
        let expectedCompany,nextCompany;
        if(transition){expectedCompany='CoreMX café Lab / '+transition[0];nextCompany='CoreMX café Lab / '+transition[1];}
        else {assert.ok(['CoreMX café Lab / shared edit 3','CoreMX café Lab / shared edit 4'].includes(item.company));expectedCompany=item.company;nextCompany='CoreMX café Lab / shared edit '+(item.company.endsWith('3')?'4':'3');}
        for(const [key,value] of Object.entries(planned.identity))assert.equal(item[key],value);
        assert.equal(item.firstName,'Zoë');assert.equal(item.lastName,'CoreMXContact20261116');
        assert.equal(item.company,expectedCompany);assert.equal(item.email,planned.email);assert.equal(item.phone,planned.phone);
        assert.equal(item.notes.replace(/\n$/,''),planned.notes);
        const current=(await mail(primary,'contacts')).items;assert.equal(current.length,1);
        const contact=current[0];assert.equal(crypto.createHash('sha256').update(contact.id).digest('hex'),planned.identity.idSha256);
        assert.equal(contact.revision,item.revision);
        await mail(primary,'contacts',{...contact,action:'save',company:nextCompany});
        const after=await require('./outlook-contacts-audit.cjs')(root,credential,primary,mail);
        assert.equal(after.apiCount,1);assert.equal(after.mapiCount,1);
        assert.equal(after.items[0].idSha256,item.idSha256);assert.equal(after.items[0].notesSha256,item.notesSha256);
        assert.equal(after.items[0].company,nextCompany);return;
    }
    const filename = path.join(root, 'outlook-recipient-mailboxes.json');
    let fixture;
    try { fixture = JSON.parse(await fs.readFile(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (mode === 'prepare' && !fixture) {
        const boxes = [{ role: 'to', id: primary.id, email: primary.email }];
        for (const role of ['cc', 'bcc']) {
            const email = 'outlook-' + role + '-20261115@alpha.coremx.test';
            assert.equal(state.mailboxes.some(box => box.email === email), false, 'Preserve any pre-existing mailbox');
            boxes.push({ role, id: null, email });
        }
        fixture = { owner: 'coremx-outlook-20261115', synthetic: true, mailboxOwner: primary.owner, boxes };
        // Retain the exact plan before mutation so an interrupted setup can resume.
        await fs.writeFile(filename, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    }
    if (mode === 'prepare') {
        assert.equal(fixture?.owner, 'coremx-outlook-20261115');
        assert.equal(fixture.mailboxOwner, primary.owner);
        for (const planned of fixture.boxes.filter(box => box.role !== 'to' && !box.id)) {
            assert.equal(planned.email, 'outlook-' + planned.role + '-20261115@alpha.coremx.test');
            assert.ok(['cc', 'bcc'].includes(planned.role));
            const existing = state.mailboxes.find(box => box.email === planned.email);
            const box = existing || await call('createMailbox', { email: planned.email, owner: primary.owner, quotaBytes: 8 * 1024 * 1024 });
            assert.equal(box.email, planned.email);
            assert.equal(box.owner, primary.owner);
            assert.equal(box.quotaBytes, 8 * 1024 * 1024);
            planned.id = box.id;
            await fs.writeFile(filename + '.next', JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600 });
            await fs.rename(filename + '.next', filename);
        }
    }
    assert.equal(fixture?.owner, 'coremx-outlook-20261115');
    assert.equal(fixture.synthetic, true);
    assert.ok([3,4].includes(fixture.boxes.length));
    if(mode === 'prepare-uncached-resolution') {
        assert.equal(fixture.mailboxOwner, primary.owner);
        const email='outlook-resolve-20261116@alpha.coremx.test';
        let planned=fixture.boxes.find(box=>box.role==='resolution');
        if(!planned) {
            assert.equal(state.mailboxes.some(box=>box.email===email),false,'Preserve pre-existing resolution mailbox');
            planned={role:'resolution',id:null,email};fixture.boxes.push(planned);
            await fs.writeFile(filename+'.next',JSON.stringify(fixture,null,2)+'\n',{mode:0o600});await fs.rename(filename+'.next',filename);
        }
        assert.equal(planned.email,email);
        if(!planned.id) {
            const box=state.mailboxes.find(box=>box.email===email)||await call('createMailbox',{email,owner:primary.owner,quotaBytes:8*1024*1024});
            assert.equal(box.owner,primary.owner);assert.equal(box.email,email);assert.equal(box.quotaBytes,8*1024*1024);
            planned.id=box.id;
            await fs.writeFile(filename+'.next',JSON.stringify(fixture,null,2)+'\n',{mode:0o600});await fs.rename(filename+'.next',filename);
        }
    }
    const current = await call('list');
    for (const box of fixture.boxes) {
        const owned = current.ownedMailboxes.find(item => item.id === box.id);
        assert.equal(owned?.email, box.email);
        assert.equal(owned.owner, primary.owner);
        assert.equal(owned.enabled, true);
    }
    const expected = role => fixture.boxes.find(box => box.role === role).email;
    const definitions = [
        { key: 'recipients', subject: 'CoreMX Outlook recipient acceptance 20261115', text: 'CoreMX To Cc Bcc proof: café — Zoë 🌍.', sender: 'to', to: ['to'], cc: ['cc'], bcc: ['bcc'], attachments: 1 },
        { key: 'reply-all-source', subject: 'CoreMX Outlook reply all source 20261115', text: 'CoreMX reply all source proof: café — Zoë 🌍.', sender: 'cc', to: ['to'], cc: ['bcc'], bcc: [], attachments: 0 },
        { key: 'reply-all', subject: 'RE: CoreMX Outlook reply all source 20261115', text: 'CoreMX reply all source proof: café — Zoë 🌍.', comment: 'CoreMX native reply all proof.', sender: 'to', to: ['cc'], cc: ['bcc'], bcc: [], attachments: 0 },
        { key: 'live-count', subject: 'CoreMX Outlook live count acceptance 20261115', text: 'CoreMX live count proof: café — Zoë 🌍.', sender: 'cc', to: ['to'], cc: [], bcc: [], attachments: 0 },
        { key: 'directory-recipient', subject: 'CoreMX Outlook directory recipient acceptance 20261116', text: 'CoreMX native GAL recipient proof: café — Zoë 🌍.', sender: 'to', to: ['cc'], cc: [], bcc: [], attachments: 0 },
        { key: 'change-key-submission', subject: 'CoreMX Outlook change key acceptance 20261116', text: 'CoreMX native change key proof: café — Zoë 🌍.', sender: 'to', to: ['to'], cc: [], bcc: [], attachments: 0 },
        { key: 'name-resolution', subject: 'CoreMX Outlook name resolution acceptance 20261116', text: 'CoreMX native name resolution proof: café — Zoë 🌍.', sender: 'to', to: ['bcc'], cc: [], bcc: [], attachments: 0 },
        ...(fixture.boxes.some(box=>box.role==='resolution')?[{key:'uncached-resolution',subject:'CoreMX Outlook uncached resolution acceptance 20261116',text:'CoreMX native uncached resolution proof: café — Zoë 🌍.',sender:'to',to:['resolution'],cc:[],bcc:[],attachments:0}]:[])
    ];
    if (['seed-reply-all', 'seed-count'].includes(mode)) {
        const source = definitions.find(item => item.key === (mode === 'seed-count' ? 'live-count' : 'reply-all-source')), sender = fixture.boxes.find(box => box.role === source.sender);
        const queued = await mail(sender, 'send', { clientId: mode === 'seed-count' ? 'outlook-live-count-20261115' : 'outlook-reply-all-source-20261115',
            to: expected('to'), cc: source.cc.map(expected).join(',') || undefined, subject: source.subject, text: source.text });
        assert.equal(queued.queued, true);
    }
    const sourceBox = fixture.boxes.find(box => box.role === 'cc');
    const sourceFolders = (await mail(sourceBox, 'overview')).folders;
    const sourceSent = (await mail(sourceBox, 'list', { limit: 100 })).items.filter(item =>
        item.subject === definitions[1].subject && sourceFolders.find(folder => folder.id === item.folder)?.type === 5);
    assert.ok(sourceSent.length <= 1, 'Idempotent reply-all source submission');
    let sourceMessageId;
    if (sourceSent.length) {
        const raw = await mail(sourceBox, 'raw', { id: sourceSent[0].id, offset: 0 });
        const bytes = Buffer.from(raw.base64, 'base64');assert.equal(bytes.length, raw.total);
        sourceMessageId = (await simpleParser(bytes)).messageId;
    }
    const approving = { approve: 'recipients', 'approve-reply-source': 'reply-all-source', 'approve-reply-all': 'reply-all', 'approve-count': 'live-count', 'approve-directory': 'directory-recipient', 'approve-resolution': 'name-resolution','approve-uncached-resolution':'uncached-resolution','approve-change-key':'change-key-submission' }[mode];
    const addresses = value => (value?.value || []).map(row => row.address.toLowerCase()).sort();
    const matchesBody = (body, definition) => definition.comment
        ? normalize(body).startsWith(normalize(definition.comment)) && normalize(body).includes(normalize(definition.text))
        : normalize(body) === normalize(definition.text);
    if(['web-edit-metadata','web-clear-metadata'].includes(mode)) {
        const definition=definitions.find(d=>d.key==='live-count'),folders=(await mail(primary,'overview')).folders;
        const items=(await mail(primary,'list',{limit:100})).items.filter(i=>i.subject===definition.subject&&folders.find(f=>f.id===i.folder)?.type===2);
        assert.equal(items.length,1,'Only the unique owned received metadata fixture');
        const read=await mail(primary,'read',{id:items[0].id,peek:true});
        assert.equal(matchesBody(read.text,definition),true);assert.ok(read.from.includes(expected('cc')));assert.ok(read.to.includes(expected('to')));
        await mail(primary,'mutate',{ids:[items[0].id],action:'label',value:mode==='web-clear-metadata'?[]:['CoreMX web proof café — Zoë']});
        await mail(primary,'mutate',{ids:[items[0].id],action:'star',value:mode!=='web-clear-metadata'});
    }
    let approved = 0;
    const boxes = [];
    for (const box of fixture.boxes) {
        const inbound = await mail(box, 'inbound');
        const holds = [];
        for (const definition of definitions) {
            let held = inbound.items.filter(item => item.subject === definition.subject && item.sender === expected(definition.sender));
            assert.ok(held.length <= 1, 'No duplicate recipient delivery');
            if (approving === definition.key && [...definition.to, ...definition.cc, ...definition.bcc].includes(box.role)) {
                assert.equal(held.length, 1, 'Approve only the unique synthetic message per recipient');
                const read = await mail(box, 'inbound', { action: 'read', id: held[0].id });
                assert.equal(matchesBody(read.text, definition), true);
                assert.equal((await mail(box, 'inbound', { action: 'approve', id: read.id })).approved, true);
                approved++;
                held = [];
            }
            holds.push({ fixture: definition.key, count: held.length });
        }
        const folders = (await mail(box, 'overview')).folders;
        const copyFolders=folders.filter(folder=>folder.name==='CoreMX Outlook copy proof 20261115');
        assert.ok(copyFolders.length<=1,'Unambiguous owned copy-test folder');
        const copyFolder=copyFolders[0];
        const list = await mail(box, 'list', { limit: 100 });
        const items = [];
        for (const item of list.items.filter(item => definitions.some(definition => definition.subject === item.subject))) {
            const definition = definitions.find(definition => definition.subject === item.subject);
            await mail(box, 'read', { id: item.id, peek: true });
            const raw = await mail(box, 'raw', { id: item.id, offset: 0 });
            const bytes = Buffer.from(raw.base64, 'base64');
            assert.equal(bytes.length, raw.total, 'Complete bounded synthetic recipient fixture');
            const parsed = await simpleParser(bytes, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
            const folderType = folders.find(folder => folder.id === item.folder)?.type, sent = folderType === 5;
            const body = parsed.text || await page.evaluate(html => new DOMParser().parseFromString(html, 'text/html').body.textContent, parsed.html || '');
            const attachments = parsed.attachments.map(file => ({ bytes: file.content.length,
                sha256: crypto.createHash('sha256').update(file.content).digest('hex'),
                filenamePreserved: file.filename === 'CoreMX attachment proof — café.bin' }));
            const headerMatches = (header, roles) => JSON.stringify(addresses(header)) === JSON.stringify(roles.map(expected).sort());
            const mapi=definition.key==='live-count'&&box.role==='to'&&folderType===2 ? await require('./outlook-mapi-audit.cjs')(page,credential,item) : undefined;
            items.push({ fixture: definition.key, folderType, sent, draft: item.draft,read:item.read,date:item.date,
                ...(mapi?{mapi}:{}),
                ...(['live-count'].includes(definition.key)?{starred:item.starred,labels:item.labels}:{}),
                itemIdSha256: crypto.createHash('sha256').update(item.id).digest('hex'),
                mapiMessageIdSha256:crypto.createHash('sha256').update(fid(box,item.id).toString()).digest('hex'),
                mapiFolderIdSha256:crypto.createHash('sha256').update(fid(box,item.folder).toString()).digest('hex'),
                mimeSha256: crypto.createHash('sha256').update(bytes).digest('hex'), bodyMatches: matchesBody(body, definition),
                fromMatches: headerMatches(parsed.from, [definition.sender]),
                toMatches: headerMatches(parsed.to, definition.to), ccMatches: headerMatches(parsed.cc, definition.cc),
                ...(['name-resolution','directory-recipient','uncached-resolution','change-key-submission'].includes(definition.key)?{toAddressCount:addresses(parsed.to).length,toOwnedRoles:fixture.boxes.filter(candidate=>addresses(parsed.to).includes(candidate.email)).map(candidate=>candidate.role)}:{}),
                bccMatches: sent ? headerMatches(parsed.bcc, definition.bcc) : !parsed.headers.has('bcc'),
                attachmentCountMatches: attachments.length === definition.attachments,
                ...(definition.key === 'reply-all' ? { threadingMatches: !!sourceMessageId && parsed.inReplyTo === sourceMessageId &&
                    (Array.isArray(parsed.references) ? parsed.references : [parsed.references]).includes(sourceMessageId) } : {}), attachments });
        }
        const queue = await mail(box, 'outbox');
        boxes.push({ role: box.role, holds, fixtureCount: items.length, items,
            copyFolder:copyFolder?{type:copyFolder.type,count:copyFolder.count,unread:copyFolder.unread,parentIsInbox:folders.find(folder=>folder.id===copyFolder.parent)?.type===2}:null,
            folderCounts: folders.filter(folder => [2,3,4,5].includes(folder.type)).map(folder => ({ type: folder.type, count: folder.count, unread: folder.unread })), outboxCount: queue.total,
            pending: queue.items.filter(item => definitions.some(definition => definition.subject === item.subject)).map(item => ({ status: item.status, attempts: item.attempts, code: item.lastError?.code || null })) });
    }
    const report = { at: new Date().toISOString(), synthetic: true, mode, approved, boxes };
    const name = 'outlook-recipient-audit-' + Date.now() + '.json';
    await fs.writeFile(path.join(root, name), JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ recipientAudit: name, ...report }));
};
