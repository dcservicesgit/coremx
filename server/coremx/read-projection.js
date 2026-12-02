'use strict';
const { ComputeWorkerPool } = require('./central')('modules/computeWorkerPool');
// Query/count fields only. Full records and invitation bodies stay with the
// authoritative store; page results hydrate just the selected message IDs.
const fields = ['blob', 'folder', 'date', 'read', 'starred', 'flag', 'labels', 'size', 'subject', 'from', 'to', 'hasAttachments'];
const stale = () => Object.assign(new Error('Mailbox changed while reading; retry the request'), { code: 'EPROJECTION_STALE' });
class ReadProjection {
    constructor(store, loadDocument) {
        this.store = store; this.loadDocument = loadDocument;
        this.dirty = true; this.closed = false; this.tail = Promise.resolve(); this.versions = new Map();
        this.queuedBytes = 0; this.queuedRows = 0; this.rebuilds = 0;
        this.pool = new ComputeWorkerPool({ module: require.resolve('./read-worker'), workers: 1,
            onRestart: () => { this.dirty = true; } });
        this.onChange = record => this.change(record);
        store.on('change', this.onChange);
        store.once('closing', () => { void this.close(); });
    }
    row(collection, id, value) {
        if (collection === 'mailboxes') return { mailbox: id, id, kind: 'mailbox', value: value ? {} : null };
        if (collection === 'devices') {
            const box = value?.mailbox;
            return box ? { mailbox: box, id, kind: 'touch', value: null } : null;
        }
        if (!collection.startsWith('mailbox_')) return null;
        const mailbox = collection.slice(8);
        const kind = id.startsWith('messages_') ? 'messages' : id.startsWith('folders_') ? 'folders' : 'touch';
        const recordId = kind === 'touch' ? id : id.slice(kind.length + 1);
        const record = value ? kind === 'messages'
            ? { ...Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]])), id: recordId }
            : { id: recordId, name: value.name, parent: value.parent, type: value.type } : null;
        return { mailbox, id: recordId, kind, value: record };
    }
    change(record) {
        const rows = record.changes.map(change => this.row(change.collection, change.id,
            this.store.records.get(change.collection)?.get(change.id))).filter(Boolean);
        for (const row of rows) this.versions.set(row.mailbox, record.sequence);
        if (!rows.length || this.dirty || this.closed) return;
        const bytes = Buffer.byteLength(JSON.stringify(rows));
        if (this.queuedBytes + bytes > 8 * 1024 * 1024 || this.queuedRows + rows.length > 4096) {
            this.dirty = true; return;
        }
        this.queuedBytes += bytes; this.queuedRows += rows.length;
        this.tail = this.tail.then(() => this.job('apply', { rows, sequence: record.sequence }, bytes))
            .catch(() => { this.dirty = true; })
            .finally(() => { this.queuedBytes -= bytes; this.queuedRows -= rows.length; });
    }
    job(task, payload, bytes = 1024, signal) {
        return this.pool.run(task, payload, { bytes, signal }).catch(error => {
            if (['ERR_SQLITE_ERROR', 'EWORKER_EXIT', 'EWORKER_TIMEOUT', 'EWORKER_RESULT'].includes(error.code)) this.dirty = true;
            throw error;
        });
    }
    async ready() {
        if (this.closed || this.store.closing || this.store.failed) throw stale();
        await this.tail;
        if (this.rebuilding) { await this.rebuilding; await this.tail; return; }
        if (!this.dirty) return;
        const sequence = this.store.sequence, rows = [];
        // Values are immutable between commits. Capture references once, then
        // transfer bounded batches; later commits are queued behind the rebuild.
        for (const [collection, records] of this.store.records) {
            if (collection !== 'mailboxes' && !collection.startsWith('mailbox_')) continue;
            for (const [id, value] of records) {
                const row = this.row(collection, id, value);
                if (row && row.kind !== 'touch') rows.push(row);
            }
        }
        this.versions.clear();
        for (const row of rows) this.versions.set(row.mailbox, sequence);
        this.dirty = false; this.rebuilds++;
        const rebuild = (async () => {
            await this.job('reset', { sequence });
            for (let start = 0; start < rows.length; start += 128) {
                const batch = rows.slice(start, start + 128);
                await this.job('apply', { rows: batch, sequence }, Buffer.byteLength(JSON.stringify(batch)));
            }
        })();
        this.rebuilding = rebuild;
        this.tail = rebuild.catch(() => { this.dirty = true; });
        try { await rebuild; await this.tail; }
        finally { if (this.rebuilding === rebuild) this.rebuilding = null; }
    }
    async consistent(mailbox, work, validate = () => {}) {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await this.ready();
                validate();
                if (this.dirty) throw stale();
                const revision = this.versions.get(mailbox) || 0;
                const result = await work();
                await this.tail;
                if (this.dirty || (this.versions.get(mailbox) || 0) !== revision) throw stale();
                validate();
                return result;
            } catch (error) {
                if (error.code !== 'EPROJECTION_STALE' || attempt === 2) throw error;
            }
        }
    }
    select(options, validate, project = value => value) {
        return this.consistent(options.mailbox, async () => project(await this.job('select', options)), validate);
    }
    overview(mailbox, project = value => value) {
        return this.consistent(mailbox, async () => project(await this.job('overview', { mailbox })));
    }
    async document(blob, signal) {
        const cached = await this.job('document', { blob }, 1024, signal);
        if (cached) return cached;
        const document = await this.loadDocument(blob, signal);
        await this.job('putDocument', { blob, document }, Buffer.byteLength(JSON.stringify(document)), signal);
        return document;
    }
    search(options, signal, validate, project = value => value) {
        return this.consistent(options.mailbox, async () => {
            const start = await this.job('searchStart', options, 4096, signal);
            try {
                for (;;) {
                    if (signal?.aborted) throw Object.assign(new Error('Search cancelled'), { code: 'EWORKER_ABORTED' });
                    const result = await this.job('searchStep', { id: start.id }, 1024, signal);
                    if (result.done) return project(result);
                    await Promise.all((result.needs || []).map(async item => {
                        const document = await this.loadDocument(item.blob, signal);
                        await this.job('searchSupply', { id: start.id, message: item.id, document },
                            Buffer.byteLength(JSON.stringify(document)), signal);
                    }));
                }
            } finally { await this.job('dropSearch', { id: start.id }).catch(() => {}); }
        }, validate);
    }
    async diagnostics() {
        await this.ready();
        return { ...await this.job('statistics', {}), ...this.pool.diagnostics(), rebuilds: this.rebuilds,
            queuedRows: this.queuedRows, queuedBytes: this.queuedBytes };
    }
    async close() {
        this.closed = true; this.store.removeListener('change', this.onChange);
        await this.pool.close();
    }
}
module.exports = { ReadProjection };
