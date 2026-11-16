'use strict';
// Outlook metadata projects onto the same flags/categories used by EAS and webmail.
const crypto=require('node:crypto'),w=require('./wbxml');
const flags=require('./message-flags');
const LINKED=[
    [0x8101,3,'taskStatus'],[0x8102,5,'percentComplete'],[0x811c,11,'taskComplete'],[0x810f,64,'taskDateCompleted']
].map(([lid,type,field])=>{const definition={nameKind:0,guid:'0320060000000000c000000000000046',lid};return {definition,type,field,key:crypto.createHash('sha256').update(JSON.stringify(definition)).digest('hex')};});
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
function linked(scope,cache) {
    return cache.linkedFlagProperties ||= LINKED.flatMap(field=>{
        const entry=scope.get('mapiNamedProperties',field.key);
        return entry?.nameKind===0&&entry.guid===field.definition.guid&&entry.lid===field.definition.lid?[{...field,id:entry.propertyId}]:[];
    });
}
function read(scope,item,tag,cache={}) {
    const field=kind(scope,tag>>>16),type=tag&0xffff;
    if(!item)return undefined;
    const known=item.flag!==undefined||item.starred!==undefined||item.mapiProperties?.[0x1090]?.type===3,status=flags.status(item);
    if(field==='flag'&&known) {
        return {value:type===3&&[1,2].includes(status)?status:undefined};
    }
    if(known&&(tag>>>16)===0x0e2b)return {value:type===3?((item.mapiProperties?.[0x0e2b]?.value||0)&~1)|(status?1:0):undefined};
    const related=known&&(tag>>>16)>=0x8000?linked(scope,cache).find(p=>p.id===(tag>>>16)):undefined;
    if(known&&((tag>>>16)===0x1091||related?.field==='taskDateCompleted')) {
        if(type!==64||status!==1)return {value:undefined};
        const time=flags.completeTime(item);
        if(time){const milliseconds=related?Date.parse(time.slice(0,10)+'T00:00:00.000Z'):Date.parse(time);return {value:(BigInt(milliseconds)+11644473600000n)*10000n};}
    }
    if(related&&related.field!=='taskDateCompleted') {
        const values={taskStatus:status===1?2:0,percentComplete:status===1?1:0,taskComplete:status===1};
        return {value:type===related.type?values[related.field]:undefined};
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
            const time=object.values.get(0x1091),complete=value===1&&typeof time==='bigint'?new Date(Number(time/10000n-11644473600000n)).toISOString():undefined;
            result.flag=w.node('Email:Flag',w.node('Email:Status',String(value||0)),complete?w.node('Email:CompleteTime',complete):null);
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
    const cache={};for(const field of linked(scope,cache)){const tag=field.id*65536+field.type;if(read(scope,item,tag,cache)?.value!==undefined)result.push(tag);}
    return result;
}
function changedTags(scope,before,after) {
    if(!before||!after)return [];
    const tags=[];
    if(JSON.stringify(before.flag)!==JSON.stringify(after.flag)||before.starred!==after.starred) {
        tags.push(0x10900003,0x0e2b0003,0x10910040);
        for(const field of linked(scope,{}))tags.push(field.id*65536+field.type);
    }
    if(JSON.stringify(before.categories)!==JSON.stringify(after.categories)||JSON.stringify(before.labels)!==JSON.stringify(after.labels)) {
        const id=categoryId(scope);if(id)tags.push(id*65536+0x101f);
    }
    if(tags.length)tags.push(0x30080040);
    return [...new Set(tags)];
}
module.exports={valid,read,changes,tags,changedTags};
