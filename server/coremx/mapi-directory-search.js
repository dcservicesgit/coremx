'use strict';
const {dn}=require('./mapi-identifiers'),{mid,property}=require('./mapi-directory'),restrictions=require('./mapi-restrictions');
const normalize=value=>String(value||'').normalize('NFKC').toLocaleLowerCase('en-US').trim();
function candidates(items,value) {
    const name=normalize(value),address=name.replace(/^(?:=\s*)?smtp:\s*/,'');
    if(!name)return [];
    const exact=items.filter(entry=>normalize(entry.email)===address||normalize(dn(entry))===name);
    if(exact.length||address!==name)return exact;
    return items.filter(entry=>[entry.name,entry.firstName,entry.lastName,entry.email.split('@')[0]].some(term=>normalize(term).startsWith(name)));
}
function compile(node,items) {
    if(!node)return async()=>true;
    // NSPI count-limited searches require their own cursor/result-set semantics.
    if(node.type===11)throw Object.assign(new Error('Unsupported directory count restriction'),{mapiCode:0x80040102});
    if([0,1].includes(node.type)) {
        const children=node.children.map(child=>compile(child,items));
        return async entry=>{for(const child of children){const result=await child(entry);if(node.type===0&&!result)return false;if(node.type===1&&result)return true;}return node.type===0;};
    }
    if(node.type===2){const child=compile(node.child,items);return async entry=>!await child(entry);}
    if(node.type===10)return compile(node.child,items);
    if(node.type===4&&node.tag>>>16===0x360c) {
        if(node.relop!==4||![30,31].includes(node.tag&0xffff))throw Object.assign(new Error('Unsupported directory ANR restriction'),{mapiCode:0x80040102});
        const matches=new Set(candidates(items,node.value).map(mid));return async entry=>matches.has(mid(entry));
    }
    return entry=>restrictions.matches(node,tag=>property(entry,tag)?.value);
}
module.exports={candidates,compile};
