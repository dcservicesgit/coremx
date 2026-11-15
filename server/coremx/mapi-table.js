'use strict';
// Common scalar sorts. Categorization/multivalue expansion require their own row model.
const TYPES = new Set([2,3,11,20,30,31,64,72,251,258]);
const MULTI_TYPES=new Set([2,3,20,30,31,64,72,258]),MAX_EXTRA_ROWS=65536;
const fail = code => { throw Object.assign(new Error('MAPI table sort unavailable'), { mapiCode:code }); };
function validate(op) {
    if (op.flags & ~1 || op.categories > op.orders.length || op.expanded > op.categories) fail(0x80070057);
    if (op.categories || op.expanded) fail(0x80040102);
    for (const {tag,direction} of op.orders) {
        const type=tag&0xffff,multi=(type&0x3000)===0x3000;
        if (![0,1].includes(direction) || !(multi ? type===(0x3000|(type&0xfff))&&MULTI_TYPES.has(type&0xfff) : TYPES.has(type))) fail(0x80070057);
    }
}
function instanceTag(columns=[],orders=[]) {
    const tags=[...columns,...orders.map(order=>order.tag)].filter(tag=>tag&0x2000),ids=new Set();
    const types=new Set();
    for(const tag of tags) {
        if((tag&0xffff)!==(0x3000|(tag&0xfff))||!MULTI_TYPES.has(tag&0xfff))fail(0x80070057);
        ids.add(tag>>>16);
        types.add([30,31].includes(tag&0xfff) ? 31 : tag&0xfff);
    }
    if(ids.size>1)fail(0x80040117);
    if(types.size>1)fail(0x80070057);
    return tags[0];
}
async function expand(items,tag,value) {
    if(tag===undefined)return items;
    const expanded=[];let extra=0;
    for(const item of items) {
        const values=await value(item,(tag&~0x2000)>>>0);
        if(values!==undefined&&!Array.isArray(values))fail(0x80040117);
        if(values?.length>256)fail(0x80040117);
        if((extra+=Math.max(0,(values?.length||0)-1))>MAX_EXTRA_ROWS)fail(0x80040117);
        for(const [index,entry] of (values?.length ? values : [undefined]).entries())
            expanded.push({...item,mvInstance:{tag,value:entry,number:values?.length ? index+1 : 0}});
    }
    return expanded;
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
module.exports = { validate,order,instanceTag,expand,MAX_EXTRA_ROWS };
