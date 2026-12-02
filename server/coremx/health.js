'use strict';
const crypto = require('node:crypto');
function startHealth(mail, transport, interval = 30000) {
    if (!Number.isFinite(interval) || interval <= 0) throw new RangeError('Invalid health interval');
    const firstRetry = Math.min(1000, interval);
    let running, timer, closed = false, retry = firstRetry;
    mail.health = { checkedAt: 0, ready: false, storage: false, submission: false };
    const schedule = delay => {
        timer = setTimeout(() => check().catch(() => {}), delay);
        timer.unref();
    };
    const check = () => {
        if (closed || mail.stopping) return Promise.resolve();
        if (running) return running;
        clearTimeout(timer);
        running = (async () => {
            const probe = crypto.randomUUID();
            const results = await Promise.allSettled([
                (async () => {
                    if (mail.store.failed || mail.store.closing) throw new Error('Storage unavailable');
                    await mail.store.kv.setDurable('coremx:v2:health', { probe });
                    if ((await mail.store.kv.get('coremx:v2:health'))?.probe !== probe)
                        throw new Error('Storage probe mismatch');
                    await mail.store.verifyBlobStorage?.();
                })(),
                Promise.resolve().then(() => transport.verify())
            ]);
            const storage = results[0].status === 'fulfilled',
                submission = results[1].status === 'fulfilled';
            mail.health = {
                checkedAt: Date.now(),
                ready: storage && submission && !mail.store.failed && !mail.store.closing && !mail.stopping && !closed,
                storage,
                submission
            };
        })().finally(() => {
            running = undefined;
            if (closed || mail.stopping) return;
            // A worker can start before SMTP or S3 is available. Retry promptly,
            // then back off to the ordinary cadence during a sustained outage.
            const delay = mail.health.ready ? interval : retry;
            retry = mail.health.ready ? firstRetry : Math.min(interval, retry * 2);
            schedule(delay);
        });
        return running;
    };
    schedule(interval);
    return { check, close: () => { closed = true; clearTimeout(timer); mail.health.ready = false; } };
}
function status(mail) {
    const health = mail.health;
    const result = health
        ? {
              ...health,
              ready:
                  health.ready &&
                  Date.now() - health.checkedAt < 90000 &&
                  !mail.store.failed &&
                  !mail.store.closing &&
                  !mail.stopping
          }
        : { ready: !mail.store.failed && !mail.store.closing && !mail.stopping };
    result.compute = { mime: require('./compute').diagnostics(),
        reads: mail.search?.projection?.pool.diagnostics(),
        projectionNeedsRebuild: mail.search?.projection?.dirty === true };
    return result;
}
module.exports = { startHealth, status };
