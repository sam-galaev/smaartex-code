import test from 'node:test';
import assert from 'node:assert/strict';
import {validTimezone,updateWindow,nextUpdateWindow} from '../packages/shared/update-window.ts';
test('local Monday 03:00 starts and 05:00 ends for all requested cities, summer and winter',()=>{
 for(const [day,zones] of [['2026-10-12',{'America/Los_Angeles':10,'America/New_York':7,'Europe/Paris':1,'Europe/Moscow':0,'Asia/Dubai':-1}],['2026-12-07',{'America/Los_Angeles':11,'America/New_York':8,'Europe/Paris':2,'Europe/Moscow':0,'Asia/Dubai':-1}]]){
  for(const [zone,hour] of Object.entries(zones)){
   const start=new Date(Date.parse(day+'T00:00:00Z')+hour*3600000);
   assert.equal(updateWindow(zone,start).open,true,zone);assert.equal(updateWindow(zone,new Date(+start-1)).open,false,zone);assert.equal(updateWindow(zone,new Date(+start+2*3600000)).open,false,zone);
   assert.equal(nextUpdateWindow(zone,new Date(+start-86400000)),start.toISOString());
  }
 }
});
test('unknown timezone never silently schedules in UTC',()=>{assert.equal(validTimezone('invalid'),false);assert.equal(updateWindow(null).open,false);assert.equal(nextUpdateWindow(null),null);});
test('a search spanning days reuses its formatter and preserves quarter-hour boundaries',()=>{
 const original=Intl.DateTimeFormat;
 let constructions=0;
 Intl.DateTimeFormat=new Proxy(original,{construct(target,args){constructions++;return Reflect.construct(target,args);}});
 try{
  assert.equal(nextUpdateWindow('Asia/Kathmandu',new Date('2026-10-27T12:00:00Z')),'2026-11-01T21:15:00.000Z');
  assert.equal(constructions,1);
 }finally{Intl.DateTimeFormat=original;}
});
test('inside the window the original instant is retained',()=>{
 const instant=new Date('2026-10-26T02:08:37.010Z');
 assert.equal(nextUpdateWindow('Europe/Paris',instant),instant.toISOString());
});
