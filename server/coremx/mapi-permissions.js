'use strict';
const directory=require('./mapi-directory');
const OWNER_RIGHTS=0x7fb;
function rows(box,folder,flags) {
    const calendar=folder?.type===8 || folder?.containerClass==='IPF.Appointment';
    return [
        {type:'permission',id:'owner',memberId:1n,name:box.name||box.email,entry:directory.property(box,0x0fff0102).value,rights:OWNER_RIGHTS|((flags&2)&&calendar ? 0x1800 : 0)},
        {type:'permission',id:'default',memberId:0n,name:'',entry:Buffer.alloc(0),rights:0},
        {type:'permission',id:'anonymous',memberId:0xffffffffffffffffn,name:'Anonymous',entry:Buffer.alloc(0),rights:0}
    ];
}
function property(object,tag) {
    return {0x66710014:object.memberId,0x6672001f:object.name,0x6672001e:object.name,
        0x0fff0102:object.entry,0x66730003:object.rights}[tag];
}
module.exports={rows,property,OWNER_RIGHTS};
