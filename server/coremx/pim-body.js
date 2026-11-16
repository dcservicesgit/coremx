'use strict';
// Use the same HTML conversion dependency as the installed mail parser, including
// when npm nests dependencies rather than hoisting them into CoreMX's root.
const {htmlToText}=require('node:module').createRequire(require.resolve('mailparser'))('html-to-text');
const crypto=require('node:crypto');
const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
function plain(event,text) {
 return {...event,body:text,bodyHtml:undefined,bodyHtmlTextSha256:undefined};
}
function html(event,source) {
 if(typeof source!=='string'||source.length>256*1024||source.includes('\0'))throw new Error('Invalid PIM HTML body');
 const text=htmlToText(source);return {...event,body:text,bodyHtml:source,bodyHtmlTextSha256:hash(text)};
}
function content(event) {
 return event.bodyHtml!==undefined&&event.bodyHtmlTextSha256===hash(event.body||'')
  ?{type:'2',data:event.bodyHtml}:{type:'1',data:event.body||''};
}
module.exports={plain,html,content};
