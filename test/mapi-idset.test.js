'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const ids=require('../server/coremx/mapi-idset');
const A='00112233445566778899aabbccddeeff',B='10112233445566778899aabbccddeeff';
const wire=hex=>Buffer.from(A+hex,'hex'),set=ranges=>[{replica:A,ranges}];
test('ICS IDSET decodes the independent MS-OXCFXICS bitmask example and nested singleton auto-pop',()=>{
    // 3.1.5.4.3.1.3: start 01 / mask EB means {1..3,5,7..9}.
    assert.deepEqual(ids.decode(wire('0500000000004201eb5000')),set([[1,3],[5,5],[7,9]]));
    // Two pushed segments remain after each full six-byte singleton.
    assert.deepEqual(ids.decode(wire('020102020304020506020708505000')),set([[0x010203040506,0x010203040506],[0x010203040708,0x010203040708]]));
    assert.deepEqual(ids.decode(wire('060000000001000600000000020000')),set([[256,256],[512,512]]));
});
test('ICS counters retain all 48 bits, huge ranges remain intervals and transient REPLIDs use little-endian order',()=>{
    // Independent complete serialized state from MS-OXCFXICS 4.3 stream example.
    const published=Buffer.from('19d7fb0f0616a141bff691c763daa8660300000052000001784d1d5000','hex');
    assert.deepEqual(ids.decode(published),[{replica:'19d7fb0f0616a141bff691c763daa866',ranges:[[1,0x784d1d]]}]);
    assert.deepEqual(ids.decode(Buffer.from('010006000000782e1f00','hex'),'replid'),[{replica:1,ranges:[[0x782e1f,0x782e1f]]}]);
    const full=set([[0,ids.MAX_COUNTER]]),encoded=ids.encode(full);assert.deepEqual(ids.decode(encoded),full);assert.equal(encoded.length,30);
    assert.equal(ids.has(full,A,ids.MAX_COUNTER),true);assert.equal(ids.has(full,B,1),false);assert.equal(ids.has(full,A,ids.MAX_COUNTER+1),false);
    const replica=[{replica:0x1234,ranges:[[0x010203040506,0x010203040509]]}];
    const bytes=ids.encode(replica,'replid');assert.equal(bytes.subarray(0,2).toString('hex'),'3412');assert.deepEqual(ids.decode(bytes,'replid'),replica);
    assert.deepEqual(ids.decode(Buffer.alloc(0)),[]);assert.deepEqual(ids.encode([]),Buffer.alloc(0));
});
test('ICS sets preserve replica isolation and subtract complete, overlapping, boundary and split ranges without mutating input',()=>{
    const a=[...set([[0,10],[20,30],[ids.MAX_COUNTER,ids.MAX_COUNTER]]),{replica:B,ranges:[[1,2]]}],before=structuredClone(a);
    const b=set([[0,0],[3,5],[8,22],[ids.MAX_COUNTER,ids.MAX_COUNTER]]);
    assert.deepEqual(ids.difference(a,b),[...set([[1,2],[6,7],[23,30]]),{replica:B,ranges:[[1,2]]}]);
    assert.deepEqual(ids.difference(b,a),set([[11,19]]));assert.deepEqual(ids.difference(a,a),[]);assert.deepEqual(a,before);
    assert.deepEqual(ids.union(set([[7,9],[1,3]]),set([[4,6]])),set([[1,9]]));
    assert.deepEqual(ids.encode([{replica:B,ranges:[[1,1]]},...set([[3,3],[1,2]])]),ids.encode([...set([[1,3]]),{replica:B,ranges:[[1,1]]}]));
});
test('ICS range algebra and codec agree with independently enumerated sets across deterministic randomized cases',()=>{
    let seed=0x51c5;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
    for(let campaign=0;campaign<100;campaign++) {
        const make=()=>{const ranges=[];for(let i=0;i<30;i++){const n=next()%128;ranges.push([n,n+next()%10]);}return set(ranges);};
        const a=make(),b=make(),plain=e=>new Set(e.flatMap(x=>x.ranges.flatMap(([lo,hi])=>Array.from({length:hi-lo+1},(_,i)=>lo+i))));
        const left=plain(a),right=plain(b),decoded=ids.decode(ids.encode(a)),minus=ids.difference(a,b),both=ids.union(a,b);
        for(let n=0;n<140;n++){assert.equal(ids.has(decoded,A,n),left.has(n));assert.equal(ids.has(minus,A,n),left.has(n)&&!right.has(n));assert.equal(ids.has(both,A,n),left.has(n)||right.has(n));}
    }
});
test('ICS malformed command streams cannot silently advance synchronization state',()=>{
    const bad=['','50','0700','05000000000000','0600000000000000ff','05000000000042ff015000','42010000','5200000000000200000000000100','05000000000002000100'];
    for(const hex of bad)assert.throws(()=>ids.decode(wire(hex)),{mapiCode:0x4b6},hex);
    const valid=wire('0501020304055201095000');
    for(let end=1;end<valid.length;end++)assert.throws(()=>ids.decode(valid.subarray(0,end)),{mapiCode:0x4b6});
    assert.throws(()=>ids.decode(Buffer.concat([valid,valid])),{mapiCode:0x4b6});
    assert.throws(()=>ids.decode(Buffer.from('000000','hex'),'replid'),{mapiCode:0x4b6});
    for(const range of [[2,1],[-1,2],[0,ids.MAX_COUNTER+1],[0.5,1],[NaN,2]])assert.throws(()=>ids.encode(set([range])),{mapiCode:0x4b6});
});
test('ICS input bytes, range work and replica counts are bounded independently of counter span',()=>{
    assert.throws(()=>ids.decode(Buffer.alloc(ids.MAX_BYTES+1)),{mapiCode:0x8007000e});
    assert.throws(()=>ids.normalize(set(Array.from({length:ids.MAX_RANGES+1},()=>[1,1]))),{mapiCode:0x8007000e});
    const repeated=Buffer.concat([Buffer.from(A,'hex'),Buffer.from('06000000000001'.repeat(ids.MAX_RANGES+1)+'00','hex')]);
    assert.throws(()=>ids.decode(repeated),{mapiCode:0x8007000e});
    const many=Array.from({length:ids.MAX_REPLICAS+1},(_,i)=>({replica:i+1,ranges:[[1,1]]}));
    assert.throws(()=>ids.encode(many,'replid'),{mapiCode:0x8007000e});
    const all=ids.decode(wire('52000000000000ffffffffffff00'));assert.equal(all[0].ranges.length,1);
});
