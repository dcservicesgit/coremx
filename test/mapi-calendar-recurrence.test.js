'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const recurrence=require('../server/coremx/mapi-calendar-recurrence'),codec=require('../server/coremx/calendar-codec');
// Microsoft's independent MS-OXOCAL 4.1.1.1 weekly BLOB without exceptions.
const VECTOR=Buffer.from('043004300B2001000000C0210000010000000000000032000000222000000C0000000000000000000000000000008020BC0C20ADBC0C0630000009300000580200007602000000000000000000000000','hex');
const base=()=>({uid:'recurrence-proof',subject:'Recurring café — 🌍',body:'Exact notes',sequence:0,timeZone:'UTC',start:'2007-03-26T10:00:00.000Z',end:'2007-03-26T10:30:00.000Z',organizer:{email:'alice@example.test'},attendees:[],exceptions:[]});
test('published Outlook weekly vector expands to twelve independent expected dates and round trips exactly',()=>{
 const event=recurrence.apply(base(),recurrence.parse(VECTOR));
 const rows=codec.occurrences(event,'2007-03-01T00:00:00Z','2007-05-01T00:00:00Z');
 assert.deepEqual(rows.map(row=>row.start),['03-26','03-29','03-30','04-02','04-05','04-06','04-09','04-12','04-13','04-16','04-19','04-20'].map(day=>'2007-'+day+'T10:00:00.000Z'));
 assert.deepEqual(recurrence.encode(event),VECTOR);assert.equal(event.body,'Exact notes');
});
test('native weekly series keeps London wall time across DST and deleted occurrences through ICS and ActiveSync',()=>{
 const event={...base(),start:'2027-03-23T09:00:00.000Z',end:'2027-03-23T10:00:00.000Z',timeZone:'Europe/London',rrule:'FREQ=WEEKLY;COUNT=4;BYDAY=TU;WKST=MO',exceptions:[{instance:'2027-03-30T08:00:00.000Z',deleted:true}]};
 const bytes=recurrence.encode(event),decoded=recurrence.apply({...event,rrule:undefined,exceptions:[]},recurrence.parse(bytes));
 const expected=['2027-03-23T09:00:00.000Z','2027-04-06T08:00:00.000Z','2027-04-13T08:00:00.000Z'];
 const expand=e=>codec.occurrences(e,'2027-03-01T00:00:00Z','2027-05-01T00:00:00Z').map(row=>row.start);
 assert.deepEqual(expand(decoded),expected);assert.deepEqual(expand(codec.parseICS(codec.toICS(decoded)).event),expected);
 assert.deepEqual(expand(codec.fromEas(codec.toEas(decoded))),expected);assert.deepEqual(recurrence.encode(decoded),bytes);
});
test('native daily series supports count, date and no-end ranges without changing durations',()=>{
 for(const rrule of ['FREQ=DAILY;INTERVAL=3;COUNT=4','FREQ=DAILY;INTERVAL=3;UNTIL=20070405T235959Z','FREQ=DAILY;INTERVAL=3']) {
  const event={...base(),rrule};const decoded=recurrence.apply(base(),recurrence.parse(recurrence.encode(event)));
  const expand=e=>codec.occurrences(e,'2007-03-01T00:00:00Z','2007-05-01T00:00:00Z').map(row=>[row.start,row.end]);
  assert.deepEqual(expand(decoded),expand(event));
 }
});
test('malformed, unsupported and inconsistent recurrence cannot silently change the shared schedule',()=>{
 for(const bytes of [VECTOR.subarray(0,-1),Buffer.concat([VECTOR,Buffer.from([0])])])assert.throws(()=>recurrence.parse(bytes),{mapiCode:0x80070057});
 for(const [offset,value]of [[0,0],[10,1],[18,1],[26,0],[34,7],[54,1],[62,1440]]) {
  const bad=Buffer.from(VECTOR);bad.writeUInt32LE(value,offset);assert.throws(()=>recurrence.parse(bad));
 }
 const unsupported=Buffer.from(VECTOR);unsupported.writeUInt16LE(0x200c,4);assert.throws(()=>recurrence.parse(unsupported),{mapiCode:0x80040102});
 const exception=Buffer.from(VECTOR);exception.writeUInt32LE(1,42);assert.throws(()=>recurrence.parse(exception),{mapiCode:0x80040102});
 assert.throws(()=>recurrence.apply({...base(),start:'2007-03-26T11:00:00.000Z'},recurrence.parse(VECTOR)),{mapiCode:0x80070057});
 assert.throws(()=>recurrence.encode({...base(),rrule:'FREQ=DAILY;COUNT=3',end:'2007-03-27T11:00:00Z'}));
 for(const event of [{...base(),rrule:'FREQ=MONTHLY;BYMONTHDAY=26;COUNT=3'}, {...base(),rrule:'FREQ=WEEKLY;BYDAY=MO;COUNT=3',exceptions:[{instance:'2007-04-02T10:00:00Z',start:'2007-04-02T11:00:00Z'}]}])assert.throws(()=>recurrence.encode(event),{mapiCode:0x80040102});
});
