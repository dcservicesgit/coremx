'use strict';
// Observe actual HTTPS keepalive delivery on a separate, read-only lab context.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
(async()=>{
    const root=path.resolve('.cache/live-acceptance/windows');
    const credential=JSON.parse(await fs.readFile(path.join(root,'outlook-device.json'),'utf8'));
    const client=await require('./outlook-mapi-client.cjs')(credential);
    try {
        const seconds=Number(process.argv.find(arg=>arg.startsWith('--seconds='))?.split('=')[1]||35);
        assert.ok([35,75].includes(seconds),'Bounded idle observation');
        const result=await client.notificationProbe(seconds);
        const report={at:new Date().toISOString(),synthetic:true,requestedSeconds:seconds,...result};
        const name='outlook-notification-stream-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
        console.log(JSON.stringify({notificationProbe:name,chunkCount:result.chunks.length,processing:result.chunks.some(c=>c.processing),pendingCount:result.chunks.filter(c=>c.pending).length}));
    } finally {await client.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
