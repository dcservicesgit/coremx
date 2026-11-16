'use strict';
const collection=object=>object.softDeleted?'mapiDeletedMessages':'messages';
// Each OpenMessage handle is an independent transaction. Committed values,
// MIME references and versions must describe the same opened instance.
const get=(scope,object)=>object.recordSnapshot
    ?object.recordSnapshot.id===object.id&&object.recordSnapshot.mailbox===scope.mailbox?object.recordSnapshot:null
    :scope.get(collection(object),object.id);
module.exports={collection,get};
