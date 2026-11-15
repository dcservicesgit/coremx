'use strict';
const LIMIT = 2 * 1024 * 1024;
// Buffers and attachment snapshots are immutable. Mutations replace them, so an
// Execute response rejected for size cannot leak changes into the prior session.
function clone(objects) {
    return new Map(
        [...objects].map(([handle, object]) => [
            handle,
            {
                ...object,
                ...Object.fromEntries(
                    ['values', 'propertyTypes', 'recipients', 'attachments', 'streamValues','categoryState','bookmarks']
                        .filter((key) => object[key])
                        .map((key) => [key, new Map(object[key])])
                )
            }
        ])
    );
}
function size(objects) {
    const seen = new Set();
    const visit = (value) => {
        if (typeof value === 'string') return value.length * 2;
        if (!value || typeof value !== 'object' || seen.has(value)) return 0;
        seen.add(value);
        if (Buffer.isBuffer(value)) return value.length;
        if(value instanceof Map)return [...value].reduce((sum,[key,child])=>sum+48+visit(key)+visit(child),64);
        const values = value instanceof Set ? [...value] : Object.values(value);
        return values.reduce((sum, child) => sum + visit(child), 64);
    };
    return visit(objects);
}
function release(objects, handle) {
    for (const [child, object] of objects) if (object.parent === handle) release(objects, child);
    objects.delete(handle);
}
module.exports = { LIMIT, clone, size, release };
