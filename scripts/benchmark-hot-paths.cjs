'use strict';
// Synthetic local fixtures only: no deployment access and no internet mail.
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const fixture = require('../test/helpers/mail');
const binary = require('../server/coremx/mapi-binary');
const rtf = require('../server/coremx/mapi-rtf');
const wbxml = require('../server/coremx/wbxml');
const baselineDirectory = process.argv[2] ? path.resolve(process.argv[2]) : null;
const rounds = 20, lookupsPerRound = 200;
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
function measure(fn) {
    for (let i = 0; i < 3; i++) fn();
    const samples = [];
    for (let i = 0; i < rounds; i++) { const start = performance.now(); fn(); samples.push(performance.now() - start); }
    return { medianMs: percentile(samples, .5), p95Ms: percentile(samples, .95) };
}
function compare(current, previous) {
    const baseline = previous ? measure(previous) : null, optimized = measure(current);
    return { baseline, optimized, speedup: baseline ? baseline.medianMs / optimized.medianMs : null };
}
function encodeRows(Writer) {
    const writer = new Writer();
    for (let i = 0; i < 1000; i++) writer.u32(i).u16(0x1234).u8(i).string('Row ' + i, true).u64(BigInt(i + 1)).f64(i / 3);
    return writer.finish();
}
(async () => {
    const cleanup = [], f = await fixture({ after: fn => cleanup.push(fn) });
    try {
        const count = 5000;
        for (let start = 0; start < count; start += 250) {
            const changes = [];
            for (let i = start; i < Math.min(count, start + 250); i++) changes.push(
                { collection: 'mailboxes', id: 'person_' + i, value: { email: `person${i}@example.test`, owner: 'user' + i, enabled: true } },
                { collection: 'aliases', id: 'alias_' + i, value: { email: `alias${i}@example.test`, target: `person${i}@example.test` } });
            await f.store.transaction('benchmark-directory-' + start, () => changes);
        }
        const address = 'alias4999@example.test';
        const scan = () => {
            const alias = f.store.list('aliases', row => row.email === address)[0];
            return f.store.list('mailboxes', row => row.email === (alias?.target || address) && row.enabled)[0];
        };
        const indexed = () => f.mail.mailbox(address);
        assert.equal(indexed().id, scan().id);
        const batch = fn => () => { for (let i = 0; i < lookupsPerRound; i++) fn(); };
        const text = 'Contact notes: a useful launch checklist. '.repeat(1200), raw = rtf.fromText(text);
        const root = wbxml.node('AirSync:Sync', ...Array.from({ length: 1000 }, (_, i) => wbxml.node('AirSync:Add',
            wbxml.node('AirSync:ServerId', String(i)), wbxml.node('AirSync:ApplicationData',
                wbxml.node('Email:Subject', 'Message ' + i), wbxml.node('AirSyncBase:Body',
                    wbxml.node('AirSyncBase:Type', '1'), wbxml.node('AirSyncBase:Data', 'Body ' + i))))));
        const wire = wbxml.encode(root);
        const old = baselineDirectory ? {
            binary: require(path.join(baselineDirectory, 'mapi-binary.js')),
            rtf: require(path.join(baselineDirectory, 'mapi-rtf.js')),
            wbxml: require(path.join(baselineDirectory, 'wbxml.js'))
        } : null;
        if (old) {
            assert.deepEqual(encodeRows(binary.Writer), encodeRows(old.binary.Writer));
            assert.equal(rtf.toText(raw), old.rtf.toText(raw));
            assert.deepEqual(wbxml.encode(root), old.wbxml.encode(root));
            assert.deepEqual(wbxml.decode(wire), old.wbxml.decode(wire));
        }
        console.log(JSON.stringify({ node: process.version, arch: process.arch, rounds, baselineDirectory,
            fixture: { mailboxes: count + 1, aliases: count, lookupsPerRound, rtfBytes: raw.length, wbxmlBytes: wire.length, mapiRows: 1000 },
            routing: compare(batch(indexed), batch(scan)),
            rtfText: compare(() => rtf.toText(raw), old ? () => old.rtf.toText(raw) : null),
            mapiWrite: compare(() => encodeRows(binary.Writer), old ? () => encodeRows(old.binary.Writer) : null),
            wbxmlEncode: compare(() => wbxml.encode(root), old ? () => old.wbxml.encode(root) : null),
            wbxmlDecode: compare(() => wbxml.decode(wire), old ? () => old.wbxml.decode(wire) : null)
        }, null, 2));
    } finally { for (const fn of cleanup) await fn(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
