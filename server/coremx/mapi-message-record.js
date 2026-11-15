'use strict';
const collection=object=>object.softDeleted?'mapiDeletedMessages':'messages';
const get=(scope,object)=>scope.get(collection(object),object.id);
module.exports={collection,get};
