'use strict';
const crypto=require('node:crypto');
const categories=require('./mapi-categories');
const fail=code=>{throw Object.assign(new Error('MAPI bookmark unavailable'),{mapiCode:code});};
function create(box,table,view) {
    table.bookmarks ||= new Map();if(table.bookmarks.size>=64)fail(0x8007000e);
    let bytes;do {bytes=crypto.randomBytes(16);}while(table.bookmarks.has(bytes.toString('hex')));
    table.bookmarks.set(bytes.toString('hex'),categories.token(box,view.rows[table.position],table.position));return bytes;
}
function resolve(box,table,view,bytes) {
    const mark=bytes.length===16&&table.bookmarks?.get(bytes.toString('hex'));
    if(!mark)fail(0x80040405);return categories.locate(box,view,mark);
}
function remove(table,bytes) {
    if(bytes.length!==16||!table.bookmarks?.delete(bytes.toString('hex')))fail(0x80040405);
}
module.exports={create,resolve,remove};
