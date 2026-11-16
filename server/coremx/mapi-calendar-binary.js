'use strict';
// MS-OXOCAL 2.2.1.27, 2.2.1.39 and 2.2.1.41. Native definitions
// remain native metadata; the effective rule also feeds the shared EAS model.
const crypto=require('node:crypto'),tz=require('./timezone');
const MAGIC=Buffer.from('040000008200e00074c5b7101a82e008','hex');
const fail=()=>{throw Object.assign(new Error('Invalid MAPI calendar binary'),{mapiCode:0x80070057});};
function globalId(bytes) {
    if(!Buffer.isBuffer(bytes)||bytes.length<41||bytes.length>4096||!bytes.subarray(0,16).equals(MAGIC)||
        bytes.subarray(16,20).some(Boolean)||bytes.subarray(28,36).some(Boolean)||bytes.readUInt32LE(36)!==bytes.length-40)fail();
    return crypto.createHash('sha256').update(bytes).digest('hex');
}
function makeGlobalId(uid) {
    const bytes=Buffer.alloc(72);MAGIC.copy(bytes);bytes.writeUInt32LE(32,36);
    crypto.createHash('sha256').update(String(uid)).digest().copy(bytes,40);return bytes;
}
function checkedZone(bytes) {
    const encoded=bytes.toString('base64');try{tz.decodeZone(encoded);}catch{fail();}return encoded;
}
function legacyZone(bytes) {
    if(!Buffer.isBuffer(bytes)||bytes.length!==48||bytes.readUInt16LE(12)!==bytes.readUInt16LE(14)||
        bytes.readUInt16LE(30)!==bytes.readUInt16LE(32))fail();
    const zone=Buffer.alloc(172);bytes.copy(zone,0,0,4);bytes.copy(zone,84,4,8);bytes.copy(zone,168,8,12);
    bytes.copy(zone,68,14,30);bytes.copy(zone,152,32,48);return checkedZone(zone);
}
function definition(bytes) {
    if(!Buffer.isBuffer(bytes)||bytes.length<76||bytes[0]!==2||bytes[1]!==1||bytes.readUInt16LE(4)!==2)fail();
    const chars=bytes.readUInt16LE(6),header=bytes.readUInt16LE(2);
    if(chars>260||header!==6+2*chars||bytes.length<4+header)fail();
    const count=bytes.readUInt16LE(8+chars*2);
    if(!count||count>1024||bytes.length!==4+header+66*count)fail();
    let key;try{key=new TextDecoder('utf-16le',{fatal:true}).decode(bytes.subarray(8,8+2*chars));}catch{fail();}
    if(key.includes('\0'))fail();
    let effective,prior=-1;
    for(let i=0;i<count;i++) {
        const rule=bytes.subarray(4+header+66*i,4+header+66*(i+1)),flags=rule.readUInt16LE(4),year=rule.readUInt16LE(6);
        if(rule[0]!==2||rule[1]!==1||rule.readUInt16LE(2)!==62||flags&~3||year<prior||rule.subarray(8,22).some(Boolean))fail();
        prior=year;
        const zone=Buffer.alloc(172);rule.copy(zone,0,22,26);rule.copy(zone,84,26,30);rule.copy(zone,168,30,34);
        rule.copy(zone,68,34,50);rule.copy(zone,152,50,66);checkedZone(zone);
        if(flags&2){if(effective)fail();effective=zone;}
    }
    if(!effective)fail();return {key,timezone:checkedZone(effective)};
}
module.exports={globalId,makeGlobalId,legacyZone,definition};
