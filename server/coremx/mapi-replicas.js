'use strict';
const crypto = require('node:crypto');
const MAX_COUNTER = 0xffffffffffff;
const fail = code => { throw Object.assign(new Error('MAPI replica allocation failed'), { mapiCode:code }); };

async function allocate(scope,count) {
    if (!Number.isInteger(count) || count < 1 || count > 65536) fail(0x80070057);
    let result;
    await scope.transaction('mapi-local-ids:' + crypto.randomUUID(), current => {
        const prior = current.get('mapiReplicaState','local');
        if (prior && (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(prior.guid) ||
            prior.guid === current.mailbox || !Number.isSafeInteger(prior.next) || prior.next < 1 || prior.next > MAX_COUNTER+1)) fail(0x80004005);
        const first = prior?.next || 1;
        if (first + count - 1 > MAX_COUNTER) fail(0x8007000e);
        // Keep local IDs separate from the primary server's hash-derived identifier namespace.
        let id = prior?.guid || crypto.randomUUID();
        while (id === current.mailbox) id = crypto.randomUUID();
        result = { guid:id,first,count };
        return [{ collection:'mapiReplicaState',id:'local',value:{ guid:id,next:first+count } }];
    });
    const globalCount = Buffer.alloc(6);
    // GLOBCNT compares/increments high-order first (MS interoperability GLOBCNT helper).
    globalCount.writeUIntBE(result.first,0,6);
    return { ...result,globalCount };
}

module.exports = { allocate };
