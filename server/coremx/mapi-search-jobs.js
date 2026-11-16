'use strict';
const search=require('./mapi-search-folders');
// Coalesce per-folder generations. One evaluator runs at a time; descriptors
// are bounded by the existing context and mailbox folder limits. No timers or
// client reads determine completion: the complete predicate evaluation does.
class SearchJobs {
    constructor(mail,sessions,diagnostic){
        this.mail=mail;this.sessions=sessions;this.diagnostic=diagnostic;this.jobs=new Map();this.running=false;
        for(const event of ['closing','unavailable'])mail.store.on(event,()=>{this.stopped=true;this.jobs.clear();if(this.active)this.active.cancelled=true;});
    }
    schedule(auth,session){
        if(this.stopped)return;
        const owners=new Set([...this.sessions.values()].filter(item=>!item.invalid).map(item=>item.mailbox));
        for(const [key,job]of this.jobs)if(!owners.has(job.auth.mailbox.id))this.jobs.delete(key);
        for(const folder of session.cancelSearches||[]) {
            const key=auth.mailbox.id+':'+folder;this.jobs.delete(key);
            if(this.active?.key===key)this.active.cancelled=true;
        }
        session.cancelSearches=new Set();
        for(const [folder,generation]of session.searchRequests||[]){
            const key=auth.mailbox.id+':'+folder;this.jobs.set(key,{key,auth,folder,generation});
        }
        session.searchRequests=new Map();
        if(!this.running&&this.jobs.size){this.running=true;setImmediate(()=>this.run());}
    }
    async run(){
        try{
            while(this.jobs.size&&!this.stopped&&!this.mail.stopping&&!this.mail.store.failed){
                const [key,job]=this.jobs.entries().next().value;this.jobs.delete(key);this.active=job;
                const scope=this.mail.store.forMailbox(job.auth.mailbox.id),folder=scope.get('folders',job.folder);
                if(folder?.searchCriteria?.generation!==job.generation)continue;
                try{
                    const all=[{id:'mapi_ipm',parent:'mapi_root'},...scope.list('folders').map(item=>({...item,parent:item.parent==='0'?'mapi_ipm':item.parent}))];
                    const items=await this.mail.store.withContext({auth:job.auth},()=>search.select(scope,folder,all,
                        (item,tag,cache)=>require('./mapi-rops').property(this.mail,job.auth.mailbox,{type:'message',id:item.id},tag,cache)));
                    const box=this.mail.store.get('mailboxes',job.auth.mailbox.id);
                    if(job.cancelled||this.stopped||this.mail.stopping||this.mail.store.failed||!box?.enabled||box.owner!==job.auth.mailbox.owner||
                        scope.get('folders',job.folder)?.searchCriteria?.generation!==job.generation){
                        this.diagnostic('search-evaluation',{code:0,cancelled:true});continue;
                    }
                    this.mail.store.emit('mapi-search-complete',{mailbox:box.id,folder:job.folder,generation:job.generation,items});
                    this.diagnostic('search-evaluation',{code:0,resultRowCount:items.length});
                }catch(error){this.diagnostic('search-evaluation',{code:error.mapiCode||0x80004005});}
            }
        }finally{this.active=null;this.running=false;if(this.mail.stopping||this.mail.store.failed)this.jobs.clear();}
    }
}
module.exports=SearchJobs;
