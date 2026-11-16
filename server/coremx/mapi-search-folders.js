'use strict';
const crypto=require('node:crypto');
const restrictions=require('./mapi-restrictions');
const fail=code=>{throw Object.assign(new Error('MAPI search folder unavailable'),{mapiCode:code});};
async function select(scope,folder,allFolders,get) {
    if(!folder.searchFolder || !folder.searchCriteria)return [];
    const criteria=folder.searchCriteria,selected=new Set(criteria.folders);
    if(criteria.recursive) {
        let changed=true;
        while(changed) {changed=false;for(const child of allFolders)if(selected.has(child.parent)&&!selected.has(child.id)){selected.add(child.id);changed=true;}}
    }
    const expression=restrictions.parse(Buffer.from(criteria.restriction,'base64'));
    return restrictions.select(expression,scope.list('messages',m=>selected.has(m.folder)),get);
}
async function set(scope,folderId,op,folders,resolve) {
    // Legacy Outlook also passes background/foreground scheduling hints (0x20/0x10).
    // Results here are evaluated synchronously; accepting a hint does not change matching.
    if(op.flags&~0x7003f || (op.flags&3)===3 || (op.flags&12)===12 || (op.flags&0x30)===0x30 || (op.flags&0x30000)===0x30000)fail(0x80070057);
    // Static and indexed searches require different result retention/index semantics.
    if(op.flags&0x50000)fail(0x80040102);
    if(op.restrictionBytes.length>32768)fail(0x80070057);
    await scope.transaction('mapi-search-criteria:'+crypto.randomUUID(),current=>{
        const folder=current.get('folders',folderId);
        if(!folder?.searchFolder)fail(0x80040102);
        const prior=folder.searchCriteria;
        if(op.flags&1) {
            if(!prior)fail(0x80040605);
            // Retire an in-flight evaluator in every handler, including one
            // started by a different client context. Retain the saved criteria.
            return [{collection:'folders',id:folderId,value:{...folder,searchCriteria:{...prior,generation:crypto.randomUUID()}}}];
        }
        const targets=op.searchFolders.length ? [...new Set(op.searchFolders.map(id=>resolve(folders(current),id).id))] : prior?.folders;
        const bytes=op.restrictionBytes.length ? op.restrictionBytes.toString('base64') : prior?.restriction;
        if(!targets?.length || !bytes)fail(0x80040605);
        if(targets.includes(folderId))fail(0x490);
        return [{collection:'folders',id:folderId,value:{...folder,searchCriteria:{folders:targets,restriction:bytes,recursive:!!(op.flags&4),generation:crypto.randomUUID()}}}];
    });
}
module.exports={select,set};
