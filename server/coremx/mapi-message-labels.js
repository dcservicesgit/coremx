'use strict';
// Outlook metadata projects onto the same flags/categories used by EAS and webmail.
const crypto=require('node:crypto'),w=require('./wbxml');
const KEYWORDS={nameKind:1,guid:'2903020000000000c000000000000046',name:'Keywords'};
const KEY=crypto.createHash('sha256').update(JSON.stringify(KEYWORDS)).digest('hex');
function categoryId(scope) {
    const entry=scope.get('mapiNamedProperties',KEY);
    return entry?.nameKind===1&&entry.guid===KEYWORDS.guid&&entry.name===KEYWORDS.name ? entry.propertyId : undefined;
}
function kind(scope,id) {return id===0x1090?'flag':id===categoryId(scope)?'labels':undefined;}
function valid(scope,tag,value) {
    const field=kind(scope,tag>>>16),type=tag&0xffff;
    if(field==='flag')return type===3&&[0,1,2].includes(value);
    if(field==='labels')return [0x101e,0x101f].includes(type)&&Array.isArray(value)&&value.length<=20&&value.every(v=>typeof v==='string'&&v.length<=64&&!v.includes('\0'));
    return true;
}
function read(scope,item,tag) {
    const field=kind(scope,tag>>>16),type=tag&0xffff;
    if(!item||!field)return undefined;
    if(field==='flag'&&(item.flag!==undefined||item.starred!==undefined)) {
        const status=item.flag!==undefined?Number(w.value(item.flag,'Email:Status','0')):item.starred?2:0;
        return {value:type===3&&[1,2].includes(status)?status:undefined};
    }
    if(field==='labels'&&(item.categories!==undefined||item.labels!==undefined)) {
        const labels=item.categories!==undefined?w.children(item.categories,'Email:Category').map(n=>w.value(n)):item.labels;
        return {value:[0x101e,0x101f].includes(type)?labels:undefined};
    }
}
function changes(scope,object) {
    const result={};
    for(const id of object.changedMetadata||[]) {
        const field=kind(scope,id);if(!field)continue;
        const value=object.removedMetadata?.has(id)?undefined:object.values.get(id);
        if(field==='flag') {
            result.starred=value===2;
            result.flag=w.node('Email:Flag',w.node('Email:Status',String(value||0)));
        } else {
            result.labels=value||[];
            result.categories=w.node('Email:Categories',result.labels.map(v=>w.node('Email:Category',v)));
        }
    }
    return result;
}
function tags(scope,item) {
    if(!item)return [];
    const result=[],id=categoryId(scope);
    if(read(scope,item,0x10900003)?.value!==undefined)result.push(0x10900003);
    if(id&&read(scope,item,id*65536+0x101f)?.value!==undefined)result.push(id*65536+0x101f);
    return result;
}
module.exports={valid,read,changes,tags};
