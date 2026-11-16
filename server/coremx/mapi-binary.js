'use strict';
// MS-OXCMAPIHTTP / MS-OXCROPS use little-endian integers, without implicit alignment.
const decoder = new TextDecoder('windows-1252');
const alphabet = decoder.decode(Buffer.from(Array.from({ length: 256 }, (_, index) => index)));
const codepoints = new Map([...alphabet].map((character, index) => [character, index]));
const ansi = (value) => Buffer.from([...String(value)].map((character) => codepoints.get(character) ?? 63));
class Reader {
    constructor(bytes) {
        this.bytes = bytes;
        this.offset = 0;
    }
    take(length) {
        if (!Number.isSafeInteger(length) || length < 0 || length > this.bytes.length - this.offset)
            throw new Error('Truncated MAPI buffer');
        const result = this.bytes.subarray(this.offset, this.offset + length);
        this.offset += length;
        return result;
    }
    u8() {
        return this.take(1)[0];
    }
    u16() {
        return this.take(2).readUInt16LE();
    }
    u32() {
        return this.take(4).readUInt32LE();
    }
    i32() {
        return this.take(4).readInt32LE();
    }
    u64() {
        return this.take(8).readBigUInt64LE();
    }
    f64() {
        return this.take(8).readDoubleLE();
    }
    string(unicode = false, max = 4096) {
        const start = this.offset,
            width = unicode ? 2 : 1;
        while (this.offset - start <= max) {
            const value = unicode ? this.u16() : this.u8();
            if (!value) {
                const bytes = this.bytes.subarray(start, this.offset - width);
                return unicode ? bytes.toString('utf16le') : decoder.decode(bytes);
            }
        }
        throw new Error('MAPI string limit');
    }
    sized(max = 262144) {
        const size = this.u32();
        if (size > max) throw new Error('MAPI buffer limit');
        return this.take(size);
    }
    end() {
        if (this.offset !== this.bytes.length) throw new Error('Trailing MAPI data');
    }
}
class Writer {
    constructor() {
        this.parts = [];
    }
    bytes(value) {
        this.parts.push(Buffer.from(value));
        return this;
    }
    u8(n) {
        return this.bytes(Buffer.from([n]));
    }
    u16(n) {
        const b = Buffer.alloc(2);
        b.writeUInt16LE(n);
        return this.bytes(b);
    }
    u32(n) {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(n >>> 0);
        return this.bytes(b);
    }
    u64(n) {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(n));
        return this.bytes(b);
    }
    f64(n) {
        const b = Buffer.alloc(8);
        b.writeDoubleLE(n);
        return this.bytes(b);
    }
    string(value, unicode = false) {
        const text = String(value).replace(/\0/g, '') + '\0';
        return this.bytes(unicode ? Buffer.from(text, 'utf16le') : ansi(text));
    }
    sized(value) {
        return this.u32(value.length).bytes(value);
    }
    finish() {
        return Buffer.concat(this.parts);
    }
}
function unpack(bytes) {
    const r = new Reader(bytes);
    const version = r.u16(),
        flags = r.u16(),
        size = r.u16(),
        actual = r.u16();
    if (version || flags & ~7 || !(flags & 4) || flags & 1 || size !== actual)
        throw new Error('Unsupported or invalid MAPI extended buffer');
    const body = Buffer.from(r.take(size));
    r.end();
    if (flags & 2) for (let i = 0; i < body.length; i++) body[i] ^= 0xa5;
    return body;
}
function pack(bytes) {
    if (bytes.length > 65535) throw new Error('MAPI extended buffer limit');
    return new Writer().u16(0).u16(4).u16(bytes.length).u16(bytes.length).bytes(bytes).finish();
}
function guid(value) {
    const bytes = Buffer.from(value.replace(/-/g, ''), 'hex');
    if (bytes.length !== 16) throw new Error('Invalid GUID');
    return Buffer.concat([
        Buffer.from(bytes.subarray(0, 4)).reverse(),
        Buffer.from(bytes.subarray(4, 6)).reverse(),
        Buffer.from(bytes.subarray(6, 8)).reverse(),
        bytes.subarray(8)
    ]);
}
const validServerId = bytes => Buffer.isBuffer(bytes) && bytes.length>=1 && bytes.length<=65535 &&
    (bytes[0]===0 || (bytes[0]===1 && bytes.length===21));
module.exports = { Reader, Writer, pack, unpack, guid, ansi, validServerId };
