'use strict';
// Local synthetic fixture only. Never connects to a deployment or sends mail.
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const fixture = require('../test/helpers/mail');
const { Webmail } = require('../server/coremx/webmail');
const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
async function measure(work, rounds) {
    const elapsed = [], lag = [];
    for (let index = 0; index < rounds; index++) {
        const began = performance.now();
        const timer = new Promise(resolve => setTimeout(() => { lag.push(Math.max(0, performance.now() - began - 1)); resolve(); }, 1));
        await work(); elapsed.push(performance.now() - began); await timer;
    }
    return { rounds, medianMs: quantile(elapsed, .5), p95Ms: quantile(elapsed, .95), timerLagP95Ms: quantile(lag, .95) };
}
(async () => {
    const messages = Number(process.argv[2] || 5000), rounds = Number(process.argv[3] || 30);
    if (!Number.isInteger(messages) || messages < 100 || messages > 20000 || !Number.isInteger(rounds) || rounds < 2 || rounds > 100)
        throw new Error('Usage: node scripts/benchmark-mail-workers.cjs [messages:100..20000] [rounds:2..100]');
    const cleanup = [], f = await fixture({ after: fn => cleanup.push(fn) });
    try {
        const seed = await f.deliver('Synthetic mailbox', new Date('2026-01-01'), 'search needle');
        for (let start = 1; start < messages; start += 250) {
            const changes = Array.from({ length: Math.min(250, messages - start) }, (_, offset) => ({
                collection: 'messages', id: 'benchmark_' + (start + offset),
                value: { ...seed, date: new Date(Date.parse(seed.date) + (start + offset) * 1000).toISOString() }
            }));
            await f.scope.transaction('benchmark-' + start, () => changes);
        }
        const web = new Webmail(f.mail, f.auth);
        const scan = async () => f.scope.list('messages', message => !!message.blob)
            .sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || a.id.localeCompare(b.id)).slice(0, 50);
        const expected = (await scan()).map(item => item.id);
        assert.deepEqual((await web.list({})).items.map(item => item.id), expected);
        const legacyListing = await measure(scan, rounds);
        const indexedListing = await measure(() => web.list({}), rounds);
        let blobReads = 0;
        const read = f.store.getBlob.bind(f.store);
        f.store.getBlob = (...args) => { blobReads++; return read(...args); };
        await f.mail.search.mailbox(f.auth, { query: 'body:needle' });
        blobReads = 0;
        const warmSearch = await measure(() => f.mail.search.mailbox(f.auth, { query: 'body:needle', includeIds: false }), Math.min(rounds, 10));
        assert.equal(blobReads, 0);
        console.log(JSON.stringify({ fixture: 'encrypted in-process KV; synthetic metadata sharing one immutable MIME blob; no network',
            node: process.version, messages, legacyListing, indexedListing, warmSearch, warmSearchBlobReads: blobReads,
            rssMiB: process.memoryUsage().rss / 1048576, projection: await f.mail.search.projection.diagnostics() }, null, 2));
    } finally { for (const fn of cleanup) await fn(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
