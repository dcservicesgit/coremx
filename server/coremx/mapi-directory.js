'use strict';
// NSPI values use 32-bit binary/count fields, unlike mailbox ROP property values.
const crypto = require('node:crypto');
const { Writer, guid } = require('./mapi-binary');
const { dn } = require('./mapi-identifiers');
const PROVIDER = Buffer.from('dca740c8c042101ab4b908002b2fe182', 'hex');
const NOT_FOUND = 0x8004010f;
const mid = entry => crypto.createHash('sha256').update(entry.id).digest().readUInt32LE() & 0x7fffffff;
const DEFAULT_TAGS = [0x3001001f, 0x3002001f, 0x3003001f, 0x39fe001f, 0x0fff0102, 0x0ffe0003, 0x39000003];
const GAL=Object.freeze({id:'coremx-global-address-list',container:true,name:'Global Address List'});
const HIERARCHY_VERSION=1;

function property(entry, tag, context = {}) {
    if (!entry) return null;
    const id = tag >>> 16, requested = tag & 0xffff;
    if(entry.container) {
        if([0x3001,0x3002,0x3003].includes(id)&&[0,30,31].includes(requested))
            return {type:requested||31,value:{0x3001:entry.name,0x3002:'EX',0x3003:'/'}[id]};
        const numbers={0x3600:9,0x3005:0,0xfffd:0,0x3000:0,0x0ffe:4,0x3900:0x100};
        if(Object.hasOwn(numbers,id)&&[0,3].includes(requested))return {type:3,value:numbers[id]};
        if(id===0xfffb&&[0,11].includes(requested))return {type:11,value:false};
        if(id===0x0fff&&[0,258].includes(requested))return {type:258,value:context.ephemeral
            ? new Writer().u32(0x87).bytes(guid(context.serverId)).u32(1).u32(0x100).u32(0).finish()
            : new Writer().u32(0).bytes(PROVIDER).u32(1).u32(0x100).string('/').finish()};
        return null;
    }
    const strings = {
        0x3001: entry.name, 0x39ff: entry.name, 0x3a20: entry.name, 0x3002: 'EX', 0x3003: dn(entry), 0x39fe: entry.email,
        0x3a00: entry.email.split('@')[0], 0x3a06: entry.firstName || '',
        0x3a11: entry.lastName || '', 0x3a16: entry.company || '', 0x3a08: entry.phone || ''
    };
    if (Object.hasOwn(strings, id)) {
        if (![0, 30, 31].includes(requested)) return null;
        return { type: requested || 31, value: strings[id] };
    }
    if(id===0x3a40&&[0,11].includes(requested))return {type:11,value:false}; // MIME, without TNEF/RTF/OLE capability.
    const numbers = { 0x3000: mid(entry), 0x0ffe: 6, 0x3900: 0, 0x3905: 0, 0x3f08: 0, 0xfffd: 0, 0x3a71: 0 };
    if (Object.hasOwn(numbers, id)) return [0, 3].includes(requested) ? { type: 3, value: numbers[id] } : null;
    if (id === 0x800f && [0, 0x101e, 0x101f].includes(requested))
        return { type: requested || 0x101f, value: ['SMTP:' + entry.email] };
    if (![0, 258].includes(requested)) return null;
    let value;
    switch (id) {
        case 0x3902:
            value = new Writer().u32(0).bytes(PROVIDER).u32(1).u32(0).string(dn(entry)).finish();
            break;
        case 0x0fff:
            value = context.ephemeral
                ? new Writer().u32(0x87).bytes(guid(context.serverId)).u32(1).u32(0).u32(mid(entry)).finish()
                : new Writer().u32(0).bytes(PROVIDER).u32(1).u32(0).string(dn(entry)).finish();
            break;
        case 0x0ff6: value = new Writer().u32(mid(entry)).finish(); break;
        case 0x0ff9:
        case 0x8c6d: value = guid(entry.id); break;
        case 0x0ffb: value = PROVIDER; break;
        case 0x300b: value = Buffer.from('EX:' + dn(entry).toUpperCase() + '\0', 'ascii'); break;
        default: return null;
    }
    return { type: 258, value };
}

function encode(type, value) {
    const w = new Writer();
    if (type === 3 || type === 10) return w.u32(value).finish();
    if (type===11)return w.u8(value ? 1 : 0).finish();
    if (type === 30 || type === 31) {
        if (typeof value !== 'string' || value.length > 8192) return null;
        return w.u8(255).string(value, type === 31).finish();
    }
    if (type === 258) {
        if (!Buffer.isBuffer(value) || value.length > 65535) return null;
        return w.u8(255).u32(value.length).bytes(value).finish();
    }
    if (type === 0x101e || type === 0x101f) {
        if (!Array.isArray(value) || value.length > 100) return null;
        w.u8(255).u32(value.length);
        for (const string of value) {
            const encoded = encode(type & 0xfff, string);
            if (!encoded) return null;
            w.bytes(encoded);
        }
        return w.finish();
    }
    return null;
}

function tagged(entry, tags, context) {
    const w = new Writer().u32(tags.length);
    let missing = false;
    for (const tag of tags) {
        const p = property(entry, tag, context);
        const encoded = p && encode(p.type, p.value);
        if (!encoded) {
            missing = true;
            w.u32(((tag >>> 16) * 65536) + 10).u32(NOT_FOUND);
        } else w.u32(((tag >>> 16) * 65536) + p.type).bytes(encoded);
    }
    return { bytes: w.finish(), missing };
}

function row(entry, tags, context) {
    const w = new Writer().u8(1);
    for (const tag of tags) {
        const p = property(entry, tag, context);
        const encoded = p && encode(p.type, p.value);
        if (!(tag & 0xffff)) w.u16(encoded ? p.type : 10);
        if (!encoded) w.u8(10).u32(NOT_FOUND);
        else w.u8(0).bytes(encoded);
    }
    return w.finish();
}

module.exports = { mid, property, encode, tagged, row, DEFAULT_TAGS,GAL,HIERARCHY_VERSION };
