'use strict';
const crypto = require('node:crypto');
const { Writer,guid } = require('./mapi-binary');
const dn = box => '/o=CoreMX/ou=Mail/cn=Recipients/cn=' + box.id;
const fid = (box,id) => (BigInt('0x'+crypto.createHash('sha256').update(box.id+':'+id).digest('hex').slice(0,12)) << 16n) | 1n;
const counter = (box,id) => new Writer().u64(fid(box,id)).finish().subarray(2);
const virtualFolders=new Set(['root','deferred','spooler','ipm','common','schedule','search','views','shortcuts'].map(id=>'mapi_'+id));
function folderEntryId(box,id) {
    return new Writer().u32(0).bytes(guid(box.id)).u16(1).bytes(guid(box.id)).bytes(counter(box,id)).u16(0).finish();
}
function messageEntryId(box,folder,id) {
    return new Writer().u32(0).bytes(guid(box.id)).u16(7).bytes(guid(box.id)).bytes(counter(box,folder)).u16(0)
        .bytes(guid(box.id)).bytes(counter(box,id)).u16(0).finish();
}
function serverId(box,folder,message) {
    return new Writer().u8(1).u64(fid(box,folder)).u64(message?fid(box,message):0n).u32(0).finish();
}
function storeEntryId(box) {
    return new Writer().u32(0).bytes(Buffer.from('38a1bb1005e5101aa1bb08002b2a56c2','hex')).u8(0).u8(0)
        .bytes(Buffer.from('454d534d44422e444c4c00000000','hex')).u32(0)
        .bytes(Buffer.from('1b55fa20aa6611cd9bc800aa002fc45a','hex')).u32(12).string('COREMX').string(dn(box)).finish();
}
module.exports = { dn,fid,counter,folderEntryId,messageEntryId,serverId,storeEntryId,virtualFolders };
