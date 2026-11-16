'use strict';
const contacts=require('./mapi-contacts'),calendar=require('./mapi-calendar');
const modules=[contacts,calendar];
const handler=(scope,object)=>modules.find(module=>module.active(scope,object));
module.exports={
 record:(scope,item)=>modules.some(module=>module.record(scope,item)),
 classOf:(scope,item)=>calendar.record(scope,item)?'IPM.Appointment':contacts.record(scope,item)?'IPM.Contact':undefined,
 active:(scope,object)=>!!handler(scope,object),
 prepare:(scope,object,item)=>modules.some(module=>module.prepare(scope,object,item)),
 read:(scope,object,tag)=>handler(scope,object)?.read(scope,object,tag),
 set:(scope,object,p)=>{
  const current=handler(scope,object);if(current)return current.set(scope,object,p);
  for(const module of modules){const result=module.set(scope,object,p);if(result!==undefined)return result;}
 },
 remove:(scope,object,tag)=>handler(scope,object)?.remove(scope,object,tag),
 save:(scope,object,force)=>handler(scope,object).save(scope,object,force),
 tags:(scope,object)=>handler(scope,object)?.tags(scope,object)||[],
 changedTags:(scope,before,after)=>contacts.changedTags(scope,before,after)
};
