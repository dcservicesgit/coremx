'use strict';
const crypto = require('node:crypto');
const { Writer } = require('./mapi-binary');
const LIMIT = 4096;
const PS_MAPI = '2803020000000000c000000000000046';
const PS_HEADERS = '8603020000000000c000000000000046';
const fail = (code = 0x80070057) => { throw Object.assign(new Error('Invalid MAPI named property'), { mapiCode: code }); };
const key = name => crypto.createHash('sha256').update(JSON.stringify(name)).digest('hex');

function decode(r) {
    const nameKind = r.u8();
    if (![0, 1].includes(nameKind)) fail();
    const guid = r.take(16).toString('hex');
    if (!nameKind) return { nameKind, guid, lid: r.u32() };
    const size = r.u8(), bytes = r.take(size);
    if (size < 2 || size % 2 || bytes.readUInt16LE(size - 2)) fail();
    let name;
    try { name = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, -2)); }
    catch { fail(); }
    if (name.includes('\0')) fail();
    return { nameKind, guid, name: guid === PS_HEADERS ? name.toLowerCase() : name };
}

function encode(name) {
    if (!name) return new Writer().u8(255).finish();
    const w = new Writer().u8(name.nameKind).bytes(Buffer.from(name.guid, 'hex'));
    if (!name.nameKind) return w.u32(name.lid).finish();
    const bytes = Buffer.from(name.name + '\0', 'utf16le');
    if (bytes.length > 254) fail();
    return w.u8(bytes.length).bytes(bytes).finish();
}

function registry(scope) {
    const entries = scope.list('mapiNamedProperties'), byKey = new Map(), byId = new Map();
    if (entries.length > LIMIT) fail(0x80004005);
    for (const entry of entries) {
        const name = entry.nameKind === 0
            ? { nameKind: 0, guid: entry.guid, lid: entry.lid }
            : { nameKind: entry.nameKind, guid: entry.guid, name: entry.name };
        if (!/^[a-f0-9]{32}$/.test(entry.guid) || ![0,1].includes(entry.nameKind) ||
            (entry.nameKind === 0 ? !Number.isInteger(entry.lid) || entry.lid < 0 || entry.lid > 0xffffffff
                : typeof entry.name !== 'string' || entry.name.includes('\0') || Buffer.byteLength(entry.name + '\0', 'utf16le') > 254) ||
            !Number.isInteger(entry.propertyId) || entry.propertyId <= 0x8000 || entry.propertyId >= 0xffff ||
            key(name) !== entry.id || byId.has(entry.propertyId) || byKey.has(entry.id)) fail(0x80004005);
        byKey.set(entry.id, entry); byId.set(entry.propertyId, entry);
    }
    return { entries, byKey, byId };
}

async function ids(scope, names, create) {
    let data = registry(scope);
    const needsCreate = names.filter(name => name.guid !== PS_MAPI && !data.byKey.has(key(name)));
    if (create && needsCreate.length) {
        const operation = 'mapi-names:' + scope.mailbox + ':' + key(names);
        await scope.transaction(operation, current => {
            const currentData = registry(current), changes = [];
            let next = Math.max(0x8000, ...currentData.byId.keys());
            for (const name of names) {
                const id = key(name);
                if (name.guid === PS_MAPI || currentData.byKey.has(id)) continue;
                if (changes.length>=1000 || currentData.byKey.size >= LIMIT || ++next >= 0xffff) fail(0x8007000e);
                const entry = { ...name, propertyId: next };
                currentData.byKey.set(id, entry);
                changes.push({ collection: 'mapiNamedProperties', id, value: entry });
            }
            return changes;
        });
        data = registry(scope);
    }
    if (!names.length) return data.entries.map(entry => entry.propertyId).sort((a,b) => a-b);
    return names.map(name => name.guid === PS_MAPI
        ? name.nameKind === 0 && name.lid < 0x8000 ? name.lid : 0
        : data.byKey.get(key(name))?.propertyId || 0);
}

function names(scope, ids) {
    const data = registry(scope);
    return ids.map(id => id < 0x8000 ? { nameKind: 0, guid: PS_MAPI, lid: id } : data.byId.get(id) || null);
}

module.exports = { decode, encode, ids, names, LIMIT };
