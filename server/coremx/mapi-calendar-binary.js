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
// MS-OXOCAL's examples store a year followed by fourteen zero bytes.
// Outlook's Auxiliary Reference persists the full SYSTEMTIME stStart instead.
function ruleStart(rule) {
    const [year,month,weekday,day,hour,minute,second,ms]=Array.from({length:8},(_,i)=>rule.readUInt16LE(6+2*i));
    if(!month&&!weekday&&!day&&!hour&&!minute&&!second&&!ms) {
        if(!year)return -Infinity;if(year<1601||year>9999)fail();return Date.UTC(year,0,1);
    }
    if(year<1601||year>9999||month<1||month>12||weekday>6||day<1||day>31||hour>23||minute>59||second>59||ms>999)fail();
    const at=Date.UTC(year,month-1,day,hour,minute,second,ms),date=new Date(at);
    if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)fail();return at;
}
function definition(bytes) {
    if(!Buffer.isBuffer(bytes)||bytes.length<76||bytes[0]!==2||bytes[1]!==1||bytes.readUInt16LE(4)!==2)fail();
    const chars=bytes.readUInt16LE(6),header=bytes.readUInt16LE(2);
    if(chars>260||header!==6+2*chars||bytes.length<4+header)fail();
    const count=bytes.readUInt16LE(8+chars*2);
    if(!count||count>1024||bytes.length!==4+header+66*count)fail();
    let key;try{key=new TextDecoder('utf-16le',{fatal:true}).decode(bytes.subarray(8,8+2*chars));}catch{fail();}
    if(key.includes('\0'))fail();
    let effective,prior=-Infinity;
    for(let i=0;i<count;i++) {
        const rule=bytes.subarray(4+header+66*i,4+header+66*(i+1)),flags=rule.readUInt16LE(4),start=ruleStart(rule);
        if(rule[0]!==2||rule[1]!==1||rule.readUInt16LE(2)!==62||flags&~3||start<prior)fail();
        prior=start;
        const zone=Buffer.alloc(172);rule.copy(zone,0,22,26);rule.copy(zone,84,26,30);rule.copy(zone,168,30,34);
        rule.copy(zone,68,34,50);rule.copy(zone,152,50,66);checkedZone(zone);
        if(flags&2){if(effective)fail();effective=zone;}
    }
    if(!effective)fail();return {key,timezone:checkedZone(effective)};
}
module.exports={globalId,makeGlobalId,legacyZone,definition};
