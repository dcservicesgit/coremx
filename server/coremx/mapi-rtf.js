'use strict';
// MS-OXRTFCP 2.1/2.2: bounded LZFu reader and uncompressed MELA writer.
const SEED=Buffer.from('{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx','ascii');
const MAX=1024*1024;
const fail=()=>{throw Object.assign(new Error('Invalid or unsupported contact RTF'),{mapiCode:0x80070057});};
const destinations=new Set('fonttbl colortbl stylesheet info pict object objdata fldinst header footer headerl headerr footerl footerr listtable listoverridetable generator xmlnstbl datastore themedata colorschememapping latentstyles rsidtbl'.split(' '));
const codepages=new Map();
function character(codepage,code) {
    if(code<128)return String.fromCharCode(code);
    let page=codepages.get(codepage);
    if(!page){page={decoder:new TextDecoder('windows-'+codepage,{fatal:true}),characters:new Map()};codepages.set(codepage,page);}
    if(!page.characters.has(code))page.characters.set(code,page.decoder.decode(Uint8Array.of(code)));
    return page.characters.get(code);
}
const crcTable=Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);return n>>>0;});
function crc(bytes){let n=0;for(const byte of bytes)n=(n>>>8)^crcTable[(n^byte)&255];return n>>>0;}
function decompress(bytes) {
    if(!Buffer.isBuffer(bytes)||bytes.length<16||bytes.length>MAX||bytes.readUInt32LE(0)!==bytes.length-4)fail();
    const size=bytes.readUInt32LE(4),type=bytes.readUInt32LE(8),input=bytes.subarray(16);
    if(size>MAX)fail();
    if(type===0x414c454d){if(size!==input.length)fail();return Buffer.from(input);}
    if(type!==0x75465a4c||crc(input)!==bytes.readUInt32LE(12))fail();
    const dictionary=Buffer.alloc(4096),output=Buffer.alloc(size);SEED.copy(dictionary);
    let write=SEED.length,end=SEED.length,offset=0,used=0;
    const add=byte=>{if(used>=size)fail();output[used++]=byte;dictionary[write]=byte;write=(write+1)&4095;end=Math.min(4096,end+1);};
    while(offset<input.length) {
        const control=input[offset++];
        for(let bit=0;bit<8;bit++) {
            if(control&(1<<bit)) {
                if(offset+2>input.length)fail();const token=input.readUInt16BE(offset);offset+=2;
                let read=token>>>4;
                if(read===write){if(used!==size)fail();return output;}
                const length=(token&15)+2;
                for(let i=0;i<length;i++){if(read>=end)fail();const byte=dictionary[read];read=(read+1)&4095;add(byte);}
            } else {if(offset>=input.length)fail();add(input[offset++]);}
        }
    }
    fail();
}
function uncompressed(raw) {
    if(raw.length>MAX)fail();const header=Buffer.alloc(16);
    header.writeUInt32LE(raw.length+12,0);header.writeUInt32LE(raw.length,4);header.writeUInt32LE(0x414c454d,8);
    return Buffer.concat([header,raw]);
}
function fromText(text) {
    if(typeof text!=='string'||text.includes('\0')||text.length>256*1024)fail();
    let body='';
    for(let i=0;i<text.length;i++) {
        const code=text.charCodeAt(i),char=text[i];
        if(char==='\r') {if(text[i+1]==='\n')continue;body+='\\par ';}
        else if(char==='\n')body+='\\par ';
        else if(char==='\t')body+='\\tab ';
        else if('\\{}'.includes(char))body+='\\'+char;
        else if(code>=32&&code<127)body+=char;
        else body+='\\u'+(code>32767?code-65536:code)+'?';
    }
    return uncompressed(Buffer.from('{\\rtf1\\ansi\\ansicpg1252\\uc1 '+body+'}','ascii'));
}
// Extract visible Unicode text while retaining the exact original RTF separately.
// Hidden destinations, binary runs and Unicode fallback bytes never become notes.
function toText(bytes) {
    const raw=decompress(bytes),source=raw.toString('latin1');if(!source.startsWith('{\\rtf'))fail();
    const stack=[],out=[];let state={skip:false,uc:1,cp:1252},fallback=0,index=0,closed=false;
    const emit=text=>{if(state.skip)return;if(fallback){fallback--;return;}out.push(text);};
    const byte=code=>{try{return character(state.cp,code);}catch{fail();}};
    while(index<source.length) {
        const char=source[index++];
        if(char==='{'){if(stack.length>=128||closed)fail();stack.push(state);state={...state};continue;}
        if(char==='}'){if(!stack.length)fail();state=stack.pop();if(!stack.length)closed=true;continue;}
        if(closed){if(!/[\r\n\0]/.test(char))fail();continue;}
        if(char!=='\\'){if(char!=='\r'&&char!=='\n')emit(byte(char.charCodeAt(0)));continue;}
        if(index>=source.length)fail();const next=source[index++];
        if('\\{}'.includes(next)){emit(next);continue;}
        if(next==="'"){const hex=source.slice(index,index+2);if(!/^[a-f\d]{2}$/i.test(hex))fail();index+=2;emit(byte(parseInt(hex,16)));continue;}
        if(next==='*'){state.skip=true;continue;}
        if(!/[a-z]/i.test(next)){if(next==='~')emit('\u00a0');else if(next==='_')emit('\u2011');continue;}
        const start=index-1;while(/[a-z]/i.test(source[index]||'')&&index<source.length)index++;
        const word=source.slice(start,index);if(word.length>64)fail();
        const numberStart=index;if(source[index]==='-')index++;while(index<source.length&&/\d/.test(source[index]))index++;
        const param=index>numberStart?Number(source.slice(numberStart,index)):undefined;if(!Number.isSafeInteger(param)&&param!==undefined)fail();
        if(source[index]===' ')index++;
        if(destinations.has(word))state.skip=true;
        else if(word==='bin'){if(param===undefined||param<0||index+param>source.length)fail();index+=param;}
        else if(word==='uc'){if(param===undefined||param<0||param>16)fail();state.uc=param;}
        else if(word==='ansicpg'){if(![1250,1251,1252,1253,1254,1255,1256,1257,1258].includes(param))fail();state.cp=param;}
        else if(word==='u'){if(param===undefined||param< -32768||param>65535)fail();if(!state.skip)out.push(String.fromCharCode(param&65535));fallback=state.uc;}
        else if(['par','line','row'].includes(word))emit('\n');
        else if(['tab','cell'].includes(word))emit('\t');
        else if(word==='emdash')emit('\u2014');else if(word==='endash')emit('\u2013');
        else if(word==='bullet')emit('\u2022');else if(word==='lquote'||word==='rquote')emit(word==='lquote'?'\u2018':'\u2019');
        else if(word==='ldblquote'||word==='rdblquote')emit(word==='ldblquote'?'\u201c':'\u201d');
    }
    if(stack.length||!closed)fail();const text=out.join('');
    if(text.includes('\0')||Buffer.byteLength(text)>256*1024)fail();return text;
}
module.exports={decompress,fromText,toText};
