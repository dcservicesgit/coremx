'use strict';
// Common scalar sorts. Categorization/multivalue expansion require their own row model.
const TYPES = new Set([2,3,11,20,30,31,64,72,251,258]);
const fail = code => { throw Object.assign(new Error('MAPI table sort unavailable'), { mapiCode:code }); };
function validate(op) {
    if (op.flags & ~1 || op.categories > op.orders.length || op.expanded > op.categories) fail(0x80070057);
    if (op.categories || op.expanded) fail(0x80040102);
    for (const {tag,direction} of op.orders) {
        if (![0,1].includes(direction) || !TYPES.has(tag & 0xffff)) fail(0x80070057);
    }
}
function compare(a,b) {
    if (a === undefined || a === null) return b === undefined || b === null ? 0 : -1;
    if (b === undefined || b === null) return 1;
    if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return Buffer.compare(a,b);
    if (typeof a === 'string' && typeof b === 'string') {
        a = a.toLocaleLowerCase('en-US'); b = b.toLocaleLowerCase('en-US');
    }
    return a < b ? -1 : a > b ? 1 : 0;
}
async function order(items,orders,value) {
    if (!orders?.length) return items;
    const keyed = [];
    for (const item of items) {
        const values = [];
        for (const spec of orders) values.push(await value(item,spec.tag));
        keyed.push({ item,values });
    }
    keyed.sort((a,b) => {
        for (let i=0;i<orders.length;i++) {
            const result = compare(a.values[i],b.values[i]);
            if (result) return orders[i].direction ? -result : result;
        }
        return compare(a.item.id ?? a.item.number,b.item.id ?? b.item.number);
    });
    return keyed.map(row => row.item);
}
module.exports = { validate,order };
