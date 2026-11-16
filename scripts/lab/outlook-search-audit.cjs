'use strict';
// Inspect actual native search criteria/results through a separate read-only MAPI context.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {Writer}=require('../../server/coremx/mapi-binary'),{fid}=require('../../server/coremx/mapi-identifiers');
const restrictions=require('../../server/coremx/mapi-restrictions');
async function main(){
    const root=path.resolve('.cache/live-acceptance/windows'),credential=JSON.parse(await fs.readFile(path.join(root,'outlook-device.json'),'utf8'));
    const client=await require('./outlook-mapi-client.cjs')(credential),{rop,box}=client;
    const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
    const rows=async(handle,tags)=>{
        const columns=new Writer().u8(0).u16(tags.length);for(const tag of tags)columns.u32(tag);await rop(0x12,handle,columns);
        const items=[];
        for(let page=0;page<8;page++){
            const r=await rop(0x15,handle,new Writer().u8(0).u8(1).u16(100)),origin=r.u8(),count=r.u16();
            for(let i=0;i<count;i++){
                const flagged=r.u8();assert.ok([0,1].includes(flagged));const item=[];
                for(const tag of tags){const flag=flagged?r.u8():0;if(flag===10){item.push({error:r.u32()});continue;}assert.equal(flag,0);
                    const type=tag&0xffff;item.push(type===31?r.string(true):type===3?r.u32():type===11?!!r.u8():r.u64());}
                items.push(item);
            }
            r.end();if(origin===2||!count)return items;
        }
        throw new Error('Bounded lab audit exceeded hierarchy/result limit');
    };
    const shape=node=>{
        if(!node)return null;
        return {type:node.type,...node.count!==undefined?{count:node.count}:{},...node.tag?{tag:node.tag.toString(16)}:{},
            ...node.relop!==undefined?{relop:node.relop}:{},...node.fuzzy!==undefined?{fuzzy:node.fuzzy}:{},
            ...typeof node.value==='string'?{fixtureTerm:['change','key','acceptance','change key acceptance'].includes(node.value.toLowerCase())}:{},
            ...Buffer.isBuffer(node.value)&&(node.valueTag&0xffff)===251?{serverIdKind:node.value[0]}:{},
            ...node.children?{children:node.children.map(shape)}:{},...node.child?{child:shape(node.child)}:{}};
    };
    try{
        await rop(2,0,new Writer().u8(1).u64(fid(box,'mapi_root')).u8(0));await rop(4,1,new Writer().u8(2).u8(4));
        const folders=await rows(2,[0x67480014,0x3001001f,0x36010003,0x67490014,0x10f4000b]);
        const searches=[];
        for(const [id,name,type]of folders.filter(row=>row[2]===2)){
            await rop(2,0,new Writer().u8(3).u64(id).u8(0));
            const response=await rop(0x31,3,new Writer().u8(1).u8(1).u8(1),null);
            const result={folderIdSha256:hash(id),name,folderType:type,criteriaCode:response.code};
            if(response.code===0){
                const r=response.r,bytes=r.take(r.u16()),tree=restrictions.parse(bytes);assert.equal(r.u8(),0);const count=r.u16(),scopes=[];
                for(let i=0;i<count;i++)scopes.push(r.u64());result.searchFlags=r.u32();r.end();
                result.restriction=shape(tree);result.scope=scopes.map(scope=>{const target=folders.find(row=>row[0]===scope);return {folderIdSha256:hash(scope),name:target?.[1],search:target?.[2]===2};});
                const table=await rop(5,3,new Writer().u8(4).u8(0));result.rowCount=table.u32();table.end();
                result.items=(await rows(4,[0x67480014,0x674a0014,0x0037001f,0x0e05001f])).map(([folder,message,subject,parentDisplay])=>({
                    folderIdSha256:hash(folder),messageIdSha256:hash(message),fixtureSubject:subject==='CoreMX Outlook change key acceptance 20261116',
                    liveCountSubject:subject==='CoreMX Outlook live count acceptance 20261115',parentDisplay}));
                await rop(1,4);
            }
            searches.push(result);await rop(1,3);
        }
        const report={at:new Date().toISOString(),synthetic:true,folderCount:folders.length,searches};
        const name='outlook-search-audit-'+Date.now()+'.json';await fs.writeFile(path.join(root,name),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
        console.log(JSON.stringify({mapiSearchAudit:name,folderCount:folders.length,searchFolderCount:searches.length,configuredSearches:searches.filter(item=>!item.criteriaCode).length}));
    }finally{await client.close();}
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;});
