'use strict';
const w=require('./wbxml');
function status(item) {
    const saved=item?.mapiProperties?.[0x1090];
    const value=item?.flag!==undefined?Number(w.value(item.flag,'Email:Status','0'))
        : saved?.type===3?saved.value:item?.starred?2:0;
    return [1,2].includes(value)?value:0;
}
function completeTime(item) {
    const text=w.value(item?.flag,'Email:CompleteTime');
    if(text&&Number.isFinite(Date.parse(text)))return new Date(text).toISOString();
    if(item?.flag!==undefined)return undefined;
    const p=item?.mapiProperties?.[0x1091];
    if(p?.type===64&&p.encoding==='integer64') {
        const milliseconds=Number(BigInt(p.value)/10000n-11644473600000n);
        if(Number.isSafeInteger(milliseconds)&&Math.abs(milliseconds)<=8640000000000000)return new Date(milliseconds).toISOString();
    }
}
function eas(item) {
    if(item.flag!==undefined)return item.flag;
    const state=status(item),time=state===1?completeTime(item):undefined;
    return w.node('Email:Flag',state?w.node('Email:Status',String(state)):null,time?w.node('Email:CompleteTime',time):null);
}
module.exports={status,completeTime,eas};
