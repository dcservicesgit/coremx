'use strict';
// Contacts use the same validated ApplicationData as ActiveSync. They never
// acquire a transport MIME blob merely because Outlook saved them.
const crypto=require('node:crypto');
const {node:n,value,child}=require('./wbxml');
const metadata=require('./mapi-message-properties');
const rtf=require('./mapi-rtf'),codec=require('./mapi-object-properties');
const bodyHash=data=>crypto.createHash('sha256').update(JSON.stringify(data||null)).digest('hex');
const ADDRESS='0420060000000000c000000000000046';
const fields=new Map([
    [0x3a06,'FirstName'],[0x3a11,'LastName'],[0x3a44,'MiddleName'],[0x3a05,'Suffix'],[0x3a45,'Title'],
    [0x3a16,'CompanyName'],[0x3a17,'JobTitle'],[0x3a18,'Department'],[0x3a19,'OfficeLocation'],
    [0x3a08,'BusinessPhoneNumber'],[0x3a09,'HomePhoneNumber'],[0x3a1c,'MobilePhoneNumber'],
    [0x3a24,'BusinessFaxNumber'],[0x3a25,'HomeFaxNumber'],[0x3a21,'PagerNumber'],
    [0x3a30,'AssistantName'],[0x3a2e,'AssistantPhoneNumber'],[0x3a48,'Spouse'],[0x3a51,'WebPage'],
    [0x3a59,'HomeAddressCity'],[0x3a5a,'HomeAddressCountry'],[0x3a5b,'HomeAddressPostalCode'],
    [0x3a5c,'HomeAddressState'],[0x3a5d,'HomeAddressStreet'],[0x3a5f,'OtherAddressCity'],
    [0x3a60,'OtherAddressCountry'],[0x3a61,'OtherAddressPostalCode'],[0x3a62,'OtherAddressState'],[0x3a63,'OtherAddressStreet']
].map(([id,name])=>[id,'Contacts:'+name]));
const namedFields=new Map([[0x8005,'FileAs'],[0x8083,'Email1Address'],[0x8093,'Email2Address'],[0x80a3,'Email3Address']]
    .map(([id,name])=>[id,'Contacts:'+name]));
