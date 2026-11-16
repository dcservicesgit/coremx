'use strict';
const fail=()=>{throw Object.assign(new Error('Invalid address-book value'),{mapiCode:0x80070057});};
function present(r) {const flag=r.u8();if(flag!==0&&flag!==255)fail();return flag===255;}
function read(r,type) {
    if(type&0x1000) {
        if(![0x1003,0x1014,0x101e,0x101f,0x1040,0x1048,0x1102].includes(type))fail();
        if(!present(r))return undefined;
        const count=r.u32();if(count>256)fail();return Array.from({length:count},()=>read(r,type&0xfff));
    }
    if([30,31,258].includes(type)) {
        if(!present(r))return undefined;
        if(type===258){const count=r.u32();if(count>128*1024)fail();return Buffer.from(r.take(count));}
        return r.string(type===31,8192);
    }
    if(type===3||type===10)return r.u32();
    if(type===11)return !!r.u8();
    if(type===20||type===64)return r.u64();
    if(type===72)return Buffer.from(r.take(16));
    fail();
}
module.exports={read,present};
