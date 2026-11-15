'use strict';
const crypto=require('node:crypto'),{serialize}=require('node:v8');
// Only fields used to compose MIME belong here. Read state and client-only
// metadata can change without rewriting the original transport representation.
const MIME_IDS=new Set([0x0017,0x0036,0x0037,0x003d,0x0e1d,0x1000,0x1013,0x3fde,
    0x0070,0x0071,0x0065,0x5d02,0x0042,0x0064,0x0c1f,0x5d01,0x0c1a,0x0c1e,
    0x1035,0x1042,0x1039]);
function signature(object) {
    const state={values:[...object.values||[]].filter(([id])=>MIME_IDS.has(id)),
        streams:[...object.streamValues||[]],recipients:object.recipients,
        removed:[...object.removedMetadata||[]].filter(id=>MIME_IDS.has(id)),
        attachments:[...object.attachments||[]].map(([number,file])=>[number,
            file.values,file.streamValues,file.source])};
    return crypto.createHash('sha256').update(serialize(state)).digest('hex');
}
module.exports={signature,MIME_IDS};
