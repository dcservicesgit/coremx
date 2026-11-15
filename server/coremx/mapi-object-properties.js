'use strict';
// Opaque client metadata on mailbox/folder objects; authoritative service fields stay read-only.
const crypto = require('node:crypto');
const named = require('./mapi-names');
const MAX_OBJECT_BYTES = 128 * 1024, MAX_MAILBOX_BYTES = 1024 * 1024;
const CLIENT_PROPERTIES = new Set([0x7c04]);
const fail = code => { throw Object.assign(new Error('MAPI object properties unavailable'), { mapiCode: code }); };
const recordId = object => object.type + '_' + object.id;
const size = value => Buffer.byteLength(JSON.stringify(value));

function encode(property) {
    const type = property.tag & 0xffff, value = property.value;
    if ([258,72].includes(type) && Buffer.isBuffer(value)) return { type, encoding:'base64', value:value.toString('base64') };
    if ([20,64].includes(type) && typeof value === 'bigint') return { type, encoding:'integer64', value:value.toString() };
    if (([2,3].includes(type) && Number.isInteger(value)) || (type === 11 && typeof value === 'boolean') ||
        ([30,31].includes(type) && typeof value === 'string')) return { type, value };
    return null;
}

function read(scope, object, tag) {
    if (!['folder','logon'].includes(object.type) || (tag >>> 16) < 0x7000) return undefined;
    const value = scope.get('mapiObjectProperties', recordId(object))?.properties?.[tag >>> 16];
    if (!value || value.type !== (tag & 0xffff)) return undefined;
    if (value.encoding === 'base64') return Buffer.from(value.value,'base64');
    if (value.encoding === 'integer64') return BigInt(value.value);
    return value.value;
}

async function set(scope, object, properties, valid) {
    if (!['folder','logon'].includes(object.type)) fail(0x80040102);
    let problems = [];
    await scope.transaction('mapi-object-properties:' + crypto.randomUUID(), current => {
        if (!valid(current, object)) fail(0x8004010f);
        const id = recordId(object), before = current.get('mapiObjectProperties', id);
        const updated = { ...(before?.properties || {}) };
        const localProblems = [];
        for (const [index,p] of properties.entries()) {
            const propId = p.tag >>> 16;
            const value = encode(p);
            if ((!CLIENT_PROPERTIES.has(propId) && propId < 0x8000) || propId === 0xffff ||
                (propId >= 0x8000 && !named.names(current,[propId])[0]) || !value) {
                localProblems.push({ index, tag:p.tag, code:0x80040102 });
                continue;
            }
            const trial = { ...updated, [propId]:value };
            if (Object.keys(trial).length > 256 || size(trial) > MAX_OBJECT_BYTES) {
                localProblems.push({ index,tag:p.tag,code:0x8007000e });
                continue;
            }
            updated[propId] = value;
        }
        problems = localProblems;
        if (JSON.stringify(updated) === JSON.stringify(before?.properties || {})) return [];
        const prior = current.list('mapiObjectProperties', record => record.id !== id);
        const others = prior.filter(record => valid(current, { type:record.objectType, id:record.objectId }));
        const orphaned = prior.filter(record => !others.includes(record));
        if (others.length >= 512 || others.reduce((total,record) => total+size(record.properties),size(updated)) > MAX_MAILBOX_BYTES)
            fail(0x8007000e);
        return [
            ...orphaned.map(record => ({ collection:'mapiObjectProperties', id:record.id, value:null })),
            { collection:'mapiObjectProperties', id, value:{ objectType:object.type, objectId:object.id, properties:updated } }
        ];
    });
    return problems;
}

module.exports = { read,set };
