'use strict';
const crypto = require('node:crypto');
const { Reader, Writer, guid } = require('./mapi-binary');
const rops = require('./mapi-rops');
const directory = require('./mapi-directory');
const notifications = require('./mapi-notifications');
const TTL = 15 * 60000;
// Outlook can retain mailbox/directory contexts across several normal restarts
// without sending Disconnect. Keep room for those contexts until idle expiry.
const MAX_SESSIONS = 32;
const MAX_DEVICE_SESSIONS = 16;
const token = () => crypto.randomBytes(24).toString('base64url');
const auxiliary = (reader) => {
    reader.sized(4104);
    reader.end();
};
const state = (reader) =>
    reader.u8() ? Array.from({ length: 9 }, () => reader.u32()) : [0, 0, 0, 0, 0, 0, 1252, 1033, 1033];
const { mid } = directory;
const REQUEST_TYPES = new Set(('Connect Execute Disconnect NotificationWait PING Bind Unbind CompareMIds DNToMId GetMatches GetPropList GetProps GetSpecialTable GetTemplateInfo ModLinkAtt ModProps QueryColumns QueryRows ResolveNames ResortRestriction SeekEntries UpdateStat GetMailboxUrl GetAddressBookUrl').split(' '));
class Mapi {
    constructor(mail) {
        this.mail = mail;
        this.sessions = new Map();
        this.contactNotifications=new(require('./mapi-contact-notifications'))(mail,this.sessions,(event,fields)=>this.diagnostic(event,fields));
        this.searchJobs=new (require('./mapi-search-jobs'))(mail,this.sessions,(event,fields)=>this.diagnostic(event,fields));
        this.mail.store.on('mapi-search-complete',view=>{
            const box=this.mail.store.get('mailboxes',view.mailbox),scope=this.mail.store.forMailbox(view.mailbox);
            if(!box?.enabled||scope.get('folders',view.folder)?.searchCriteria?.generation!==view.generation)return;
            for(const session of this.sessions.values())if(session.endpoint==='mail'&&!session.invalid&&session.mailbox===box.id&&session.owner===box.owner){
                try{notifications.searchComplete(session,box,view.folder,session.objects,{scope,items:view.items});}
                catch{this.drop(session);}
            }
        });
        this.mail.store.on('change',(record,previous) => {
            for (const session of this.sessions.values()) {
                // Notification failures cannot turn an acknowledged durable write into an error.
                try {
                    const before=session.notifications?.length||0;
                    notifications.change(this.mail,session,record,previous,this.contactNotifications);
                    if(this.mail.configuration?.mapiDiagnostics===true&&session.endpoint==='mail'&&record.changes.some(c=>c.collection==='mailbox_'+session.mailbox))
                        this.diagnostic('notification-change',{queuedBefore:before,queuedAfter:session.notifications?.length||0,
                            subscriptions:[...session.objects.values()].filter(o=>o.type==='subscription').length,
                            waiting:!!session.waiting,context:crypto.createHash('sha256').update(session.id).digest('hex').slice(0,12)});
                }
                catch { session.invalid=true;session.wake?.(); }
                if (session.invalid) this.drop(session);
            }
        });
        for (const event of ['closing','unavailable']) this.mail.store.on(event,() => {
            for (const session of this.sessions.values()) this.drop(session);
        });
    }
    drop(session) {
        this.contactNotifications.cancel(session);
        session.invalid=true;
        session.wake?.();
        this.sessions.delete(session.id);
        if(session.endpoint==='mail')require('./mapi-spool').cleanup(this.mail,{mailbox:{id:session.mailbox}},
            {...session,objects:new Map()}).catch(()=>{});
    }
    notificationWait(request,headers,session) {
        request.releaseHeavy?.();
        const started=Date.now();
        const context=crypto.createHash('sha256').update(session.id).digest('hex').slice(0,12);
        this.diagnostic('notification-wait',{phase:'start',pending:notifications.pending(session),context});
        let complete=false,reason,resolve,timeout,waiter;
        const completion=new Promise(done => { resolve=done; });
        const finish=value => {
            if (complete) return;
            complete=true;reason=value;
            clearTimeout(timeout);
            request.signal?.removeEventListener('abort',abort);
            if (session.waiting===waiter) {delete session.waiting;delete session.wake;}
            session.expires=Date.now()+TTL;
            this.diagnostic('notification-wait',{phase:'end',reason:value,elapsedMs:Date.now()-started,pending:notifications.pending(session),context});
            resolve();
        };
        const abort=() => finish('abort');
        waiter={finish};
        session.waiting=waiter;
        session.wake=() => finish(session.invalid ? 'invalid' : 'event');
        timeout=setTimeout(() => finish('timeout'),300000);
        timeout.unref?.();
        request.signal?.addEventListener('abort',abort,{once:true});
        if (request.signal?.aborted) abort();
        else if (notifications.pending(session)) finish('event');
        const response=this.reply(headers,null,0,session);
        // Tiny PROCESSING/PENDING frames must reach Outlook before its idle
        // deadline. nginx otherwise buffers them until this long poll ends.
        response.headers.push(['x-accel-buffering','no']);
        // Waits are concurrent with Execute. Never overwrite its sequencing cookie.
        response.headers=response.headers.filter(([name,value]) => name!=='set-cookie' || !value.startsWith('CoreMXSequence='));
        response.body=(async function* () {
            try {
                yield Buffer.from('PROCESSING\r\n');
                while (!complete) {
                    let tick;
                    try { await Promise.race([completion,new Promise(done => {tick=setTimeout(done,15000);})]); }
                    finally {clearTimeout(tick);}
                    if (!complete) yield Buffer.from('PENDING\r\n');
                }
                if (reason==='abort') return;
                const code=session.invalid ? 10 : 0;
                session.expires=Date.now()+TTL;
                yield Buffer.from(`DONE\r\nX-ResponseCode: ${code}\r\nX-ElapsedTime: ${Date.now()-started}\r\nX-StartTime: ${new Date(started).toUTCString()}\r\n\r\n`);
                if (!code) yield new Writer().u32(0).u32(0).u32(notifications.pending(session) ? 1 : 0).u32(0).finish();
            } finally {
                clearTimeout(timeout);
                request.signal?.removeEventListener('abort',abort);
                if (session.waiting===waiter) {delete session.waiting;delete session.wake;}
                finish('abort');
            }
        })();
        return response;
    }
    diagnostic(event, details) {
        if (this.mail.configuration?.mapiDiagnostics !== true) return;
        // Only explicit protocol metadata; never request bodies, names, cookies or credentials.
        try { console.error('[coremx-mapi]', JSON.stringify({ event, ...details })); } catch {}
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
            // Required wire syntax (MS-OXCMAPIHTTP 2.2.3.3.7), not product certification.
            ['x-serverapplication', 'Exchange/15.00.0000.000'],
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
                    `${name}=${value}; Path=/mapi/${session.endpoint === 'mail' ? 'emsmdb' : 'nspi'}/; Secure; HttpOnly; SameSite=Strict`
                ]);
        const prefix = Buffer.from(
            `PROCESSING\r\nDONE\r\nX-ResponseCode: ${code}\r\nX-ElapsedTime: 0\r\nX-StartTime: ${new Date().toUTCString()}\r\n\r\n`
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
            if (!session.busy && !session.waiting && session.expires <= now) this.drop(session);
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
            if (cookies.CoreMXMapi && !session) return this.reply(headers,null,10);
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
            const replacing = session && session.endpoint === endpoint &&
                session.mailbox === auth.mailbox.id && session.owner === auth.mailbox.owner &&
                session.device === auth.device.id ? session : null;
            if (replacing?.busy) return this.reply(headers, null, 15);
            const deviceSessions=[...this.sessions.values()].filter(s=>s.device===auth.device.id&&s!==replacing).length;
            if (this.sessions.size - (replacing ? 1 : 0) >= MAX_SESSIONS || deviceSessions >= MAX_DEVICE_SESSIONS) {
                this.diagnostic('session-capacity',{endpoint,total:this.sessions.size,deviceSessions});
                return { status: 503, headers: [['retry-after', '60']], body: '' };
            }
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
                    if(!await require('./mapi-change-tracking').ensure(this.mail.store.forMailbox(auth.mailbox.id)))
                        return {status:503,headers:[['retry-after','1']],body:''};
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
                if (replacing) this.drop(replacing);
                this.sessions.set(session.id, session);
                return this.reply(headers, body, 0, session);
            } catch {
                return this.reply(headers, null, 12);
            }
        }
        if (
            !session || session.invalid ||
            session.endpoint !== endpoint ||
            session.mailbox !== auth.mailbox.id ||
            session.owner !== auth.mailbox.owner ||
            session.device !== auth.device.id
        )
            return this.reply(headers, null, 10);
        if (type==='NotificationWait' && endpoint==='mail') {
            try { r.u32();auxiliary(r); }
            catch {return this.reply(headers,null,12);}
            if (session.waiting) return this.reply(headers,new Writer().u32(0).u32(0x7ee).u32(0).u32(0).finish());
            return this.notificationWait(request,headers,session);
        }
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
                    const result = await this.mail.store.withContext({ auth,mapiSession:session.id }, () =>
                        rops.execute(this.mail, auth, session, buffer, max, (event, fields) => this.diagnostic(event, {...fields,context:crypto.createHash('sha256').update(session.id).digest('hex').slice(0,12)}))
                    );
                    // Best-effort lease cleanup cannot change a durable Save's
                    // acknowledgement. Expiry/offline maintenance also reclaims it.
                    try{await require('./mapi-spool').cleanup(this.mail,auth,session);}catch{}
                    body = new Writer().u32(0).u32(0).u32(0).sized(result).u32(0).finish();
                } catch (error) {
                    this.diagnostic('execute-error', { code: error.mapiCode || 0,
                        decodingRop: error.mapiRop?.toString(16) ?? null, decodingOffset:error.mapiOffset ?? null,
                        valueType:error.mapiValueType ?? null,restrictionType:error.mapiRestrictionType ?? null,count:error.mapiCount ?? null,
                        recipientPhase:error.mapiRecipientPhase??null,recipientFlags:error.mapiRecipientFlags??null,recipientType:error.mapiRecipientType??null,
                        unsupportedRop: /^Unsupported ROP: ([a-f0-9]{1,2})$/.exec(error.message)?.[1] || null });
                    if (!error.mapiCode) throw error;
                    body = new Writer().u32(0).u32(error.mapiCode).u32(0).u32(0).u32(0).finish();
                }
            } else if (
                (type === 'Disconnect' && endpoint === 'mail') ||
                (type === 'Unbind' && endpoint === 'directory')
            ) {
                if (type === 'Unbind') r.u32();
                auxiliary(r);
                this.drop(session);
                body = new Writer().u32(0).u32(0).u32(0).finish();
            } else if (type === 'DNToMId' && endpoint === 'directory') {
                body = await this.directoryIds(r);
            } else if (type === 'GetProps' && endpoint === 'directory') {
                body = await this.directoryProperties(r, session);
            } else if(type==='GetSpecialTable'&&endpoint==='directory') {
                body=this.directorySpecialTable(r);
            } else if(type==='GetMatches'&&endpoint==='directory') {
                body=await this.directoryMatches(r,session);
            } else if(type==='ResolveNames'&&endpoint==='directory') {
                body=await this.directoryResolve(r,session);
            } else if (type === 'QueryRows' && endpoint === 'directory') {
                body = await this.directoryRows(r, session);
            } else if(type==='UpdateStat'&&endpoint==='directory') {
                body=await this.directoryUpdateStat(r);
            } else if(type==='GetTemplateInfo'&&endpoint==='directory') {
                body=await this.directoryTemplateInfo(r);
            } else if(type==='SeekEntries'&&endpoint==='directory') {
                body=await this.directorySeek(r,session);
            } else {
                this.diagnostic('unsupported-request', { endpoint, requestType: REQUEST_TYPES.has(type) ? type : 'unknown' });
                return this.reply(headers, null, 5);
            }
            const sequence = session.sequence;
            session.sequence = token();
            session.expires = Date.now() + TTL;
            const response = this.reply(headers, body, 0, session);
            session.last = { sequence, fingerprint, requestId: headers['x-requestid'], response };
            if(type==='Execute'&&endpoint==='mail')this.searchJobs.schedule(auth,session);
            return response;
        } catch {
            return this.reply(headers, null, this.mail.store.failed ? 1 : 12);
        } finally {
            session.busy = false;
        }
    }
    async directoryTemplateInfo(r) {
        const flags=r.u32(),displayType=r.u32(),templateDn=r.u8()?r.string():null,codepage=r.u32(),locale=r.u32();auxiliary(r);
        const response=(code,properties=[])=>{
            this.diagnostic('directory-template',{flags,displayType,hasDn:templateDn!==null,codepage,locale,code,propertyCount:properties.length});
            const w=new Writer().u32(0).u32(code).u32(codepage).u8(code?0:255);
            if(!code){w.u32(properties.length);for(const [tag,value] of properties)w.u32(tag).bytes(directory.encode(tag&0xffff,value));}
            return w.u32(0).finish();
        };
        if(codepage!==1252)return response(0x8004011e);
        if(templateDn!==null) {
            const items=await this.mail.search.directory();
            if(!items.some(entry=>rops.dn(entry).toLowerCase()===templateDn.toLowerCase()))return response(0x8004011f);
        } else if(displayType!==0||![1033,2057].includes(locale))return response(0x8004011f);
        if(flags&4)return response(0x80040102); // Display-only templates have no address-creation script.
        const properties=[];
        if(flags&1)properties.push([0x00010102,require('./mapi-directory-template').template()]);
        if(flags&16)properties.push([0x3002001e,'EX']);
        return response(0,properties);
    }
    async directoryProperties(r, session) {
        const flags = r.u32(), stat = state(r);
        const count = r.u8() ? r.u32() : null;
        if (count !== null && count > 100) throw new Error('Directory property limit');
        const tags = count === null ? directory.DEFAULT_TAGS : Array.from({ length: count }, () => r.u32());
        auxiliary(r);
        this.diagnostic('directory-properties', { flags, codepage: stat[6], tags: tags.map(tag => tag.toString(16)) });
        const error = code => new Writer().u32(0).u32(code).u32(stat[6]).u8(0).u32(0).finish();
        if (stat[1] !== 0) return error(0x80040405);
        if (![1252, 1200].includes(stat[6]) || (stat[6] === 1200 && tags.some(tag => (tag & 0xffff) === 30)))
            return error(0x8004011e);
        const all = await this.mail.search.directory();
        if (new Set(all.map(mid)).size !== all.length) throw new Error('Directory identifier collision');
        const entry = stat[2]===0 ? directory.GAL : all.find(entry => mid(entry) === stat[2]);
        const result = directory.tagged(entry, tags, { ephemeral: !!(flags & 2), serverId: session.mailbox });
        if (result.bytes.length > 128 * 1024) return error(0x80040403);
        return new Writer().u32(0).u32(result.missing ? 0x00040380 : 0).u32(stat[6]).u8(255).bytes(result.bytes).u32(0).finish();
    }
    directorySpecialTable(r) {
        const flags=r.u32(),stat=state(r),version=r.u8() ? r.u32() : null;
        auxiliary(r);
        const templates=!!(flags&2),unicode=!templates&&!!(flags&4),codepage=unicode ? 1200 : templates ? 1252 : stat[6];
        const w=new Writer().u32(0);
        if(!templates&&!unicode&&codepage!==1252)
            return w.u32(0x8004011e).u32(codepage).u8(0).u8(0).u32(0).finish();
        w.u32(0).u32(codepage).u8(templates ? 0 : 255);
        if(!templates)w.u32(directory.HIERARCHY_VERSION);
        const rows=templates||version===directory.HIERARCHY_VERSION ? [] : [directory.GAL];
        w.u8(255).u32(rows.length);
        const tags=[0x0fff0102,0x36000003,0x30050003,0xfffd0003,unicode ? 0x3001001f : 0x3001001e,0xfffb000b];
        for(const entry of rows)w.bytes(directory.tagged(entry,tags).bytes);
        this.diagnostic('directory-special-table',{flags,codepage,version,templates,rowCount:rows.length});
        return w.u32(0).finish();
    }
    async directoryIds(r) {
        r.u32(); // Reserved: MS-OXCMAPIHTTP 2.2.5.4.1 requires the server to ignore it.
        const count = r.u8() ? r.u32() : 0;
        if (count > 1000) throw new Error('Directory name limit');
        const names = Array.from({ length: count }, () => r.string().toLowerCase());
        auxiliary(r);
        const all = await this.mail.search.directory();
        if (new Set(all.map(mid)).size !== all.length) throw new Error('Directory identifier collision');
        const ids = new Map(all.map(entry => [rops.dn(entry).toLowerCase(), mid(entry)]));
        const w = new Writer().u32(0).u32(0).u8(255).u32(count);
        // NSPI preserves input order and represents unknown/hidden DNs with zero.
        for (const name of names) w.u32(ids.get(name) || 0);
        return w.u32(0).finish();
    }
    async directoryMatches(r,session) {
        r.u32();
        const stat=state(r),reservedCount=r.u8() ? r.u32() : 0;
        if(reservedCount>1000)throw new Error('Directory identifier limit');
        for(let i=0;i<reservedCount;i++)r.u32();
        r.u32();
        const restrictions=require('./mapi-restrictions');
        this.diagnostic('directory-match-input',{sort:stat[0],codepage:stat[6],container:stat[1],reservedCount});
        let filter;
        try {filter=r.u8() ? restrictions.read(r,{directory:true}) : null;}
        catch(error) {
            this.diagnostic('directory-match-decode-error',{offset:r.offset,code:error.mapiCode||0,restrictionType:error.mapiRestrictionType??null,valueType:error.mapiValueType??null});
            throw error;
        }
        const named=!!r.u8();if(named){r.take(16);r.u32();}
        const requested=r.u32(),columnCount=r.u8() ? r.u32() : null;
        if(columnCount>100)throw new Error('Directory column limit');
        const columns=columnCount===null ? null : Array.from({length:columnCount},()=>r.u32());
        auxiliary(r);
        this.diagnostic('directory-matches',{sort:stat[0],codepage:stat[6],filter:filter?.type??null,filterTag:filter?.tag?.toString(16)??null,filterRelop:filter?.relop??null,named,requested,columnCount});
        const response=(code,items=[])=>{
            this.diagnostic('directory-match-result',{code,rowCount:items.length});
            const w=new Writer().u32(0).u32(code).u8(255);
            for(const n of stat)w.u32(n);
            w.u8(code ? 0 : 255);if(!code){w.u32(items.length);for(const item of items)w.u32(mid(item));}
            w.u8(!code&&columns!==null ? 255 : 0);
            if(!code&&columns!==null){w.u32(columns.length);for(const tag of columns)w.u32(tag);w.u32(items.length);for(const item of items)w.bytes(directory.row(item,columns,{ephemeral:true,serverId:session.mailbox}));}
            return w.u32(0).finish();
        };
        if(stat[6]!==1252)return response(0x8004011e);
        if(!filter)return response(0x80040102); // No object-valued directory links are advertised.
        if(stat[0]!==0)return response(0x80040102);
        if(stat[1]!==0)return response(0x80040405);
        const all=await this.mail.search.directory();
        if(new Set(all.map(mid)).size!==all.length || all.some(entry=>mid(entry)<16))throw new Error('Directory identifier collision');
        let predicate;
        try{predicate=require('./mapi-directory-search').compile(filter,all);}catch(error){if(error.mapiCode)return response(error.mapiCode);throw error;}
        const items=[];
        for(const entry of all)if(await predicate(entry))items.push(entry);
        items.sort((a,b)=>require('./mapi-table').compare(a.name,b.name)||mid(a)-mid(b));
        if(items.length>requested||items.length>1000)return response(0x80040403);
        // GetMatches preserves every other STAT field, unlike QueryRows.
        stat[1]=stat[2];
        const result=response(0,items);
        if(result.length>128*1024){stat[1]=0;return response(0x80040403);}
        return result;
    }
    async directoryResolve(r,session) {
        r.u32();const stat=state(r),count=r.u8()?r.u32():null;
        if(count>100)throw new Error('Directory column limit');
        const columns=count===null?directory.DEFAULT_TAGS:Array.from({length:count},()=>r.u32());
        const nameCount=r.u8()?r.u32():0;if(nameCount>1000)throw new Error('Directory name limit');
        const values=Array.from({length:nameCount},()=>r.string(true,2048));auxiliary(r);
        this.diagnostic('directory-resolve',{codepage:stat[6],nameCount,columnCount:columns.length});
        const error=code=>new Writer().u32(0).u32(code).u32(stat[6]).u8(0).u8(0).u32(0).finish();
        if(stat[1]!==0)return error(0x80040405);if(stat[6]!==1252)return error(0x8004011e);
        const all=await this.mail.search.directory();
        if(new Set(all.map(mid)).size!==all.length)throw new Error('Directory identifier collision');
        const results=[],rows=[],resolvedEntries=[];let size=32+4*nameCount+4*columns.length;
        for(const value of values) {
            const matches=require('./mapi-directory-search').candidates(all,value);
            results.push(matches.length===1?2:matches.length?1:0);
            if(matches.length===1) {
                const row=directory.row(matches[0],columns,{ephemeral:false,serverId:session.mailbox});size+=row.length;
                if(size>128*1024)return error(0x80040403);rows.push(row);resolvedEntries.push(matches[0]);
            }
        }
        const w=new Writer().u32(0).u32(0).u32(stat[6]).u8(255).u32(results.length);for(const result of results)w.u32(result);
        w.u8(255).u32(columns.length);for(const tag of columns)w.u32(tag);w.u32(rows.length);for(const row of rows)w.bytes(row);
        this.diagnostic('directory-resolve-result',{unresolved:results.filter(value=>value===0).length,ambiguous:results.filter(value=>value===1).length,resolved:results.filter(value=>value===2).length,rowCount:rows.length,columnTags:columns.map(tag=>tag.toString(16)),missingTags:columns.filter(tag=>resolvedEntries.some(entry=>!directory.property(entry,tag))).map(tag=>tag.toString(16)),permanentEntryIds:true});
        return w.u32(0).finish();
    }
    async directorySeek(r,session) {
        r.u32();const stat=state(r),values=require('./mapi-directory-values'),hasTarget=values.present(r),tag=hasTarget?r.u32():0,target=hasTarget?values.read(r,tag&0xffff):undefined;
        const explicit=values.present(r),count=explicit?r.u32():0;if(count>1000)throw new Error('Directory table limit');
        const ids=Array.from({length:count},()=>r.u32()),columnCount=values.present(r)?r.u32():null;if(columnCount>100)throw new Error('Directory column limit');
        const columns=columnCount===null?null:Array.from({length:columnCount},()=>r.u32());auxiliary(r);
        const response=(code,result=stat,selected=null)=>{
            this.diagnostic('directory-seek',{code,sort:stat[0],codepage:stat[6],container:stat[1],targetTag:tag.toString(16),explicit,requestedIds:count,columnCount,rowCount:selected?.length??null,position:code?null:result[4]});
            const w=new Writer().u32(0).u32(code).u8(255);for(const n of result)w.u32(n);
            w.u8(selected===null?0:255);if(selected!==null){w.u32(columns.length);for(const column of columns)w.u32(column);w.u32(selected.length);for(const entry of selected)w.bytes(directory.row(entry,columns,{ephemeral:true,serverId:session.mailbox}));}
            return w.u32(0).finish();
        };
        if(stat[6]!==1252)return response(0x8004011e);
        if(stat[1]!==0)return response(0x80040405);
        if(stat[0]!==0||![0x3001001e,0x3001001f].includes(tag)||typeof target!=='string')return response(0x80004005);
        const position=require('./mapi-directory-position'),all=position.ordered(await this.mail.search.directory()),byId=new Map(all.map(entry=>[mid(entry),entry])),items=explicit?ids.map(id=>byId.get(id)):all;
        const compare=require('./mapi-table').compare;
        if(explicit&&(items.some(entry=>!entry)||new Set(ids).size!==ids.length||items.some((entry,index)=>index&&compare(items[index-1].name,entry.name)>0)))return response(0x80040405);
        const index=items.findIndex(entry=>compare(entry.name,target)>=0);if(index<0)return response(0x8004010f);
        const result=position.at(stat,items,index),selected=columns===null?null:items.slice(index,explicit?undefined:index+100),body=response(0,result,selected);
        return body.length>128*1024?response(0x80040403):body;
    }
    async directoryUpdateStat(r) {
        r.u32(); // Reserved; ignored by the server.
        const stat=state(r),requested=!!r.u8();auxiliary(r);
        const position=require('./mapi-directory-position'),items=position.ordered(await this.mail.search.directory());
        const located=position.locate(stat,items,true),result=located.code?stat:position.at(stat,items,located.position);
        if(!located.code)result[3]=0; // Movement has been consumed; do not apply it on the next call.
        const w=new Writer().u32(0).u32(located.code).u8(255);for(const value of result)w.u32(value);
        w.u8(!located.code&&requested?255:0);if(!located.code&&requested)w.u32(located.moved>>>0);
        this.diagnostic('directory-update-stat',{code:located.code,sort:stat[0],codepage:stat[6],container:stat[1],requestedDelta:requested,rowCount:items.length,position:located.position??null,moved:located.moved??null});
        return w.u32(0).finish();
    }
    async directoryRows(r, session) {
        const flags = r.u32();
        const stat = state(r),
            count = r.u32();
        if (count > 1000)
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
        const position=require('./mapi-directory-position'),all=position.ordered(await this.mail.search.directory());
        const items = ids.length
            ? ids.map((id) => all.find((entry) => mid(entry) === id))
            : all;
        const located=ids.length?{code:stat[6]===1252?0:0x8004011e,position:0}:position.locate(stat,items);
        if(located.code) {
            const w=new Writer().u32(0).u32(located.code).u8(255);for(const value of stat)w.u32(value);return w.u8(0).u32(0).finish();
        }
        const start=located.position;
        const selected = items.slice(start, start + Math.min(requested, 100));
        let result=stat;
        if(!ids.length) {
            result=position.at(stat,items,start+selected.length);
            result[3]=0;
        }
        this.diagnostic('directory-rows',{flags,explicit:!!ids.length,requested,rowCount:selected.length,inputDelta:stat[3]|0,inputPosition:stat[4],inputTotal:stat[5],resultDelta:result[3]|0,position:result[4],total:result[5]});
        const w = new Writer().u32(0).u32(0).u8(255);
        for (const value of result) w.u32(value);
        w.u8(255).u32(columns.length);
        for (const tag of columns) w.u32(tag);
        w.u32(selected.length);
        for (const entry of selected) w.bytes(directory.row(entry, columns, { ephemeral: !!(flags & 2), serverId: session.mailbox }));
        return w.u32(0).finish();
    }
}
module.exports = { Mapi };
