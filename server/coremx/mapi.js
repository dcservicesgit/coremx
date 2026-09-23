'use strict';
const crypto = require('node:crypto');
const { Reader, Writer, guid } = require('./mapi-binary');
const rops = require('./mapi-rops');
const TTL = 15 * 60000;
const token = () => crypto.randomBytes(24).toString('base64url');
const auxiliary = (reader) => {
    reader.sized(4104);
    reader.end();
};
const state = (reader) =>
    reader.u8() ? Array.from({ length: 9 }, () => reader.u32()) : [0, 0, 0, 0, 0, 0, 1252, 1033, 1033];
const mid = (entry) => crypto.createHash('sha256').update(entry.id).digest().readUInt32LE() & 0x7fffffff;
class Mapi {
    constructor(mail) {
        this.mail = mail;
        this.sessions = new Map();
    }
    reply(headers, body, code = 0, session) {
        const requestType = /^[A-Za-z]{1,32}$/.test(headers['x-requesttype'] || '')
            ? headers['x-requesttype']
            : 'Unknown';
        const clean = (value) =>
            String(value || '')
                .replace(/[^\x20-\x7e]/g, '')
                .slice(0, 256);
        const output = [
            ['content-type', 'application/mapi-http'],
            ['cache-control', 'no-store'],
            ['x-content-type-options', 'nosniff'],
            ['x-requesttype', requestType],
            ['x-requestid', clean(headers['x-requestid'])],
            ['x-responsecode', String(code)],
            ['x-serverapplication', 'CoreMX/0.1'],
            ['x-pendingperiod', '15000'],
            ['x-expirationinfo', String(TTL)]
        ];
        if (headers['x-clientinfo']) output.push(['x-clientinfo', clean(headers['x-clientinfo'])]);
        if (session)
            for (const [name, value] of [
                ['CoreMXMapi', session.id],
                ['CoreMXSequence', session.sequence]
            ])
                output.push([
                    'set-cookie',
                    `${name}=${value}; Path=/mapi/; Secure; HttpOnly; SameSite=Strict`
                ]);
        const prefix = Buffer.from(
            `PROCESSING\r\nDONE\r\nX-ResponseCode: ${code}\r\nX-ElapsedTime: 0\r\nX-StartTime: ${new Date().toISOString()}\r\n\r\n`
        );
        return { status: 200, headers: output, body: Buffer.concat([prefix, body || Buffer.alloc(0)]) };
    }
    async handle(request, headers, bytes) {
        const path = new URL(request.target, 'https://coremx.invalid').pathname.toLowerCase();
        const endpoint = path === '/mapi/emsmdb/' ? 'mail' : path === '/mapi/nspi/' ? 'directory' : null;
        if (!endpoint) return this.reply(headers, null, 3);
        if (request.method !== 'POST') return this.reply(headers, null, 2);
        if (bytes.length > 262144) return this.reply(headers, null, 9);
        if (!headers['x-requesttype'] || !headers['x-requestid']) return this.reply(headers, null, 7);
        if (
            !/^[\x20-\x7e]{1,256}$/.test(headers['x-requestid']) ||
            headers['content-type']?.split(';')[0].toLowerCase() !== 'application/mapi-http'
        )
            return this.reply(headers, null, 4);
        const auth = await this.mail.authenticate(headers.authorization, request.peer);
        if (!auth || auth.device.protocol !== 'mapi' || auth.device.wipe)
            return {
                status: 401,
                headers: [
                    ['www-authenticate', 'Basic realm="CoreMX MAPI", charset="UTF-8"'],
                    ['cache-control', 'no-store']
                ],
                body: ''
            };
        if (this.mail.store.failed || this.mail.stopping) return { status: 503, body: '' };
        const now = Date.now();
        for (const [id, session] of this.sessions)
            if (!session.busy && session.expires <= now) this.sessions.delete(id);
        const type = headers['x-requesttype'];
        const cookies = Object.fromEntries(
            String(headers.cookie || '')
                .split(';')
                .map((part) => {
                    const i = part.indexOf('=');
                    return i < 0 ? ['', ''] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
                })
        );
        let session = this.sessions.get(cookies.CoreMXMapi);
        if (type === 'PING') {
            if (bytes.length) return this.reply(headers, null, 12);
            if (session) {
                if (
                    session.mailbox !== auth.mailbox.id ||
                    session.device !== auth.device.id ||
                    session.endpoint !== endpoint
                )
                    return this.reply(headers, null, 10);
                session.expires = now + TTL;
            }
            return this.reply(headers, Buffer.alloc(0), 0, session);
        }
        const creating =
            (type === 'Connect' && endpoint === 'mail') || (type === 'Bind' && endpoint === 'directory');
        const r = new Reader(bytes);
        if (creating) {
            if (
                this.sessions.size >= 32 ||
                [...this.sessions.values()].filter((s) => s.device === auth.device.id).length >= 4
            )
                return { status: 503, headers: [['retry-after', '60']], body: '' };
            try {
                let body;
                if (type === 'Connect') {
                    const userDn = r.string();
                    r.u32();
                    const codepage = r.u32();
                    r.u32();
                    r.u32();
                    auxiliary(r);
                    if (userDn.toLowerCase() !== rops.dn(auth.mailbox).toLowerCase() || codepage !== 1252)
                        return this.reply(headers, null, 11);
                    body = new Writer()
                        .u32(0)
                        .u32(0)
                        .u32(60000)
                        .u32(3)
                        .u32(1000)
                        .string('/o=CoreMX/ou=Mail/cn=Recipients/')
                        .string(auth.mailbox.email, true)
                        .u32(0)
                        .finish();
                } else {
                    const flags = r.u32();
                    const initial = state(r);
                    auxiliary(r);
                    if (flags & 0x20 || initial[1]) return this.reply(headers, null, 11);
                    body = new Writer().u32(0).u32(0).bytes(guid(auth.mailbox.id)).u32(0).finish();
                }
                session = {
                    id: token(),
                    sequence: token(),
                    mailbox: auth.mailbox.id,
                    device: auth.device.id,
                    endpoint,
                    owner: auth.mailbox.owner,
                    expires: now + TTL,
                    objects: new Map(),
                    nextHandle: 0,
                    busy: false
                };
                this.sessions.set(session.id, session);
                return this.reply(headers, body, 0, session);
            } catch {
                return this.reply(headers, null, 12);
            }
        }
        if (
            !session ||
            session.endpoint !== endpoint ||
            session.mailbox !== auth.mailbox.id ||
            session.owner !== auth.mailbox.owner ||
            session.device !== auth.device.id
        )
            return this.reply(headers, null, 10);
        if (session.busy) return this.reply(headers, null, 15);
        const fingerprint = crypto.createHash('sha256').update(type).update(bytes).digest('hex');
        if (
            session.last?.sequence === cookies.CoreMXSequence &&
            session.last.requestId === headers['x-requestid'] &&
            session.last.fingerprint === fingerprint
        )
            return session.last.response;
        if (session.sequence !== cookies.CoreMXSequence) return this.reply(headers, null, 15);
        session.busy = true;
        try {
            let body;
            if (type === 'Execute' && endpoint === 'mail') {
                const flags = r.u32(),
                    buffer = r.sized(),
                    max = r.u32();
                auxiliary(r);
                if (flags & ~7 || max < 8 || max > 262144) throw new Error('Invalid Execute options');
                try {
                    const result = await this.mail.store.withContext({ auth }, () =>
                        rops.execute(this.mail, auth, session, buffer, max)
                    );
                    body = new Writer().u32(0).u32(0).u32(0).sized(result).u32(0).finish();
                } catch (error) {
                    if (!error.mapiCode) throw error;
                    body = new Writer().u32(0).u32(error.mapiCode).u32(0).u32(0).u32(0).finish();
                }
            } else if (
                (type === 'Disconnect' && endpoint === 'mail') ||
                (type === 'Unbind' && endpoint === 'directory')
            ) {
                r.u32();
                auxiliary(r);
                this.sessions.delete(session.id);
                body = new Writer().u32(0).u32(0).u32(0).finish();
            } else if (type === 'QueryRows' && endpoint === 'directory') {
                body = await this.directoryRows(r);
            } else return this.reply(headers, null, 5);
            const sequence = session.sequence;
            session.sequence = token();
            session.expires = Date.now() + TTL;
            const response = this.reply(headers, body, 0, session);
            session.last = { sequence, fingerprint, requestId: headers['x-requestid'], response };
            return response;
        } catch {
            return this.reply(headers, null, this.mail.store.failed ? 1 : 12);
        } finally {
            session.busy = false;
        }
    }
    async directoryRows(r) {
        r.u32();
        const stat = state(r),
            count = r.u32();
        if (count > 1000 || stat[1] !== 0 || stat[6] !== 1252)
            throw new Error('Unsupported directory request');
        const ids = Array.from({ length: count }, () => r.u32()),
            requested = r.u32();
        const columns = r.u8()
            ? (() => {
                  const n = r.u32();
                  if (n > 100) throw new Error('Directory column limit');
                  return Array.from({ length: n }, () => r.u32());
              })()
            : [0x3001001f, 0x39fe001f];
        auxiliary(r);
        const all = await this.mail.search.directory();
        if (new Set(all.map(mid)).size !== all.length) throw new Error('Directory identifier collision');
        const items = ids.length
            ? ids.map((id) => all.find((entry) => mid(entry) === id)).filter(Boolean)
            : all;
        const start = ids.length ? 0 : Math.min(stat[4], items.length);
        const selected = items.slice(start, start + Math.min(requested, 100));
        stat[4] = start + selected.length;
        stat[5] = items.length;
        stat[2] = stat[4] >= items.length ? 2 : mid(items[stat[4]]);
        const w = new Writer().u32(0).u32(0).u8(255);
        for (const value of stat) w.u32(value);
        w.u8(255).u32(columns.length);
        for (const tag of columns) w.u32(tag);
        w.u32(selected.length);
        for (const entry of selected) {
            w.u8(1);
            for (const tag of columns) {
                const value = {
                    0x3001: entry.name,
                    0x3002: 'EX',
                    0x3003: rops.dn(entry),
                    0x39fe: entry.email,
                    0x3000: mid(entry),
                    0x0ffe: 6,
                    0x3900: 0
                }[tag >>> 16];
                const encoded = value === undefined ? null : rops.encodeValue(tag, value);
                if (!encoded) w.u8(10).u32(0x8004010f);
                else {
                    w.u8(0);
                    if ([30, 31, 258].includes(tag & 0xffff)) w.u8(255);
                    w.bytes(encoded);
                }
            }
        }
        return w.u32(0).finish();
    }
}
module.exports = { Mapi };
