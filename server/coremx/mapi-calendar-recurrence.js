'use strict';
// MS-OXOCAL 2.2.1.44: Gregorian daily/weekly series and deleted exceptions.
// Modified exceptions require embedded appointments and are rejected explicitly.
const {Reader,Writer}=require('./mapi-binary'),tz=require('./timezone'),codec=require('./calendar-codec');
const EPOCH=Date.UTC(1601,0,1),DAY=1440,NO_END=0x5ae980df,DAYS=['SU','MO','TU','WE','TH','FR','SA'];
const fail=(code=0x80070057)=>{throw Object.assign(new Error('Unsupported or invalid MAPI recurrence'),{mapiCode:code});};
const unsupported=()=>fail(0x80040102);
const wall=(event,instant)=>Date.parse(tz.wallTime(Date.parse(instant),event.timeZone,event.timezone)+'Z');
const minutes=ms=>{const n=(ms-EPOCH)/60000;if(!Number.isInteger(n)||n<0||n>0xffffffff)unsupported();return n;};
const midnight=n=>Math.floor(n/DAY)*DAY;
const local=n=>new Date(EPOCH+n*60000).toISOString().slice(0,19);
const utc=(event,n)=>new Date(tz.fromWall(local(n),event.timeZone,event.timezone)).toISOString();
function first(pattern) {
 if(pattern.frequency===0x200a)return pattern.startDate%pattern.period;
 const dow=new Date(EPOCH+pattern.startDate*60000).getUTCDay();
 return ((pattern.startDate-(dow-pattern.firstDOW+7)%7*DAY)%(pattern.period*7*DAY)+pattern.period*7*DAY)%(pattern.period*7*DAY);
}
function parse(bytes) {
 try {
  if(!Buffer.isBuffer(bytes)||bytes.length>16384)fail();const r=new Reader(bytes);
  if(r.u16()!==0x3004||r.u16()!==0x3004)fail();
  const p={frequency:r.u16(),pattern:r.u16(),calendar:r.u16(),firstDateTime:r.u32(),period:r.u32(),sliding:r.u32()};
  if(![0,1,2,9,10,11,12].includes(p.calendar)||!((p.frequency===0x200a&&p.pattern===0)||(p.frequency===0x200b&&p.pattern===1)))unsupported();
  if(p.sliding||!p.period||p.frequency===0x200a&&(p.period%DAY||p.period>999*DAY)||p.frequency===0x200b&&p.period>99)fail();
  p.mask=p.pattern===1?r.u32():0;if(p.pattern===1&&(!p.mask||p.mask&~127))fail();
  p.endType=r.u32();p.count=r.u32();p.firstDOW=r.u32();
  if(![0x2021,0x2022,0x2023,0xffffffff].includes(p.endType)||p.firstDOW>6||[0x2021,0x2022].includes(p.endType)&&(!p.count||p.count>10000))fail();
  const deleted=r.u32();if(deleted>1000)unsupported();p.deleted=Array.from({length:deleted},()=>r.u32());
  if(p.deleted.some((n,i)=>n%DAY||i&&n<=p.deleted[i-1]))fail();
  if(r.u32())unsupported(); // ModifiedInstanceCount and ExceptionInfo are inseparable.
  p.startDate=r.u32();p.endDate=r.u32();
  if(p.startDate%DAY||[0x2021,0x2022].includes(p.endType)&&(p.endDate%DAY||p.endDate<p.startDate)||
   [0x2023,0xffffffff].includes(p.endType)&&p.endDate!==NO_END||p.firstDateTime!==first(p))fail();
  if(r.u32()!==0x3006||![0x3008,0x3009].includes(r.u32()))fail();
  p.startOffset=r.u32();p.endOffset=r.u32();
  if(p.startOffset>=DAY||p.endOffset<=p.startOffset||p.endOffset-p.startOffset>527040||r.u16()||r.u32()||r.u32())fail();
  r.end();return p;
 }catch(error){if(error.mapiCode)throw error;fail();}
}
function finite(event) {
 const component=new tz.ICAL.Component(tz.ICAL.parse(codec.toICS({...event,exceptions:[],ics:undefined},'PUBLISH')));
 const iterator=new tz.ICAL.Event(component.getFirstSubcomponent('vevent')).iterator(),rows=[];
 let occurrence;while((occurrence=iterator.next())) {
  if(rows.length>=10000)unsupported();rows.push({start:occurrence.toJSDate().toISOString()});
 }
 if(!rows.length)fail();return rows;
}
function apply(event,p) {
 const start=minutes(wall(event,event.start)),end=minutes(wall(event,event.end));
 if(start!==p.startDate+p.startOffset||end!==p.startDate+p.endOffset)fail();
 if(p.pattern===1&&!(p.mask&(1<<new Date(wall(event,event.start)).getUTCDay())))fail();
 const rule=[p.pattern===0?'FREQ=DAILY':'FREQ=WEEKLY','INTERVAL='+(p.pattern===0?p.period/DAY:p.period),'WKST='+DAYS[p.firstDOW]];
 if(p.pattern===1)rule.push('BYDAY='+DAYS.filter((_,i)=>p.mask&(1<<i)).join(','));
 if(p.endType===0x2022)rule.push('COUNT='+p.count);
 else if(p.endType===0x2021)rule.push('UNTIL='+tz.compact(new Date(Date.parse(utc(event,p.endDate+DAY))-1000).toISOString()));
 const result={...event,rrule:rule.join(';'),exceptions:p.deleted.map(n=>({instance:utc(event,n+p.startOffset),deleted:true})),ics:undefined};
 codec.validate(result);
 if([0x2021,0x2022].includes(p.endType)) {
  const rows=finite(result);
  if(rows.length!==p.count||midnight(minutes(wall(result,rows.at(-1).start)))!==p.endDate)fail();
 }
 // Avoid acknowledging overlapping occurrences that the native format forbids.
 const gaps=p.pattern===0?[p.period/DAY]:DAYS.flatMap((_,i)=>p.mask&(1<<i)?[i]:[]);
 let shortest=p.pattern===0?gaps[0]:7*p.period;
 if(p.pattern===1)for(let i=0;i<gaps.length;i++)shortest=Math.min(shortest,i+1<gaps.length?gaps[i+1]-gaps[i]:7*p.period+gaps[0]-gaps[i]);
 if(p.endOffset-p.startOffset>shortest*DAY)fail();
 return result;
}
function encode(event) {
 if(!event.rrule)return;
 const rule=tz.ICAL.Recur.fromString(event.rrule);
 if(!['DAILY','WEEKLY'].includes(rule.freq)||Object.keys(rule.parts).some(key=>key!=='BYDAY')||
  rule.freq==='DAILY'&&rule.getComponent('BYDAY').length||rule.getComponent('BYDAY').some(day=>!DAYS.includes(day)))unsupported();
 if(rule.interval<1||rule.interval>(rule.freq==='DAILY'?999:99))unsupported();
 const start=minutes(wall(event,event.start)),end=minutes(wall(event,event.end)),startDate=midnight(start);
 const mask=rule.freq==='WEEKLY'?rule.getComponent('BYDAY').reduce((bits,day)=>bits|(1<<DAYS.indexOf(day)),0)||(1<<new Date(wall(event,event.start)).getUTCDay()):0;
 const p={frequency:rule.freq==='DAILY'?0x200a:0x200b,pattern:rule.freq==='DAILY'?0:1,period:rule.interval*(rule.freq==='DAILY'?DAY:1),
  startDate,startOffset:start-startDate,endOffset:end-startDate,firstDOW:(rule.wkst||2)-1,mask,
  endType:rule.count?0x2022:rule.until?0x2021:0x2023,count:10,endDate:NO_END,deleted:[]};
 if(rule.count||rule.until){const rows=finite(event);p.count=rows.length;p.endDate=midnight(minutes(wall(event,rows.at(-1).start)));}
 for(const exception of event.exceptions||[]) {
  if(!exception.deleted)unsupported();
  const at=minutes(wall(event,exception.instance));if(at%DAY!==p.startOffset||!codec.hasInstance({...event,exceptions:[]},exception.instance))fail();
  p.deleted.push(midnight(at));
 }
 p.deleted.sort((a,b)=>a-b);if(p.deleted.length>1000||new Set(p.deleted).size!==p.deleted.length)fail();
 p.firstDateTime=first(p);
 apply(event,p); // Validate the same constraints for shared/web-originated series.
 const w=new Writer().u16(0x3004).u16(0x3004).u16(p.frequency).u16(p.pattern).u16(0).u32(p.firstDateTime).u32(p.period).u32(0);
 if(p.pattern===1)w.u32(p.mask);
 w.u32(p.endType).u32(p.count).u32(p.firstDOW).u32(p.deleted.length);for(const n of p.deleted)w.u32(n);
 return w.u32(0).u32(p.startDate).u32(p.endDate).u32(0x3006).u32(0x3009).u32(p.startOffset).u32(p.endOffset).u16(0).u32(0).u32(0).finish();
}
module.exports={parse,apply,encode};
