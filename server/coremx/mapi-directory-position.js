'use strict';
const {mid}=require('./mapi-directory'),{compare}=require('./mapi-table');
function ordered(items) {
    const ids=items.map(mid);
    if(new Set(ids).size!==ids.length||ids.some(id=>id<16))
        throw Object.assign(new Error('Directory identifier collision'),{mapiCode:0x80004005});
    return [...items].sort((a,b)=>compare(a.name,b.name)||mid(a)-mid(b));
}
function locate(stat,items,fractional=false) {
    if(stat[6]!==1252)return {code:0x8004011e};
    if(stat[1]!==0)return {code:0x80040405};
    if(stat[0]!==0)return {code:0x80040102};
    let position;
    if(stat[2]===0)position=0;
    else if(stat[2]===2)position=items.length;
    else if(stat[2]===1&&fractional)position=stat[5]?Math.min(items.length,Number(BigInt(items.length)*BigInt(stat[4])/BigInt(stat[5]))):0;
    else {position=items.findIndex(item=>mid(item)===stat[2]);if(position<0)return {code:0x8004010f};}
    const initial=position;position=Math.max(0,Math.min(items.length,position+(stat[3]|0)));
    return {code:0,position,moved:position-initial};
}
function at(stat,items,position) {
    const result=[...stat];result[2]=position===items.length?2:mid(items[position]);result[4]=position;result[5]=items.length;return result;
}
module.exports={ordered,locate,at};
