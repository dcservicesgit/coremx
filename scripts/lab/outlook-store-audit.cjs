'use strict';
// Read-only checks through the existing passkey-authorized lab web session.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
module.exports=async(page,evidence)=>{
    const credential=JSON.parse(await fs.readFile(path.join(evidence,'windows/outlook-device.json'),'utf8'));
    assert.equal(credential.email,'admin@alpha.coremx.test');assert.equal(credential.synthetic,true);
    const api=async(handle,data={})=>{
        const result=await page.evaluate(async({handle,data})=>{
            const app=document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({Controller:'coremx',handle,data,networkOnly:true,suppressAlerts:true});
        },{handle:'mail.'+handle,data:{...data,mailbox:credential.mailbox}});
        assert.equal(result.status,100,'Read-only lab mailbox audit');return result.payload;
    };
    const overview=await api('overview'),list=await api('list',{limit:100});
    const items=[];
    for(const item of list.items.filter(item=>item.subject==='CoreMX Outlook desktop acceptance 20261115')) {
        const read=await api('read',{id:item.id,peek:true});
        items.push({id:item.id,folderType:overview.folders.find(folder=>folder.id===item.folder)?.type,draft:item.draft,
            htmlBytes:Buffer.byteLength(read.html||''),textBytes:Buffer.byteLength(read.text||''),
            unicodePreserved:read.text.includes('café — Zoë 🌍'),
            textSha256:crypto.createHash('sha256').update(read.text||'').digest('hex'),attachmentCount:read.attachments.length});
    }
    const report={at:new Date().toISOString(),synthetic:true,total:list.total,items,
        folders:overview.folders.map(folder=>({type:folder.type,count:folder.count,unread:folder.unread}))};
    const name='outlook-store-audit-'+Date.now()+'.json';await fs.writeFile(path.join(evidence,'windows',name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({audit:name,total:report.total,items:items.map(({id,textSha256,...item})=>item)}));
};
