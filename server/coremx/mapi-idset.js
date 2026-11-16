'use strict';
// MS-OXCFXICS 2.2.2.4 / 3.1.5.4. Counters are unsigned, six-byte,
// high-order-first values. Keep intervals; never expand a remote counter range.
// GUID keys are the exact 16 wire bytes (hex), not display-order UUID strings.
const MAX_COUNTER=0xffffffffffff,MAX_BYTES=1024*1024,MAX_RANGES=65536,MAX_REPLICAS=256;
const fail=(code=0x4b6)=>{throw Object.assign(new Error('Invalid MAPI synchronization identifier set'),{mapiCode:code});};
const limit=()=>fail(0x8007000e);
function key(replica,format) {
    if(format==='guid'&&typeof replica==='string'&&/^[0-9a-f]{32}$/.test(replica))return replica;
    if(format==='replid'&&Number.isInteger(replica)&&replica>0&&replica<=65535)return replica;
    fail();
}
function checkFormat(format){if(!['guid','replid'].includes(format))fail();}
const compare=(a,b)=>a<b?-1:a>b?1:0;
const counter=n=>Number.isSafeInteger(n)&&n>=0&&n<=MAX_COUNTER;
function normalize(entries,format='guid') {
    checkFormat(format);if(!Array.isArray(entries))fail();
    if(entries.length>MAX_REPLICAS)limit();
    const replicas=new Map();let count=0;
    for(const entry of entries) {
        const id=key(entry?.replica,format);if(!Array.isArray(entry.ranges))fail();
        if((count+=entry.ranges.length)>MAX_RANGES)limit();
        let ranges=replicas.get(id);if(!ranges)replicas.set(id,ranges=[]);
        for(const range of entry.ranges) {
            if(!Array.isArray(range)||range.length!==2||!counter(range[0])||!counter(range[1])||range[0]>range[1])fail();
            ranges.push(range.slice());
        }
    }
    const result=[];
    for(const [replica,ranges]of [...replicas].sort(([a],[b])=>compare(a,b))) {
        ranges.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);const merged=[];
        for(const range of ranges) {
            const last=merged.at(-1);
            if(last&&range[0]<=last[1]+1)last[1]=Math.max(last[1],range[1]);else merged.push(range);
        }
        if(merged.length)result.push({replica,ranges:merged});
    }
    return result;
}
function decode(bytes,format='guid') {
    checkFormat(format);if(!Buffer.isBuffer(bytes))fail();if(bytes.length>MAX_BYTES)limit();
    let offset=0,count=0;const entries=[];
    const take=n=>{if(n>bytes.length-offset)fail();const value=bytes.subarray(offset,offset+n);offset+=n;return value;};
    while(offset<bytes.length) {
        if(entries.length>=MAX_REPLICAS)limit();
        const replica=format==='guid'?take(16).toString('hex'):take(2).readUInt16LE();key(replica,format);
        if(entries.length&&compare(entries.at(-1).replica,replica)>=0)fail();
        const ranges=[],stack=[];let width=0,ended=false;
        const append=(low,high)=>{if(low>high||!counter(high))fail();if(++count>MAX_RANGES)limit();ranges.push([low,high]);};
        const value=suffix=>Buffer.concat([...stack,suffix]).readUIntBE(0,6);
        while(offset<bytes.length) {
            const command=take(1)[0];
            if(command===0){if(width)fail();ended=true;break;}
            if(command>=1&&command<=6) {
                if(width+command>6)fail();stack.push(take(command));width+=command;
                // A full counter is a singleton, and only the LAST push unwinds.
                if(width===6){const n=value(Buffer.alloc(0));append(n,n);width-=stack.pop().length;}
            } else if(command===0x50) {
                if(!stack.length)fail();width-=stack.pop().length;
            } else if(command===0x52) {
                const low=value(take(6-width)),high=value(take(6-width));append(low,high);
            } else if(command===0x42) {
                if(width!==5)fail();const start=take(1)[0],mask=take(1)[0],base=value(Buffer.from([start]));append(base,base);
                for(let bit=0;bit<8;bit++)if(mask&(1<<bit)){if(start+bit+1>255)fail();append(base+bit+1,base+bit+1);}
            } else fail();
        }
        if(!ended)fail();entries.push({replica,ranges});
    }
    return normalize(entries,format);
}
const bytes=n=>{const b=Buffer.alloc(6);b.writeUIntBE(n,0,6);return b;};
function encode(entries,format='guid') {
    const parts=[];let size=0;
    const add=b=>{if((size+=b.length)>MAX_BYTES)limit();parts.push(b);};
    for(const entry of normalize(entries,format)) {
        if(format==='guid')add(Buffer.from(entry.replica,'hex'));else{const b=Buffer.alloc(2);b.writeUInt16LE(entry.replica);add(b);}
        for(const [lo,hi]of entry.ranges) {
            const low=bytes(lo),high=bytes(hi);let common=0;while(common<6&&low[common]===high[common])common++;
            if(common)add(Buffer.concat([Buffer.from([common]),low.subarray(0,common)]));
            if(common<6) {
                add(Buffer.concat([Buffer.from([0x52]),low.subarray(common),high.subarray(common)]));
                if(common)add(Buffer.from([0x50]));
            }
        }
        add(Buffer.from([0]));
    }
    return Buffer.concat(parts,size);
}
// Inputs to these operations are normalized sets returned by this module.
function has(entries,replica,value) {
    if(!counter(value))return false;
    let lo=0,hi=entries.length-1;
    while(lo<=hi) {
        const mid=(lo+hi)>>>1,entry=entries[mid],order=compare(entry.replica,replica);
        if(order<0)lo=mid+1;else if(order>0)hi=mid-1;
        else {
            let left=0,right=entry.ranges.length-1;
            while(left<=right){const i=(left+right)>>>1,[a,b]=entry.ranges[i];if(value<a)right=i-1;else if(value>b)left=i+1;else return true;}
            return false;
        }
    }
    return false;
}
function union(a,b,format='guid') {
    // Merge same-namespace entries before applying the namespace bound.
    const map=new Map();for(const entry of [...a,...b]){const id=key(entry.replica,format);map.set(id,[...(map.get(id)||[]),...entry.ranges]);}
    return normalize([...map].map(([replica,ranges])=>({replica,ranges})),format);
}
function difference(a,b,format='guid') {
    a=normalize(a,format);b=normalize(b,format);const exclusions=new Map(b.map(e=>[e.replica,e.ranges])),result=[];let count=0;
    for(const entry of a) {
        const other=exclusions.get(entry.replica)||[],ranges=[];let j=0;
        const add=(lo,hi)=>{if(++count>MAX_RANGES)limit();ranges.push([lo,hi]);};
        for(const [lo,hi]of entry.ranges) {
            let first=lo;while(j<other.length&&other[j][1]<first)j++;
            let k=j;
            while(k<other.length&&other[k][0]<=hi) {
                const [left,right]=other[k];if(left>first)add(first,left-1);
                first=Math.max(first,right+1);if(first>hi)break;k++;
            }
            if(first<=hi)add(first,hi);
            j=k;
        }
        if(ranges.length)result.push({replica:entry.replica,ranges});
    }
    return result;
}
module.exports={decode,encode,normalize,has,union,difference,MAX_COUNTER,MAX_BYTES,MAX_RANGES,MAX_REPLICAS};
