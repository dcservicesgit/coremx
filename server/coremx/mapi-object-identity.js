'use strict';
const { Writer,guid } = require('./mapi-binary');
const ids = require('./mapi-identifiers');
const directory = require('./mapi-directory');
function property(scope,box,object,item,tag) {
    const type = tag & 0xffff, id = tag >>> 16;
    if (![ 'logon','folder','message' ].includes(object.type)) return undefined;
    if(object.type!=='logon') {
        const tracked=require('./mapi-change-tracking').property(box,{...item,kind:object.type==='folder'?'folders':'messages'},tag);
        if(tracked!==undefined)return tracked;
    }
    if(type===251&&object.type!=='logon') {
        if(id===0x0fff)return object.type==='message'?ids.serverId(box,item.folder,item.id):ids.serverId(box,item.id);
        if(id===0x0e09)return ids.serverId(box,object.type==='message'?item.folder:item.parent||item.id);
    }
    if (type === 258) {
        if (id === 0x0ffb) return ids.storeEntryId(box);
        if (id === 0x0fff) return object.type === 'logon' ? ids.storeEntryId(box)
            : object.type === 'folder' ? ids.folderEntryId(box,item.id) : ids.messageEntryId(box,item.folder,item.id);
        if (id === 0x0e09 && object.type === 'message') return ids.folderEntryId(box,item.folder);
        if (id === 0x0e09 && object.type === 'folder') return ids.folderEntryId(box,item.parent||item.id);
        if (id === 0x0ff6 && object.type !== 'logon') return new Writer().u64(ids.fid(box,item.id)).finish();
        if (object.type === 'logon') {
            if ([0x6619,0x661b].includes(id)) return directory.property(box,0x0fff0102).value;
            if (id === 0x6638) {
                const map=new Writer().u16(1).bytes(guid(box.id)),local=scope.get('mapiReplicaState','local');
                if (local) map.u16(2).bytes(guid(local.guid));
                map.u16(3).bytes(guid(require('./mapi-change-tracking').namespace(box)));
                return map.finish();
            }
        }
        if (['logon','folder'].includes(object.type)) {
            const special = { 0x35e0:'mapi_ipm',0x35e5:'mapi_views',0x35e6:'mapi_common',0x35e7:'mapi_search' }[id];
            if (special) return ids.folderEntryId(box,special);
            const folderType = {0x35e2:6,0x35e3:4,0x35e4:5,0x36d0:8,0x36d1:9,0x36d3:10,0x36d4:7,0x36d7:3}[id];
            if (folderType) {
                const folder = scope.list('folders',f => f.type===folderType)[0];
                return folder && ids.folderEntryId(box,folder.id);
            }
        }
    }
    if (object.type === 'logon') {
        if (id === 0x661c && [30,31].includes(type)) return box.name || box.email;
        if (id === 0x340e && type === 3) return scope.list('folders',f=>f.searchFolder&&f.searchCriteria).length ? 0x01000000 : 0;
        if (id === 0x3602 && type === 3) return scope.list('messages').length;
        if (id === 0x0e08 && [3,20].includes(type)) {
            const size = scope.list('messages').reduce((total,m) => total+(m.size || 0),0);
            return type===20 ? BigInt(size) : size;
        }
    }
    return undefined;
}
module.exports = { property };
