'use strict';
// Audits, with optional exact-fixture-only approval or failed-queue recovery,
// through the passkey-authorized lab session. No sender rule/policy is changed.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {simpleParser}=require('mailparser');
module.exports=async(page,evidence,approveSelf=false,recoverHtml=false)=>{
    assert.equal(new URL(page.url()).hostname,'mail.coremx.test');
    const fixtures=[
        {key:'plain',subject:'CoreMX Outlook desktop acceptance 20261115',text:'CoreMX classic Outlook local delivery proof. Unicode: café — Zoë 🌍.'},
        {key:'html',subject:'CoreMX Outlook HTML acceptance 20261115',text:'CoreMX formatted HTML proof: café — Zoë 🌍.'},
        {key:'attachment',attachment:true,subject:'CoreMX Outlook attachment acceptance 20261115',text:'CoreMX attachment proof: café — Zoë 🌍.'},
        {key:'cold-attachment',attachment:true,subject:'CoreMX Outlook cold attachment acceptance 20261115',text:'CoreMX cold attachment proof: café — Zoë 🌍.'},
        {key:'direct-attachment',attachment:true,subject:'CoreMX Outlook direct attachment acceptance 20261115',text:'CoreMX direct attachment proof: café — Zoë 🌍.'},
        {key:'forward-attachment',attachment:true,subject:'FW: CoreMX Outlook direct attachment acceptance 20261115',text:'CoreMX direct attachment proof: café — Zoë 🌍.',comment:'CoreMX native forwarding proof.'},
        {key:'rich-attachment',attachment:true,rich:true,subject:'CoreMX Outlook rich attachment acceptance 20261115',text:'CoreMX native rich attachments proof: café — Zoë 🌍.'},
        {key:'large-attachment',attachment:true,large:true,subject:'CoreMX Outlook large attachment acceptance 20261115',text:'CoreMX large attachment proof: café — Zoë 🌍.'},
        {key:'large-retry-attachment',attachment:true,large:true,subject:'CoreMX Outlook large attachment retry acceptance 20261115',text:'CoreMX large attachment retry proof: café — Zoë 🌍.'}
    ];
    const credential=JSON.parse(await fs.readFile(path.join(evidence,'windows/outlook-device.json'),'utf8'));
    assert.equal(credential.email,'admin@alpha.coremx.test');assert.equal(credential.synthetic,true);
    const api=async(handle,data={})=>{
        const result=await page.evaluate(async({handle,data})=>{
            const app=document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({Controller:'coremx',handle,data,networkOnly:true,suppressAlerts:true});
        },{handle:'mail.'+handle,data:{...data,mailbox:credential.mailbox}});
        assert.equal(result.status,100,'Read-only lab mailbox audit');return result.payload;
    };
    let approvedSelfCount=0;
    let wireMetrics;
    if(recoverHtml) {
        const queue=await api('outbox'),matches=queue.items.filter(item=>item.subject===fixtures[1].subject&&item.sender===credential.email&&item.recipients.length===1&&item.recipients[0]===credential.email&&item.status==='failed');
        assert.equal(matches.length,1,'Recover only the unique failed synthetic HTML queue entry');
        await api('outbox',{action:'cancel',id:matches[0].id});
        const raw=await api('raw',{id:matches[0].id,offset:0}),bytes=Buffer.from(raw.base64,'base64');assert.equal(bytes.length,raw.total);
        let bareLf=0,bareCr=0,nul=0,maxLine=0,start=0;
        for(let i=0;i<bytes.length;i++) {
            if(bytes[i]===0)nul++;
            if(bytes[i]===13&&bytes[i+1]!==10)bareCr++;
            if(bytes[i]===10){if(i===0||bytes[i-1]!==13)bareLf++;maxLine=Math.max(maxLine,i-start+1);start=i+1;}
        }
        wireMetrics={bytes:bytes.length,bareLf,bareCr,nul,maxLine,finalCrlf:bytes.subarray(-2).equals(Buffer.from('\r\n'))};
    }
    if(approveSelf) {
        const fixture=fixtures.find(item=>item.key===(approveSelf===true?'plain':approveSelf));assert.ok(fixture,'Known synthetic fixture only');
        const inbound=await api('inbound'),matches=inbound.items.filter(item=>item.subject===fixture.subject&&item.sender===credential.email);
        assert.equal(matches.length,1,'Approve only the unique synthetic self-message');
        const held=await api('inbound',{action:'read',id:matches[0].id});
        // The review API replaces inline HTML tags with spaces. Compare every
        // non-whitespace character, retaining exact sender/subject/uniqueness guards.
        const review=held.text.replace(/\s/g,''),expected=fixture.text.replace(/\s/g,'');
        if(fixture.comment){assert.ok(review.startsWith(fixture.comment.replace(/\s/g,'')));assert.ok(review.includes(expected));}
        else assert.equal(review,expected);
        assert.equal((await api('inbound',{action:'approve',id:held.id})).approved,true);approvedSelfCount=1;
    }
    const overview=await api('overview'),list=await api('list',{limit:100}),inbound=await api('inbound'),outbox=await api('outbox');
    const items=[];
    const richExpected=new Map([['CoreMX attachment proof — café.bin',{Bytes:65536,SHA256:'7daca2095d0438260fa849183dfc67faa459fdf4936e1bc91eec6b281b27e4c2'}]]);
    if(list.items.some(item=>item.subject===fixtures.find(f=>f.rich).subject))for(const file of JSON.parse(await fs.readFile(path.join(evidence,'windows/rich-attachment-fixtures.json'),'utf8')))richExpected.set(file.Name,file);
    const largeExpected=list.items.some(item=>fixtures.some(f=>f.large&&f.subject===item.subject))?JSON.parse(await fs.readFile(path.join(evidence,'windows/large-attachment-fixture.json'),'utf8')):undefined;
    for(const item of list.items.filter(item=>fixtures.some(fixture=>fixture.subject===item.subject))) {
        const read=await api('read',{id:item.id,peek:true});
        const attachmentProof=[];
        const fixture=fixtures.find(fixture=>fixture.subject===item.subject);
        const visibleText=read.text||await page.evaluate(html=>new DOMParser().parseFromString(html,'text/html').body.textContent,read.html||'');
        if(fixtures.find(fixture=>fixture.subject===item.subject)?.attachment)for(const file of read.attachments) {
            const download=await api('attachment',{id:item.id,index:file.index,offset:0}),chunks=[Buffer.from(download.base64,'base64')];
            assert.ok(download.total<=23*1024*1024,'Bounded synthetic attachment');
            let offset=chunks[0].length;
            while(offset<download.total) {
                const part=await api('attachment',{id:item.id,index:file.index,offset}),bytes=Buffer.from(part.base64,'base64');
                assert.equal(part.total,download.total);assert.ok(bytes.length>0&&offset+bytes.length<=download.total);chunks.push(bytes);offset+=bytes.length;
            }
            const bytes=Buffer.concat(chunks);assert.equal(bytes.length,download.total,'Complete bounded synthetic attachment');
            const sha256=crypto.createHash('sha256').update(bytes).digest('hex'),inlineImage=fixture.rich&&file.contentType==='image/png',
                expected=fixture.large?largeExpected:fixture.rich?(richExpected.get(download.filename)||(inlineImage?richExpected.get('CoreMX inline proof.png'):undefined)):undefined;
            attachmentProof.push({bytes:bytes.length,filenamePreserved:fixture.large?download.filename===largeExpected.Name:fixture.rich?richExpected.has(download.filename):download.filename==='CoreMX attachment proof — café.bin',
                ...(fixture.rich?{inlineImage,inlineFilenameAccepted:inlineImage?richExpected.has(download.filename)||/^image\d+\.png$/i.test(download.filename):undefined,
                    expectedContentMatches:!!expected&&bytes.length===expected.Bytes&&sha256===expected.SHA256.toLowerCase()}:{}),
                ...(fixture.large?{expectedContentMatches:bytes.length===expected.Bytes&&sha256===expected.SHA256.toLowerCase()}:{}),sha256});
        }
        let richInline;
        if(fixture.rich) {
            const raw=await api('raw',{id:item.id,offset:0}),bytes=Buffer.from(raw.base64,'base64');assert.equal(bytes.length,raw.total);
            const parsed=await simpleParser(bytes,{skipImageLinks:true});
            const images=parsed.attachments.filter(file=>file.contentType==='image/png');
            richInline={imageCount:images.length,cidReferencesMatch:images.length===1&&!!images[0].cid&&String(parsed.html||'').includes('cid:'+images[0].cid),inlineDispositionMatches:images.length===1&&images[0].contentDisposition==='inline'};
        }
        items.push({id:item.id,fixture:fixtures.find(fixture=>fixture.subject===item.subject).key,folderType:overview.folders.find(folder=>folder.id===item.folder)?.type,draft:item.draft,
            htmlBytes:Buffer.byteLength(read.html||''),textBytes:Buffer.byteLength(read.text||''),
            unicodePreserved:visibleText.includes('café — Zoë 🌍'),
            ...(fixture.comment?{quotePreserved:visibleText.replace(/\s/g,'').includes(fixture.text.replace(/\s/g,'')),commentPreserved:visibleText.trimStart().startsWith(fixture.comment)}:{}),
            textSha256:crypto.createHash('sha256').update(read.text||'').digest('hex'),attachmentCount:read.attachments.length,attachmentProof,...richInline?{richInline}: {}});
    }
    const report={at:new Date().toISOString(),synthetic:true,total:list.total,items,approvedSelfCount,wireMetrics,
        inboundCount:inbound.total??inbound.held?.length??inbound.items?.length??null,
        selfHolds:(inbound.items||[]).filter(item=>fixtures.some(fixture=>fixture.subject===item.subject)&&item.sender===credential.email)
            .map(item=>({id:item.id,fixture:fixtures.find(fixture=>fixture.subject===item.subject).key,authenticatedSpf:item.authentication?.spf?.result==='pass',authenticatedDkim:item.authentication?.dkim?.some(result=>result.result==='pass')||false})),
        outboxCount:outbox.total,
        pendingSelf:(outbox.items||[]).filter(item=>item.recipients?.length===1&&item.recipients[0]===credential.email)
            .map(item=>({fixture:fixtures.find(fixture=>fixture.subject===item.subject)?.key||'unknown',status:item.status,attempts:item.attempts,
                errorCode:item.lastError?.code||null,responseCode:item.lastError?.responseCode||null,
                failureKinds:['tls','signature','auth','recipient','timeout','connect','socket','certificate','size'].filter(kind=>String(item.lastError?.message||'').toLowerCase().includes(kind))})),
        folders:overview.folders.map(folder=>({type:folder.type,count:folder.count,unread:folder.unread}))};
    const name='outlook-store-audit-'+Date.now()+'.json';await fs.writeFile(path.join(evidence,'windows',name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({audit:name,total:report.total,approvedSelfCount,wireMetrics,inboundCount:report.inboundCount,selfHoldCount:report.selfHolds.length,outboxCount:report.outboxCount,pendingSelf:report.pendingSelf,items:items.map(({id,textSha256,...item})=>item)}));
};
