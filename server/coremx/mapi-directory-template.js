'use strict';
const {Writer}=require('./mapi-binary');
// MS-OXOABKT: one page followed by label/read-only edit pairs. All offsets
// address ANSI strings relative to the beginning of the complete TRowSet.
function template() {
    const fields=[['Display name',0x3001001f],['Email',0x39fe001f],['Account',0x3a00001f],['First name',0x3a06001f],['Last name',0x3a11001f],['Company',0x3a16001f],['Phone',0x3a08001f]];
    const rows=[{x:0,width:0,y:0,height:0,type:8,flags:0,tag:0,size:0,text:'General'}];
    fields.forEach(([label,tag],index)=>{
        const y=12+index*24;
        rows.push({x:8,width:92,y,height:16,type:0,flags:0,tag:0,size:0,text:label+':'},
            {x:104,width:260,y,height:16,type:1,flags:0x20,tag,size:8192,text:'*'});
    });
    const w=new Writer().u32(1).u32(rows.length),strings=[];let offset=8+36*rows.length;
    for(const row of rows) {
        const text=new Writer().string(row.text).finish();
        for(const value of [row.x,row.width,row.y,row.height,row.type,row.flags,row.tag,row.size,offset])w.u32(value);
        strings.push(text);offset+=text.length;
    }
    return w.bytes(Buffer.concat(strings)).finish();
}
module.exports={template};
