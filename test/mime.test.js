'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {compose}=require('../server/coremx/mime'),fixture=require('./helpers/mail');
test('Composed HTML and attachments always use SMTP CRLF framing without changing decoded content',async t=>{
    const f=await fixture(t),content=Buffer.from(Array.from({length:65536},(_,i)=>i%256));
    const html='<html>\n<body>\n<p><b>café — Zoë 🌍</b></p>\n</body>\n</html>';
    const bytes=await compose({from:f.box.email,to:f.box.email,subject:'CRLF HTML proof',text:'Plain line one\nPlain line two',html,
        newline:'unix',attachments:[{filename:'proof — café.bin',content}]});
    for(let i=0;i<bytes.length;i++){if(bytes[i]===10)assert.equal(bytes[i-1],13,'Bare LF would be rejected by native SMTP');if(bytes[i]===13)assert.equal(bytes[i+1],10,'Bare CR would be rejected by native SMTP');}
    assert.ok(bytes.subarray(-2).equals(Buffer.from('\r\n')));assert.ok(bytes.toString('latin1').split('\r\n').every(line=>Buffer.byteLength(line,'latin1')<=998));
    const parsed=await f.mail.parse(bytes);assert.equal(parsed.html.replace(/\r\n/g,'\n').trimEnd(),html);assert.equal(parsed.text.trim(),'Plain line one\nPlain line two');assert.deepEqual(parsed.attachments[0].content,content);assert.equal(parsed.attachments[0].filename,'proof — café.bin');
});
