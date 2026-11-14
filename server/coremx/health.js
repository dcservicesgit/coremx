'use strict';
const crypto = require('node:crypto');
function startHealth(mail, transport, interval = 30000) {
    let busy = false;
    mail.health = { checkedAt: 0, ready: false, storage: false, submission: false };
    const check = async () => {
        if (busy || mail.stopping) return;
        busy = true;
        const probe = crypto.randomUUID();
        const results = await Promise.allSettled([
            (async () => {
                if (mail.store.failed || mail.store.closing) throw new Error('Storage unavailable');
                await mail.store.kv.setDurable('coremx:v2:health', { probe });
                if ((await mail.store.kv.get('coremx:v2:health'))?.probe !== probe)
                    throw new Error('Storage probe mismatch');
                await mail.store.verifyBlobStorage?.();
            })(),
            transport.verify()
        ]);
        const storage = results[0].status === 'fulfilled',
            submission = results[1].status === 'fulfilled';
        mail.health = {
            checkedAt: Date.now(),
            ready: storage && submission && !mail.store.failed,
            storage,
            submission
        };
        busy = false;
    };
    const timer = setInterval(() => check().catch(() => {}), interval);
    timer.unref();
    return { check, close: () => clearInterval(timer) };
}
function status(mail) {
    const health = mail.health;
    return health
        ? {
              ...health,
              ready:
                  health.ready &&
                  Date.now() - health.checkedAt < 90000 &&
                  !mail.store.failed &&
                  !mail.stopping
          }
        : { ready: !mail.store.failed && !mail.store.closing && !mail.stopping };
}
module.exports = { startHealth, status };