const fail=(code=0x80040102)=>{throw Object.assign(new Error('MAPI contact unavailable'),{mapiCode:code});};
function contactFolder(scope,id) {
    const folder=scope.get('folders',id);
    return !!folder&&(folder.containerClass?folder.containerClass==='IPF.Contact':[9,14].includes(folder.type));
}
function record(scope,item) {
    return !!item&&!item.blob&&(item.mapiClass==='IPM.Contact'||(!item.mapiClass&&
        (contactFolder(scope,item.folder)||item.applicationData?.some(c=>/^(Contacts|Contacts2):/.test(c.name)))));
}
function active(scope,object) {
    return object.type==='message'&&!object.associated&&
        (object.values?.get(0x001a)==='IPM.Contact'||record(scope,require('./mapi-message-record').get(scope,object)));
}
function description(scope,id) {
    if(fields.has(id))return {field:fields.get(id)};
    if(id===require('./mapi-message-labels').categoryId(scope))return {categories:true};
    if(id>=0x8000) {
        const name=require('./mapi-names').names(scope,[id])[0];
        if(name?.nameKind===0&&name.guid===ADDRESS&&namedFields.has(name.lid))return {field:namedFields.get(name.lid)};
    }
    if([0x0017,0x0036,0x001a,0x0037,0x0e1d,0x003d,0x3001,0x1000,0x1009,0x1013,0x1016,0x0e1f,0x0c1f,0x3fde].includes(id))return {};
}
function root(item) {return n('AirSync:ApplicationData',item?.applicationData||[]);}
function display(data) {
    return ['Title','FirstName','MiddleName','LastName','Suffix'].map(key=>value(data,'Contacts:'+key)).filter(Boolean).join(' ')
        ||value(data,'Contacts:FileAs')||value(data,'Contacts:CompanyName')||value(data,'Contacts:Email1Address')||'';
}
function read(scope,object,tag) {
    if(!active(scope,object))return;
    const id=tag>>>16,type=tag&0xffff,desc=description(scope,id);
    if(!desc)return;
    const text=[30,31].includes(type);
    if(desc.categories)return {value:[0x101e,0x101f].includes(type)?object.contactChanged?.has(id)?object.values.get(id)||[]:
        require('./wbxml').children(child(root(require('./mapi-message-record').get(scope,object)),'Contacts:Categories'),'Contacts:Category').map(item=>value(item)):undefined};
    if(desc.field) {
        if(!text)return {value:undefined};
        return {value:object.contactChanged?.has(id)?object.values.get(id):value(root(require('./mapi-message-record').get(scope,object)),desc.field)||undefined};
    }
    const data=root(require('./mapi-message-record').get(scope,object)),body=child(data,'AirSyncBase:Body');
    const bodyType=value(body,'AirSyncBase:Type'),bodyData=value(body,'AirSyncBase:Data');
    if(id===0x001a)return {value:text?'IPM.Contact':undefined};
    if([0x0037,0x0e1d,0x3001].includes(id))return {value:text?(object.contactChanged?.has(id)?object.values.get(id):display(data)):undefined};
    if(id===0x003d)return {value:text?'':undefined};
    if(id===0x0c1f)return {value:undefined}; // A contact has no transport sender.
    if(id===0x3fde) {
        const item=require('./mapi-message-record').get(scope,object);
        return {value:type===3?(object.contactChanged?.has(id)?object.values.get(id):item?.mapiProperties?.[id]?.value??65001):undefined};
    }
    if([0x0017,0x0036].includes(id))return {value:type===3?(object.contactChanged?.has(id)?object.values.get(id):
        require('./mapi-message-record').get(scope,object)?.[id===0x0036?'contactSensitivity':'contactImportance']??(id===0x0036?0:1)):undefined};
    if(id===0x1009) {
        if(type!==258)return {value:undefined};
        if(object.contactChanged?.has(id))return {value:object.values.get(id)};
        const item=require('./mapi-message-record').get(scope,object),stored=item?.mapiProperties?.[id];
        return {value:stored?.type===258&&item.contactRtfBodySha256===bodyHash(body)?codec.decode(stored):
            bodyType==='1'?rtf.fromText(bodyData):undefined};
    }
    const pendingBody=[0x1000,0x1009,0x1013].some(id=>object.contactChanged?.has(id))||
        [...object.streamValues?.keys()||[]].some(tag=>[0x1000,0x1009,0x1013].includes(tag>>>16));
    if(id===0x0e1f)return {value:type===11?bodyType==='1'&&!pendingBody:undefined};
    if(id===0x1016) {
        const item=require('./mapi-message-record').get(scope,object),nativeRtf=item?.mapiProperties?.[0x1009]?.type===258&&item.contactRtfBodySha256===bodyHash(body);
        return {value:type===3?(bodyType==='2'?3:nativeRtf?2:1):undefined};
    }
    if(id===0x1000&&!text||id===0x1013&&type!==258)return {value:undefined};
    const streamed=require('./mapi-streams').value(object,tag);
    if(streamed!==undefined)return {value:streamed};
    if(object.contactChanged?.has(id))return {value:object.values.get(id)};
    return {value:id===0x1000&&text?(bodyType==='1'?bodyData:''):
        id===0x1013&&type===258&&bodyType==='2'?Buffer.from(bodyData):undefined};
}
function prepare(scope,object,item) {
    if(!record(scope,item))return false;
    if(object.revision!==undefined&&object.revision!==item.revision)fail(0x80040109);
    object.revision=item.revision;object.folder=item.folder;object.values=new Map([[0x001a,'IPM.Contact']]);
    metadata.prepare(object,item);object.recipients=new Map();object.receivedOnly=false;return true;
}
function set(scope,object,p) {
    const id=p.tag>>>16,type=p.tag&0xffff;
    if(id===0x001a&&[30,31].includes(type)) {
        if(p.value!=='IPM.Contact')return active(scope,object)?false:undefined;
        if(!active(scope,object)&&(!contactFolder(scope,object.folder)||scope.get('messages',object.id)))return false;
    } else if(!active(scope,object))return;
    const desc=description(scope,id);if(!desc)return;
    if(desc.categories) {
        if(![0x101e,0x101f].includes(type)||!require('./mapi-message-labels').valid(scope,p.tag,p.value))return false;
        object.values.set(id,p.value);object.propertyTypes?.delete(id);
        object.contactChanged=new Set(object.contactChanged);object.contactChanged.add(id);object.dirty=true;return true;
    }
    if(id===0x3fde) {
        // RTF carries its own charset and Unicode escapes. Persist this scalar
        // without promising that an arbitrary HTML encoding can be converted.
        if(type!==3||!Number.isInteger(p.value)||p.value<0||p.value>0xffffffff)return false;
        object.propertyTypes ||= new Map();object.propertyTypes.set(id,type);
        object.values.set(id,p.value);object.contactChanged=new Set(object.contactChanged);object.contactChanged.add(id);object.dirty=true;return true;
    }
    if([0x0017,0x0036].includes(id)) {
        if(type!==3||!Number.isInteger(p.value)||p.value<0||p.value>(id===0x0036?3:2))return false;
        object.values.set(id,p.value);object.contactChanged=new Set(object.contactChanged);object.contactChanged.add(id);object.dirty=true;return true;
    }
    if(([0x1013,0x1009].includes(id)?type!==258:![30,31].includes(type))||[0x1016,0x0e1f].includes(id))return false;
    if(typeof p.value==='string'&&(p.value.includes('\0')||p.value.length>256*1024))return false;
    if(id===0x1009) {
        // Reject corrupt/unsupported RTF at the write, before any success is returned.
        rtf.toText(p.value);metadata.checkObject({...metadata.serialize(object),[id]:codec.encode(p)});
        object.propertyTypes ||= new Map();object.propertyTypes.set(id,type);
    }
    object.values.set(id,p.value);object.contactChanged=new Set(object.contactChanged);object.contactChanged.add(id);
    for(const tag of object.streamValues?.keys()||[])if(tag>>>16===id)object.streamValues.delete(tag);
    object.dirty=true;return true;
}
function remove(scope,object,tag) {
    if(!active(scope,object)||!description(scope,tag>>>16))return;
    const id=tag>>>16;if([0x001a,0x1016,0x0e1f].includes(id))return false;
    object.values.delete(id);object.contactChanged=new Set(object.contactChanged);object.contactChanged.add(id);
    if(id===0x1009||description(scope,id)?.categories)object.propertyTypes?.delete(id);
    for(const key of object.streamValues?.keys()||[])if(key>>>16===id)object.streamValues.delete(key);
    object.dirty=true;return true;
}
async function save(scope,object,force) {
    if(object.attachments?.size)fail(); // Photos and contact attachments need their own shared mapping.
    const previous=scope.get('messages',object.id);
    if(previous&&!record(scope,previous))fail();
    if(!previous&&!contactFolder(scope,object.folder))fail();
    const data=new Map((previous?.applicationData||[]).map(c=>[c.name,c]));
    const changed=new Set([...object.contactChanged||[],...[...object.streamValues?.keys()||[]].map(tag=>tag>>>16)]);
    for(const id of changed) {
        if(description(scope,id)?.categories) {
            const categories=object.values.get(id)||[];
            if(categories.length)data.set('Contacts:Categories',n('Contacts:Categories',categories.map(text=>n('Contacts:Category',[text]))));
            else data.delete('Contacts:Categories');
            continue;
        }
        const field=description(scope,id)?.field;if(!field)continue;
        const text=object.values.get(id);if(text)data.set(field,n(field,[text]));else data.delete(field);
    }
    if(changed.has(0x1009)||changed.has(0x1000)||changed.has(0x1013)) {
        const html=require('./mapi-streams').value(object,0x10130102)??object.values.get(0x1013);
        const text=require('./mapi-streams').value(object,0x1000001f)??object.values.get(0x1000);
        const compressed=changed.has(0x1009)?require('./mapi-streams').value(object,0x10090102)??object.values.get(0x1009):undefined;
        if(compressed){object.values.set(0x1009,compressed);object.propertyTypes ||= new Map();object.propertyTypes.set(0x1009,258);}
        let htmlText;
        if(!compressed&&html?.length) {
            const codepage=object.values.get(0x3fde)??previous?.mapiProperties?.[0x3fde]?.value??65001;
            const encoding={1252:'windows-1252',1200:'utf-16le',65001:'utf-8',20127:'utf-8'}[codepage];
            if(!encoding)fail(0x8004011e);
            if(codepage===20127&&html.some(byte=>byte>127))fail(0x80070057);
            try{htmlText=new TextDecoder(encoding,{fatal:true,ignoreBOM:true}).decode(html);}catch{fail(0x80070057);}
        }
        const body=compressed?rtf.toText(compressed):htmlText??text;
        if(!compressed){object.propertyTypes?.delete(0x1009);object.values.delete(0x1009);}
        if(body)data.set('AirSyncBase:Body',n('AirSyncBase:Body',[
            n('AirSyncBase:Type',[!compressed&&html?.length?'2':'1']),n('AirSyncBase:Data',[body]),
            n('AirSyncBase:EstimatedDataSize',[String(Buffer.byteLength(body))]),n('AirSyncBase:Truncated',['0'])]));
        else data.delete('AirSyncBase:Body');
    }
    const applicationData=[...data.values()];
    try {require('./classes').validate('Contacts',applicationData);}catch {fail(0x80070057);}
    if(value(data.get('AirSyncBase:Body'),'AirSyncBase:Type')==='2') {
        object.values.set(0x3fde,65001);object.propertyTypes ||= new Map();object.propertyTypes.set(0x3fde,3);
    }
    await scope.transaction('mapi-contact:'+crypto.randomUUID(),current=>{
        const item=current.get('messages',object.id);
        if((item&&!record(current,item))||(!item&&previous)||(!force&&item?.revision!==object.revision))fail(0x80040109);
        if(!item&&!contactFolder(current,object.folder))fail();
        metadata.retainSearchKey(scope,object);
        const properties=metadata.serialize(object);metadata.check(current,object.id,properties);
        return [{collection:'messages',id:object.id,value:{...item,mailbox:scope.mailbox,folder:item?.folder||object.folder,
            mapiClass:'IPM.Contact',mapiCreatedAt:require('./mapi-change-tracking').createdAt(item)||object.createdAt,
            applicationData,mapiProperties:properties,subject:display(root({applicationData})),
            contactSensitivity:changed.has(0x0036)?object.values.get(0x0036):item?.contactSensitivity,
            contactImportance:changed.has(0x0017)?object.values.get(0x0017):item?.contactImportance,
            contactRtfBodySha256:changed.has(0x1009)?bodyHash(data.get('AirSyncBase:Body')):item?.contactRtfBodySha256,
            read:true,size:0,date:item?.date||new Date().toISOString()}}];
    });
    object.revision=scope.get('messages',object.id).revision;object.contactChanged=new Set();object.changedMetadata=new Set();
    object.streamValues?.clear();object.dirty=false;
}
function tags(scope,object) {
    if(!active(scope,object))return [];
    const ids=scope.list('mapiNamedProperties').filter(name=>name.guid===ADDRESS&&name.nameKind===0&&namedFields.has(name.lid)).map(name=>name.propertyId);
    const category=require('./mapi-message-labels').categoryId(scope);
    return [...fields.keys(),...ids,0x3001].map(id=>id*65536+31).concat(0x10090102,category?[category*65536+0x101f]:[]);
}
function changedTags(scope,before,after) {
    if(!before||!after||!record(scope,after))return [];
    const old=root(before),next=root(after),result=[];
    for(const [id,field]of fields)if(value(old,field)!==value(next,field))result.push(id*65536+31);
    for(const entry of scope.list('mapiNamedProperties',name=>name.nameKind===0&&name.guid===ADDRESS&&namedFields.has(name.lid))) {
        const field=namedFields.get(entry.lid);if(value(old,field)!==value(next,field))result.push(entry.propertyId*65536+31);
    }
    if(display(old)!==display(next))result.push(0x3001001f,0x0037001f,0x0e1d001f);
    if(bodyHash(child(old,'AirSyncBase:Body'))!==bodyHash(child(next,'AirSyncBase:Body')))
        result.push(0x1000001f,0x10090102,0x10130102,0x0e1f000b,0x10160003);
    for(const [id,key]of [[0x0036,'contactSensitivity'],[0x0017,'contactImportance']])
        if(before[key]!==after[key])result.push(id*65536+3);
    const category=require('./mapi-message-labels').categoryId(scope);
    if(category&&bodyHash(child(old,'Contacts:Categories'))!==bodyHash(child(next,'Contacts:Categories')))result.push(category*65536+0x101f);
    return [...new Set(result)];
}
module.exports={record,active,prepare,read,set,remove,save,tags,changedTags,ADDRESS};
