'use strict';
const crypto=require('node:crypto');
const {Reader,Writer}=require('./mapi-binary');
const {fid}=require('./mapi-identifiers');
const tables=require('./mapi-table');
const fail=code=>{throw Object.assign(new Error('MAPI categorized view unavailable'),{mapiCode:code});};
const MAX_GROUPS=4096;
function canonical(value,foldStrings=false) {
    if(value==null)return ['missing'];
    if(Buffer.isBuffer(value))return ['binary',value.toString('base64')];
    if(typeof value==='bigint')return ['integer64',value.toString()];
    if(typeof value==='string')return ['string',foldStrings ? value.toLocaleLowerCase('en-US') : value];
    if(Array.isArray(value))return value.map(item=>canonical(item,foldStrings));
    if(typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key],foldStrings)]));
    return value;
}
function signature(box,table) {
    return crypto.createHash('sha256').update(JSON.stringify(canonical({box:box.id,folder:table.folder,
        associated:!!table.associated,orders:table.orders||[],categories:table.categories||0,
        instance:tables.instanceTag(table.columns,table.orders),restriction:table.restriction}))).digest();
}
async function model(box,table,items,get) {
    const sig=signature(box,table);
    if(!table.categories) {const rows=await tables.order(items,table.orders,get);return {rows,all:rows,headers:new Map(),signature:sig};}
    const root={children:new Map()},headers=new Map(),orders=table.orders.slice(0,table.categories);
    for(const item of items) {
        let parent=root,path=[],values=new Map();
        const unread=!(Number(await get(item,0x0e070003))&1);
        for(const [level,order] of orders.entries()) {
            const value=await get(item,order.tag),key=JSON.stringify(canonical(value,true));path=[...path,key];
            values=new Map(values);values.set(order.tag>>>16,{tag:order.tag,value});
            let group=parent.children.get(key);
            if(!group) {
                if(headers.size>=MAX_GROUPS)fail(0x80040117);
                const bytes=crypto.createHash('sha256').update(sig).update(JSON.stringify(path)).digest();
                const categoryId=(BigInt('0x'+bytes.subarray(0,6).toString('hex'))<<16n)|0xffffn;
                if(headers.has(categoryId.toString()))fail(0x80004005);
                const expanded=table.categoryState?.get(categoryId.toString()) ?? level<table.expanded;
                group={type:'category',id:'category_'+categoryId.toString(16),categoryId,folder:table.folder,
                    level,values,children:new Map(),leaves:[],count:0,unread:0,expanded,value};
                parent.children.set(key,group);headers.set(categoryId.toString(),group);
            }
            group.count++;if(unread)group.unread++;
            parent=group;
        }
        parent.leaves.push({...item,depthLevel:table.categories});
    }
    const rows=[],all=[];
    async function walk(parent,visible=true) {
        const groups=[...parent.children.values()];
        if(groups.length) {
            const direction=orders[groups[0].level].direction;
            groups.sort((a,b)=>tables.compare(a.value,b.value)*(direction ? -1 : 1));
            for(const group of groups){all.push(group);if(visible)rows.push(group);await walk(group,visible&&group.expanded);}
        } else for(const item of await tables.order(parent.leaves||[],table.orders.slice(table.categories),get)) {
            all.push(item);if(visible)rows.push(item);
        }
    }
    await walk(root);return {rows,all,headers,signature:sig};
}
function property(box,object,tag) {
    const id=tag>>>16,type=tag&0xffff;
    if([0x6748,0x6749,0x674a,0x674d].includes(id)&&type===20)
        return id===0x674d ? object.categoryId : id===0x674a ? 0n : fid(box,object.folder);
    if(type===3) {
        const values={0x674e:0,0x0ff5:object.expanded ? 3 : 4,0x3005:object.level,0x3602:object.count,0x3603:object.unread};
        if(Object.hasOwn(values,id))return values[id];
    }
    if(id===0x0ff6&&type===258)return new Writer().u64(object.categoryId).u32(0).finish();
    const p=object.values.get(id);if(!p)return undefined;
    const source=p.tag&0xfff,target=type&0xfff;
    if(source!==target&&!([30,31].includes(source)&&[30,31].includes(target)))return undefined;
    return type&0x1000&&!(type&0x2000) ? p.value===undefined ? undefined : [p.value] : p.value;
}
function token(box,row,position=0) {
    return row ? {id:(row.type==='category' ? row.categoryId : fid(box,row.id)).toString(),number:row.mvInstance?.number||0,position}
        : {id:'0',number:0,position,end:true};
}
const same=(a,b)=>a.id===b.id&&a.number===b.number;
function locate(box,view,mark) {
    if(mark.end)return {position:view.rows.length,missing:false};
    if(mark.id==='0')return {position:0,missing:false};
    let position=view.rows.findIndex(row=>same(token(box,row),mark));
    if(position>=0)return {position,missing:false};
    const start=view.all.findIndex(row=>same(token(box,row),mark));
    if(start>=0) {
        const visible=new Map(view.rows.map((row,index)=>[row,index]));
        for(const row of view.all.slice(start+1))if(visible.has(row))return {position:visible.get(row),missing:true};
        return {position:view.rows.length,missing:true};
    }
    return {position:Math.min(mark.position||0,view.rows.length),missing:true};
}
function exportState(box,view,rowId,number) {
    const mark={id:rowId.toString(),number};
    const position=rowId===0n ? 0 : view.all.findIndex(row=>same(token(box,row),mark));
    if(position<0)fail(0x8004010f);
    const w=new Writer().bytes(Buffer.from('CMCS')).u8(1).bytes(view.signature).u64(rowId).u32(number).u32(position).u16(view.headers.size);
    for(const group of view.headers.values())w.u64(group.categoryId).u8(group.expanded ? 1 : 0);
    return w.finish();
}
function importState(bytes,signature) {
    try {
        const r=new Reader(bytes);
        if(!r.take(4).equals(Buffer.from('CMCS'))||r.u8()!==1||!r.take(32).equals(signature))fail(0x80040405);
        const mark={id:r.u64().toString(),number:r.u32(),position:r.u32()},count=r.u16(),overrides=new Map();
        if(count>MAX_GROUPS)fail(0x80040405);
        for(let i=0;i<count;i++) {
            const id=r.u64(),expanded=r.u8();
            if((id&0xffffn)!==0xffffn||expanded>1||overrides.has(id.toString()))fail(0x80040405);
            overrides.set(id.toString(),!!expanded);
        }
        r.end();return {mark,overrides};
    } catch {fail(0x80040405);}
}
module.exports={model,property,token,locate,exportState,importState,MAX_GROUPS};
