'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const rtf=require('../server/coremx/mapi-rtf');
const example=Buffer.from('2d0000002b0000004c5a4675f1c5c7a703000a007263706731323542320af32068656c090020627705b06c647d0a800fa0','hex');
function raw(text){const body=Buffer.from(text,'latin1'),header=Buffer.alloc(16);header.writeUInt32LE(body.length+12);header.writeUInt32LE(body.length,4);header.writeUInt32LE(0x414c454d,8);return Buffer.concat([header,body]);}
test('compressed RTF decodes the independent MS-OXRTFCP example and rejects damaged framing/checksums',()=>{
    assert.equal(rtf.decompress(example).toString(),'{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n');
    assert.equal(rtf.toText(example),'hello world');
    for(const offset of [0,4,8,12,25]){const bad=Buffer.from(example);bad[offset]^=1;assert.throws(()=>rtf.decompress(bad),{mapiCode:0x80070057});}
    assert.throws(()=>rtf.decompress(example.subarray(0,-1)),{mapiCode:0x80070057});
    const big=Buffer.from(example);big.writeUInt32LE(2*1024*1024,4);assert.throws(()=>rtf.decompress(big),{mapiCode:0x80070057});
});
test('contact RTF preserves Unicode, escaped syntax and line boundaries while excluding hidden destinations',()=>{
    const text='café — Zoë 🌍\nA\\B {C}\tD\r\nEnd';assert.equal(rtf.toText(rtf.fromText(text)),text.replace(/\r\n/g,'\n'));
    assert.equal(rtf.toText(raw("{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Hidden font;}}{\\*\\generator Hidden;}Visible \\'e9 \\uc1\\u235? \\u-10180?\\u-8435?\\par End}")), 'Visible é ë 🌍\nEnd');
    assert.equal(rtf.toText(raw('{\\rtf1 A{\\*\\objdata\\bin3 {}}}B}')),'AB');
    for(const text of ['{\\rtf1 missing','{\\rtf1 \\bin999 x}','{\\rtf1 \\uc999 x}','{\\rtf1 \\ansicpg932 x}','{\\rtf1 x}extra'])assert.throws(()=>rtf.toText(raw(text)),{mapiCode:0x80070057});
});
