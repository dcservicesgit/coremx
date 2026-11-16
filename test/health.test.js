'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startHealth, status } = require('../server/coremx/health');
const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
    const values = new Map();
    let writes = 0;
    const mail = { store: { kv: {
        setDurable: async (key, value) => { writes++; values.set(key, value); },
        get: async key => values.get(key)
    } } };
    return { mail, writes: () => writes };
}
test('readiness retries a synchronous startup transport failure, backs off and returns to the normal interval after recovery', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000000000 });
    const f = fixture();
    let available = false, probes = 0;
    const health = startHealth(f.mail, { verify() { probes++; if (!available) throw new Error('Not listening yet'); } }, 10000);
    t.after(health.close);
    await health.check();
    assert.equal(status(f.mail).ready, false);
    assert.equal(status(f.mail).storage, true);
    assert.equal(status(f.mail).submission, false);
    t.mock.timers.tick(999); await flush(); assert.equal(probes, 1);
    t.mock.timers.tick(1); await flush(); assert.equal(probes, 2);
    available = true;
    t.mock.timers.tick(1999); await flush(); assert.equal(probes, 2);
    t.mock.timers.tick(1); await flush(); assert.equal(probes, 3); assert.equal(status(f.mail).ready, true);
    t.mock.timers.tick(9999); await flush(); assert.equal(probes, 3);
    t.mock.timers.tick(1); await flush(); assert.equal(probes, 4); assert.equal(f.writes(), 4);
});
test('concurrent readiness checks share one durable probe and shutdown cannot publish ready or schedule another probe', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000000000 });
    const f = fixture();
    let release, probes = 0;
    const health = startHealth(f.mail, { verify: () => { probes++; return new Promise(resolve => { release = resolve; }); } }, 10000);
    t.after(health.close);
    const first = health.check(), second = health.check();
    await flush(); assert.equal(probes, 1); assert.equal(f.writes(), 1);
    health.close(); release(); await Promise.all([first, second]);
    assert.equal(status(f.mail).ready, false);
    t.mock.timers.tick(90000); await flush(); assert.equal(probes, 1);
    await health.check(); assert.equal(probes, 1);
});
test('unavailable storage never becomes ready and recovery retries stay bounded during an extended outage', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000000000 });
    const f = fixture();
    let available = false, probes = 0;
    f.mail.store.verifyBlobStorage = async () => { if (!available) throw new Error('S3 unavailable'); };
    const health = startHealth(f.mail, { verify: () => { probes++; } }, 10000);
    t.after(health.close);
    await health.check();
    for (const delay of [1000, 2000, 4000, 8000, 10000, 10000]) {
        const before = probes;
        t.mock.timers.tick(delay - 1); await flush(); assert.equal(probes, before);
        t.mock.timers.tick(1); await flush(); assert.equal(probes, before + 1);
        assert.equal(status(f.mail).ready, false); assert.equal(status(f.mail).submission, true);
    }
    available = true; t.mock.timers.tick(10000); await flush(); assert.equal(status(f.mail).ready, true);
    f.mail.store.closing = true; assert.equal(status(f.mail).ready, false);
});
