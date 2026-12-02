'use strict';
// Derived routing indexes only. The encrypted store remains authoritative and
// each lookup returns a fresh record, including current enablement and owner.
class DirectoryIndex {
    constructor(store) {
        this.store = store;
        this.rebuild();
        this.onChange = record => {
            try {
                for (const change of record.changes) {
                    if (this.records.has(change.collection)) this.update(change.collection, change.id,
                        change.value === null ? null : this.store.get(change.collection, change.id));
                }
            } catch { this.dirty = true; }
        };
        store.on('change', this.onChange);
        store.once('closing', () => store.removeListener('change', this.onChange));
    }
    rebuild() {
        this.records = new Map(); this.addresses = new Map(); this.domainCounts = new Map(); this.serial = 0;
        for (const kind of ['mailboxes', 'aliases', 'domains']) {
            this.records.set(kind, new Map()); this.addresses.set(kind, new Map());
            for (const value of this.store.list(kind)) this.update(kind, value.id, value);
        }
        this.dirty = false;
    }
    update(kind, id, value) {
        const records = this.records.get(kind), addresses = this.addresses.get(kind), old = records.get(id);
        const address = kind === 'domains' ? value?.name : value?.email;
        // Quota, enablement, owner and alias-target changes need no index churn:
        // lookups read those fields from the authoritative record each time.
        if (old && old.address === address) return;
        if (old) {
            const ids = addresses.get(old.address);
            ids?.delete(id); if (!ids?.size) addresses.delete(old.address);
            if (kind !== 'domains') this.countDomain(old.address, -1);
            records.delete(id);
        }
        if (typeof address !== 'string') return;
        records.set(id, { address, order: old?.order ?? this.serial++ });
        if (!addresses.has(address)) addresses.set(address, new Set());
        addresses.get(address).add(id);
        if (kind !== 'domains') this.countDomain(address, 1);
    }
    countDomain(address, delta) {
        const domain = address.split('@')[1];
        if (!domain) return;
        const count = (this.domainCounts.get(domain) || 0) + delta;
        if (count) this.domainCounts.set(domain, count); else this.domainCounts.delete(domain);
    }
    current() { if (this.dirty) this.rebuild(); }
    find(kind, address, enabled = false) {
        this.current();
        let result, order = Infinity;
        // Usually one ID. Stable order also preserves legacy duplicate-record
        // behaviour without making an index update change the selected record.
        for (const id of this.addresses.get(kind).get(address) || []) {
            const value = this.store.get(kind, id), record = this.records.get(kind).get(id);
            if ((kind === 'domains' ? value?.name : value?.email) !== address || enabled && !value?.enabled) continue;
            if (record.order < order) { result = value; order = record.order; }
        }
        return result;
    }
    mailbox(address) {
        const alias = this.find('aliases', address);
        return this.find('mailboxes', alias?.target || address, true);
    }
    hasAddress(address) { return !!(this.find('mailboxes', address) || this.find('aliases', address)); }
    hasDomain(domain) { return !!this.find('domains', domain); }
    domainInUse(domain) { this.current(); return (this.domainCounts.get(domain) || 0) > 0; }
}
module.exports = { DirectoryIndex };
