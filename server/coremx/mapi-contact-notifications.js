'use strict';
const crypto=require('node:crypto'),{serialize}=require('node:v8');
const notifications=require('./mapi-notifications'),contacts=require('./mapi-contacts');
const signature=table=>crypto.createHash('sha256').update(serialize({folder:table.folder,logon:table.logon,
    columns:table.columns,orders:table.orders,restriction:table.restriction,categories:table.categories,
    associated:table.associated,hierarchy:table.hierarchy,noNotifications:table.noNotifications})).digest('hex');
function restrictionTags(node,result=new Set()) {
    if(!node)return result;if(node.tag)result.add(node.tag>>>16);if(node.otherTag)result.add(node.otherTag>>>16);
    for(const child of node.children||[])restrictionTags(child,result);if(node.child)restrictionTags(node.child,result);return result;
}
// Render committed contact rows outside the transaction callback. A descriptor
// replaces an older update for that table; mixed updates use TableChanged.
class ContactNotifications {
    constructor(mail,sessions,diagnostic){
        this.mail=mail;this.sessions=sessions;this.diagnostic=diagnostic;this.jobs=new Map();this.running=false;
        for(const event of ['closing','unavailable'])mail.store.on(event,()=>{this.stopped=true;this.jobs.clear();});
    }
    schedule(session,handle,table,before,after,tags){
        if(this.stopped||session.invalid||!before||!after||before.folder!==after.folder||table.categories||
            table.hierarchy||table.associated||table.softDeletes||table.attachmentTable||table.permissions||table.rules||table.noNotifications||
            !table.columns?.length||require('./mapi-table').instanceTag(table.columns,table.orders)!==undefined)return false;
        const scope=this.mail.store.forMailbox(session.mailbox);
        if(!contacts.record(scope,before)||!contacts.record(scope,after)||
            JSON.stringify(before.mapiProperties)!==JSON.stringify(after.mapiProperties)||
            [...restrictionTags(table.restriction)].some(id=>tags.some(tag=>tag>>>16===id))||
            scope.list('messages',item=>item.folder===table.folder).length>500)return false;
        const key=session.id+':'+handle,prior=this.jobs.get(key);
        if(!prior&&this.jobs.size>=256)return false;
        this.jobs.set(key,{session,handle,table:{...table},signature:signature(table),id:after.recordId||after.id,
            generic:!!prior&&(prior.id!==(after.recordId||after.id)||prior.generic)});
        if(!this.running){this.running=true;setImmediate(()=>this.run());}return true;
    }
    valid(job){
        const table=job.session.objects.get(job.handle);
        return !this.stopped&&!this.mail.stopping&&!this.mail.store.failed&&!job.session.invalid&&
            this.sessions.get(job.session.id)===job.session&&table?.type==='table'&&table.logon===job.table.logon;
    }
    cancel(session){for(const [key,job]of this.jobs)if(job.session===session)this.jobs.delete(key);}
    async run(){
        try{
            while(this.jobs.size&&!this.stopped){
                const [key,job]=this.jobs.entries().next().value;
                if(!this.valid(job)){this.jobs.delete(key);continue;}
                const table=job.session.objects.get(job.handle),box=this.mail.store.get('mailboxes',job.session.mailbox);
                if(!box?.enabled||box.owner!==job.session.owner){this.jobs.delete(key);continue;}
                try{
                    const generic=job.generic||signature(table)!==job.signature;
                    const data=generic?null:await this.mail.store.withContext({auth:{mailbox:box}},()=>require('./mapi-rops').contactNotification(this.mail,box,job.table,job.id));
                    if(this.jobs.get(key)!==job)continue;
                    this.jobs.delete(key);if(!this.valid(job))continue;
                    if(signature(job.session.objects.get(job.handle))!==job.signature||generic)
                        notifications.tableChanged(job.session,job.handle,job.session.objects.get(job.handle));
                    else if(data)notifications.tableRow(job.session,job.handle,job.session.objects.get(job.handle),job.id,data);
                    this.diagnostic('contact-table-notification',{row:!!data,generic,context:crypto.createHash('sha256').update(job.session.id).digest('hex').slice(0,12)});
                }catch{
                    if(this.jobs.get(key)===job){this.jobs.delete(key);if(this.valid(job))notifications.tableChanged(job.session,job.handle,job.session.objects.get(job.handle));}
                }
            }
        }finally{this.running=false;}
    }
}
module.exports=ContactNotifications;
