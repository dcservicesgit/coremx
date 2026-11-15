'use strict';
// Read-only checks, with an optional exact-fixture-only approval, through the
// existing passkey-authorized lab session. No sender rule or policy is changed.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
module.exports=async(page,evidence,approveSelf=false)=>{
    assert.equal(new URL(page.url()).hostname,'mail.coremx.test');
    const fixtures=[
        {key:'plain',subject:'CoreMX Outlook desktop acceptance 20261115',text:'CoreMX classic Outlook local delivery proof. Unicode: café — Zoë 🌍.'},
        {key:'html',subject:'CoreMX Outlook HTML acceptance 20261115',text:'CoreMX formatted HTML proof: café — Zoë 🌍.'}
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
    if(approveSelf) {
        const fixture=fixtures.find(item=>item.key===(approveSelf===true?'plain':approveSelf));assert.ok(fixture,'Known synthetic fixture only');
        const inbound=await api('inbound'),matches=inbound.items.filter(item=>item.subject===fixture.subject&&item.sender===credential.email);
        assert.equal(matches.length,1,'Approve only the unique synthetic self-message');
        const held=await api('inbound',{action:'read',id:matches[0].id});
        assert.equal(held.text.trim(),fixture.text);
        assert.equal((await api('inbound',{action:'approve',id:held.id})).approved,true);approvedSelfCount=1;
    }
    const overview=await api('overview'),list=await api('list',{limit:100}),inbound=await api('inbound'),outbox=await api('outbox');
    const items=[];
    for(const item of list.items.filter(item=>fixtures.some(fixture=>fixture.subject===item.subject))) {
        const read=await api('read',{id:item.id,peek:true});
        items.push({id:item.id,fixture:fixtures.find(fixture=>fixture.subject===item.subject).key,folderType:overview.folders.find(folder=>folder.id===item.folder)?.type,draft:item.draft,
            htmlBytes:Buffer.byteLength(read.html||''),textBytes:Buffer.byteLength(read.text||''),
            unicodePreserved:read.text.includes('café — Zoë 🌍'),
            textSha256:crypto.createHash('sha256').update(read.text||'').digest('hex'),attachmentCount:read.attachments.length});
    }
    const report={at:new Date().toISOString(),synthetic:true,total:list.total,items,approvedSelfCount,
        inboundCount:inbound.total??inbound.held?.length??inbound.items?.length??null,
        selfHolds:(inbound.items||[]).filter(item=>fixtures.some(fixture=>fixture.subject===item.subject)&&item.sender===credential.email)
            .map(item=>({id:item.id,fixture:fixtures.find(fixture=>fixture.subject===item.subject).key,authenticatedSpf:item.authentication?.spf?.result==='pass',authenticatedDkim:item.authentication?.dkim?.some(result=>result.result==='pass')||false})),
        outboxCount:outbox.total,
        folders:overview.folders.map(folder=>({type:folder.type,count:folder.count,unread:folder.unread}))};
    const name='outlook-store-audit-'+Date.now()+'.json';await fs.writeFile(path.join(evidence,'windows',name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({audit:name,total:report.total,approvedSelfCount,inboundCount:report.inboundCount,selfHoldCount:report.selfHolds.length,outboxCount:report.outboxCount,items:items.map(({id,textSha256,...item})=>item)}));
};
