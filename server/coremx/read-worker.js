'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const compile = require('./query');
const { status } = require('./message-flags');
let db, sequence = 0, docBytes = 0, tick = 0, lastCandidates = 0;
const versions = new Map(), searches = new Map();
const DOC_BUDGET = 32 * 1024 * 1024, DOC_LIMIT = 1000;
const stale = () => Object.assign(new Error('Mailbox projection changed'), { code: 'EPROJECTION_STALE' });
const normalize = value => String(value || '').normalize('NFKC').toLowerCase();
function reset(at, maxPages = 65536) {
    if (!Number.isInteger(maxPages) || maxPages < 32 || maxPages > 65536) throw new Error('Invalid projection page budget');
    db?.close(); db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA temp_store=MEMORY; PRAGMA max_page_count=${maxPages};
        CREATE TABLE messages(mailbox TEXT,id TEXT,blob TEXT,folder TEXT,received REAL,unread INTEGER,starred INTEGER,data TEXT,
            PRIMARY KEY(mailbox,id));
        CREATE INDEX by_mail_date ON messages(mailbox,received DESC,id);
        CREATE INDEX by_folder_date ON messages(mailbox,folder,received DESC,id);
        CREATE INDEX by_unread ON messages(mailbox,unread,received DESC,id);
        CREATE INDEX by_starred ON messages(mailbox,starred,received DESC,id);
        CREATE TABLE folders(mailbox TEXT,id TEXT,data TEXT,PRIMARY KEY(mailbox,id));
        CREATE TABLE documents(blob TEXT UNIQUE,data TEXT,bytes INTEGER,touched INTEGER);
        CREATE VIRTUAL TABLE document_search USING fts5(blob UNINDEXED,text,tokenize='trigram case_sensitive 1');`);
    sequence = at; versions.clear(); searches.clear(); docBytes = 0; tick = 0;
}
function apply(rows, at) {
    db.exec('BEGIN');
    try {
        for (const row of rows) {
            const { mailbox, id, kind, value } = row;
            versions.set(mailbox, at);
            if (kind === 'messages') {
                if (!value) db.prepare('DELETE FROM messages WHERE mailbox=? AND id=?').run(mailbox, id);
                else db.prepare('INSERT OR REPLACE INTO messages VALUES(?,?,?,?,?,?,?,?)').run(mailbox, id,
                    value.blob || null, value.folder || '', Date.parse(value.date) || 0, Number(!value.read),
                    Number(!!value.starred || status(value) === 2), JSON.stringify(value));
            } else if (kind === 'folders') {
                if (!value) db.prepare('DELETE FROM folders WHERE mailbox=? AND id=?').run(mailbox, id);
                else db.prepare('INSERT OR REPLACE INTO folders VALUES(?,?,?)').run(mailbox, id, JSON.stringify(value));
            } else if (kind === 'mailbox' && !value) {
                db.prepare('DELETE FROM messages WHERE mailbox=?').run(mailbox);
                db.prepare('DELETE FROM folders WHERE mailbox=?').run(mailbox);
            }
        }
        db.exec('COMMIT'); sequence = Math.max(sequence, at);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function hints(hint, parameters) {
    if (!hint) return null;
    if (hint.term) {
        parameters.push('"' + hint.term.replace(/"/g, '""') + '"');
        // Unindexed/evicted documents remain candidates: no false negatives.
        return `(NOT EXISTS(SELECT 1 FROM documents d WHERE d.blob=m.blob)
            OR m.blob IN(SELECT blob FROM document_search WHERE document_search MATCH ?))`;
    }
    const parts = [], values = [];
    for (const child of hint.and || hint.or || []) {
        const local = [], sql = hints(child, local);
        if (!sql && hint.or) return null;
        if (sql) { parts.push(sql); values.push(...local); }
    }
    if (!parts.length) return null;
    parameters.push(...values);
    return '(' + parts.join(hint.and ? ' AND ' : ' OR ') + ')';
}
function selection(options, hint) {
    const params = [options.mailbox];
    let where = 'm.mailbox=? AND m.blob IS NOT NULL';
    if (options.folder) { where += ' AND m.folder=?'; params.push(options.folder); }
    if (options.unread) where += ' AND m.unread=1';
    if (options.starred) where += ' AND m.starred=1';
    const filter = hints(hint, params);
    if (filter) where += ' AND ' + filter;
    return { where, params };
}
function cacheDocument(blob, document) {
    const data = JSON.stringify(document), bytes = Buffer.byteLength(data);
    if (bytes > 4 * 1024 * 1024) return false;
    const previousBytes = docBytes;
    db.exec('BEGIN');
    try {
        const old = db.prepare('SELECT bytes FROM documents WHERE blob=?').get(blob);
        docBytes += bytes - (old?.bytes || 0);
        db.prepare('DELETE FROM document_search WHERE blob=?').run(blob);
        db.prepare('INSERT OR REPLACE INTO documents VALUES(?,?,?,?)').run(blob, data, bytes, ++tick);
        const text = normalize([document.subject, document.from?.text, document.to?.text, document.cc?.text,
            document.bcc?.text, document.text, ...(document.attachments || []).map(file => file.filename)].join('\n'));
        db.prepare('INSERT INTO document_search(blob,text) VALUES(?,?)').run(blob, text);
        while (docBytes > DOC_BUDGET || db.prepare('SELECT COUNT(*) AS n FROM documents').get().n > DOC_LIMIT) {
            const oldest = db.prepare('SELECT blob,bytes FROM documents ORDER BY touched LIMIT 1').get();
            db.prepare('DELETE FROM documents WHERE blob=?').run(oldest.blob);
            db.prepare('DELETE FROM document_search WHERE blob=?').run(oldest.blob);
            docBytes -= oldest.bytes;
        }
        db.exec('COMMIT');
        return true;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back on SQLITE_FULL. */ }
        docBytes = previousBytes;
        if (error.errcode === 13 || error.message.includes('database or disk is full')) return false;
        throw error;
    }
}
function cachedDocument(blob) {
    const row = db.prepare('SELECT data FROM documents WHERE blob=?').get(blob);
    if (!row) return null;
    db.prepare('UPDATE documents SET touched=? WHERE blob=?').run(++tick, blob);
    return JSON.parse(row.data);
}
function cursor(id) {
    const item = searches.get(id);
    if (!item || item.expires < Date.now() || (versions.get(item.options.mailbox) || 0) !== item.revision) {
        searches.delete(id); throw stale();
    }
    item.expires = Date.now() + 60000;
    return item;
}
async function evaluate(search, row, document) {
    const item = JSON.parse(row.data);
    const folder = db.prepare('SELECT data FROM folders WHERE mailbox=? AND id=?').get(search.options.mailbox, item.folder);
    const get = async () => {
        const doc = document || cachedDocument(item.blob);
        if (!doc) throw Object.assign(new Error('Document required'), { missing: true });
        return doc;
    };
    if (await search.test(item, get, folder ? JSON.parse(folder.data) : undefined)) search.matches.push(item.id);
}
module.exports = async function execute(task, input) {
    if (task === 'reset') { reset(input.sequence, input.maxPages); return {}; }
    if (!db) throw stale();
    if (task === 'apply') { apply(input.rows, input.sequence); return { sequence }; }
    if (task === 'overview') {
        return { revision: versions.get(input.mailbox) || 0, counts: db.prepare(`SELECT folder,COUNT(*) AS count,
            SUM(unread) AS unread FROM messages WHERE mailbox=? GROUP BY folder`).all(input.mailbox) };
    }
    if (task === 'document') return cachedDocument(input.blob);
    if (task === 'putDocument') return { cached: cacheDocument(input.blob, input.document) };
    if (task === 'statistics') return { sequence, documents: db.prepare('SELECT COUNT(*) AS n FROM documents').get().n,
        documentBytes: docBytes, searches: searches.size, lastCandidates, pages: db.prepare('PRAGMA page_count').get().page_count };
    if (task === 'select') {
        const { where, params } = selection(input);
        const total = db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE ${where}`).get(...params).n;
        const page = input.page ? ' LIMIT ? OFFSET ?' : '';
        const ids = db.prepare(`SELECT id FROM messages m WHERE ${where} ORDER BY received DESC,id${page}`)
            .all(...params, ...(input.page ? [input.limit, input.offset] : [])).map(row => row.id);
        return { ids, total, paged: !!input.page, revision: versions.get(input.mailbox) || 0 };
    }
    if (task === 'searchStart') {
        for (const [id, search] of searches) if (search.expires < Date.now()) searches.delete(id);
        if (searches.size >= 4) throw Object.assign(new Error('Search worker is busy'), { code: 'EWORKER_BUSY' });
        const test = compile(input.query), selected = selection(input, test.hint);
        // Snapshot only IDs/blob references. Full rows are read in bounded steps;
        // any committed mailbox change invalidates the cursor before reuse.
        const rows = db.prepare(`SELECT id,blob FROM messages m WHERE ${selected.where} ORDER BY received DESC,id LIMIT 250001`).all(...selected.params);
        if (rows.length > 250000) throw Object.assign(new Error('Search candidate limit'), { code: 'EWORKER_BUSY' });
        lastCandidates = rows.length;
        const id = crypto.randomUUID();
        searches.set(id, { options: input, rows, position: 0, pending: new Map(), matches: [], test,
            revision: versions.get(input.mailbox) || 0, expires: Date.now() + 60000 });
        return { id, candidates: rows.length };
    }
    if (task === 'searchStep') {
        const search = cursor(input.id), needs = [];
        for (let count = 0; count < 128 && search.position < search.rows.length && needs.length < 2; count++) {
            const ref = search.rows[search.position++];
            const row = db.prepare('SELECT data FROM messages WHERE mailbox=? AND id=?').get(search.options.mailbox, ref.id);
            if (!row) throw stale();
            try { await evaluate(search, row); }
            catch (error) {
                if (!error.missing) throw error;
                search.pending.set(ref.id, row); needs.push(ref);
            }
        }
        if (search.position === search.rows.length && !search.pending.size) {
            const matched = new Set(search.matches), ids = search.rows.filter(row => matched.has(row.id)).map(row => row.id);
            searches.delete(input.id);
            return { done: true, ids: search.options.page ? ids.slice(search.options.offset, search.options.offset + search.options.limit) : ids,
                total: ids.length, paged: !!search.options.page, revision: search.revision };
        }
        return { needs };
    }
    if (task === 'searchSupply') {
        const search = cursor(input.id), row = search.pending.get(input.message);
        if (!row) throw stale();
        const item = JSON.parse(row.data);
        cacheDocument(item.blob, input.document);
        await evaluate(search, row, input.document);
        search.pending.delete(input.message);
        return {};
    }
    if (task === 'dropSearch') { searches.delete(input.id); return {}; }
    throw new Error('Unknown read projection job');
};
