'use strict';
const {Reader,Writer}=require('./mapi-binary');
const {value:readValue}=require('./mapi-compose');
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI restriction unavailable'),{mapiCode:code});};
function parse(bytes) {
    if (!bytes.length) return null;
    const r=new Reader(bytes),result=read(r);r.end();return result;
}
// Address-book HTTP uses wide counts and nullable tagged/string/binary pointers.
// Mailbox ROP restrictions retain their separate compact encoding.
function read(r,{directory=false}={}) {
    let nodes=0;
    function present() {const flag=r.u8();if(flag!==0&&flag!==255)fail(0x80070057);return flag===255;}
    function value(type) {
        return directory?require('./mapi-directory-values').read(r,type):readValue(r,type);
    }
    function node(depth=0) {
        if (depth>16 || ++nodes>256) fail(0x80070057);
        const result={type:r.u8()};
        if ([0,1].includes(result.type)) {
            const count=directory?r.u32():r.u16();if(count>256)fail(0x80070057);
            result.children=Array.from({length:count},()=>node(depth+1));
        } else if (result.type===2) result.child=node(depth+1);
        else if ([3,4].includes(result.type)) {
            if(result.type===3) {result.fuzzy=r.u32();if((result.fuzzy&0xffff)>2 || result.fuzzy&~0x70003)fail(0x80070057);}
            else {result.relop=r.u8();if(result.relop>5)fail();}
            result.tag=r.u32();
            if(directory&&!present())return result;
            result.valueTag=r.u32();
            if((result.tag&0xfff)!==(result.valueTag&0xfff) || (result.valueTag&0x1000))fail(0x80070057);
            result.value=value(result.valueTag&0xffff);
        } else if(result.type===5) {
            result.relop=r.u8();result.tag=r.u32();result.otherTag=r.u32();
            if(result.relop>5)fail();
        } else if(result.type===6) {
            result.relop=r.u8();result.tag=r.u32();result.mask=r.u32();
            if(result.relop>1 || (result.tag&0xffff)!==3)fail(0x80070057);
        } else if(result.type===7) {result.relop=r.u8();result.tag=r.u32();result.size=r.u32();if(result.relop>5)fail();}
        else if(result.type===8) result.tag=r.u32();
        else if(result.type===10) {
            const count=r.u8();result.comments=[];
            for(let i=0;i<count;i++){const tag=r.u32();if(tag&0x1000)fail(0x80070057);result.comments.push({tag,value:value(tag&0xffff)});}
            const present=r.u8();if(present>1)fail(0x80070057);
            result.child=present ? node(depth+1) : null;
        } else if(result.type===11) {result.count=r.u32();result.child=node(depth+1);}
        else throw Object.assign(new Error('MAPI restriction unavailable'),{mapiCode:0x80040102,mapiRestrictionType:result.type});
        return result;
    }
    return node();
}
function compare(a,b) {
    if(Buffer.isBuffer(a)&&Buffer.isBuffer(b))return Buffer.compare(a,b);
    if(typeof a==='string'&&typeof b==='string'){a=a.toLocaleLowerCase('en-US');b=b.toLocaleLowerCase('en-US');}
    return a<b ? -1 : a>b ? 1 : 0;
}
const relation=(op,a,b)=>{const n=compare(a,b);return [n<0,n<=0,n>0,n>=0,n===0,n!==0][op];};
function content(a,b,fuzzy) {
    if(Buffer.isBuffer(a)&&Buffer.isBuffer(b))return (fuzzy&0xffff)===0 ? a.equals(b) : (fuzzy&0xffff)===1 ? a.includes(b) : a.subarray(0,b.length).equals(b);
    if(typeof a!=='string'||typeof b!=='string')return false;
    if(fuzzy&0x60000){a=a.normalize('NFD').replace(/\p{M}/gu,'');b=b.normalize('NFD').replace(/\p{M}/gu,'');}
    if(fuzzy&0x50000){a=a.toLocaleLowerCase('en-US');b=b.toLocaleLowerCase('en-US');}
    return (fuzzy&0xffff)===0 ? a===b : (fuzzy&0xffff)===1 ? a.includes(b) : a.startsWith(b);
}
async function matches(node,get) {
    if(!node)return true;
    // Count is a collection operation. It must never silently become a row test.
    if(node.type===11)fail();
    if(node.type===0){for(const child of node.children)if(!await matches(child,get))return false;return true;}
    if(node.type===1){for(const child of node.children)if(await matches(child,get))return true;return false;}
    if(node.type===2)return !await matches(node.child,get);
    if(node.type===10)return matches(node.child,get);
    // Client-defined server IDs carry the opaque full entry ID after Ours=0.
    // Native Ours=1 values compare with the compact provider representation.
    if(node.type===4&&(node.tag&0xffff)===251&&[0x0fff,0x0e09].includes(node.tag>>>16)&&Buffer.isBuffer(node.value)&&node.value[0]===0){
        const value=await get(((node.tag&0xffff0000)|258)>>>0);
        return value!==undefined&&relation(node.relop,value,node.value.subarray(1));
    }
    const value=await get(node.tag);
    if(node.type===8)return value!==undefined;
    if(value===undefined||([3,4].includes(node.type)&&node.value===undefined))return false;
    if(node.type===3)return (Array.isArray(value)?value:[value]).some(item=>content(item,node.value,node.fuzzy));
    if(node.type===4)return (Array.isArray(value)?value:[value]).some(item=>relation(node.relop,item,node.value));
    if(node.type===5){const other=await get(node.otherTag);return other!==undefined&&relation(node.relop,value,other);}
    if(node.type===6)return node.relop ? (Number(value)&node.mask)!==0 : (Number(value)&node.mask)===0;
    if(node.type===7) {
        const size=Buffer.isBuffer(value)?value.length : typeof value==='string'?Buffer.byteLength(value,(node.tag&0xffff)===31?'utf16le':'latin1')
            : ({2:2,3:4,11:1,20:8,64:8,72:16}[node.tag&0xffff]);
        if(size===undefined)fail();return relation(node.relop,size,node.size);
    }
    fail();
}
async function select(node,items,get) {
    // Prepare each Count against its complete child set, independently of Boolean
    // sibling order. Counters do not reset at page/cursor boundaries. Keep only
    // matching indices, never parsed MIME/property caches for an entire mailbox.
    async function compile(n) {
        if(!n)return async()=>true;
        if(n.type===11) {
            const child=await compile(n.child),indices=new Set();
            for(let i=0;i<items.length&&indices.size<n.count;i++)
                if(await child(items[i],i,{}))indices.add(i);
            return async(item,index)=>indices.has(index);
        }
        if(n.type===0||n.type===1) {
            const children=[];for(const child of n.children)children.push(await compile(child));
            return async(item,index,cache)=>{
                for(const child of children) {
                    const result=await child(item,index,cache);
                    if(n.type===0&&!result)return false;
                    if(n.type===1&&result)return true;
                }
                return n.type===0;
            };
        }
        if(n.type===2){const child=await compile(n.child);return async(item,index,cache)=>!await child(item,index,cache);}
        if(n.type===10)return compile(n.child);
        return (item,index,cache)=>matches(n,tag=>get(item,tag,cache));
    }
    const predicate=await compile(node),selected=[];
    for(let i=0;i<items.length;i++)if(await predicate(items[i],i,{}))selected.push(items[i]);
    return selected;
}
function serialize(node,unicode,encodeValue) {
    if(!node)return Buffer.alloc(0);
    const w=new Writer(),tag=value=>[30,31].includes(value&0xffff) ? ((value&0xffff0000)|(unicode?31:30))>>>0 : value;
    function typed(original,value) {const converted=tag(original),bytes=encodeValue(converted,value);if(!bytes)fail();w.u32(converted).bytes(bytes);}
    function write(n) {
        w.u8(n.type);
        if([0,1].includes(n.type)){w.u16(n.children.length);n.children.forEach(write);}
        else if(n.type===2)write(n.child);
        else if([3,4].includes(n.type)){if(n.type===3)w.u32(n.fuzzy);else w.u8(n.relop);w.u32(tag(n.tag));typed(n.valueTag,n.value);}
        else if(n.type===5)w.u8(n.relop).u32(tag(n.tag)).u32(tag(n.otherTag));
        else if(n.type===6)w.u8(n.relop).u32(n.tag).u32(n.mask);
        else if(n.type===7)w.u8(n.relop).u32(tag(n.tag)).u32(n.size);
        else if(n.type===8)w.u32(tag(n.tag));
        else if(n.type===10){w.u8(n.comments.length);for(const p of n.comments)typed(p.tag,p.value);w.u8(n.child?1:0);if(n.child)write(n.child);}
        else if(n.type===11){w.u32(n.count);write(n.child);}
        else fail();
    }
    write(node);return w.finish();
}
module.exports={parse,read,matches,select,serialize};
