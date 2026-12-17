import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const leagueMap=JSON.parse(readFileSync('sports/leagues.json'));
const ctx={leagueMap,Response,AbortSignal,sportsSnapshot:{}};
runInNewContext(readFileSync('worker/fixtures.js','utf8'),ctx);
const codes=Object.values(leagueMap).filter(v=>v[3]==='soccer').map(v=>v[4]);
assert.equal(new Set(codes).size,codes.length);
const event=(id,league,date)=>({id:String(id),uid:'s:600~l:'+league+'~e:'+id,date,status:{type:{state:'post'}},competitions:[{competitors:[{team:{name:'A'},score:'2'},{team:{name:'B'},score:'0'}]}]});
const rows=[event(1,3920,'2026-12-15T20:00Z'),event(2,21231,'2026-12-15T14:50Z'),event(3,770,'2026-12-14T23:00Z'),event(4,770,'2026-12-15T23:00Z')];
ctx.fetch=async url=>Response.json({events:[...rows,...Array.from({length:40},(_,i)=>event(10+i,3951,'2026-12-15T17:00Z'))]});
const url=new URL('https://test.example/api/fixtures?league=football-all&date=2026-12-15');
const {events}=await (await ctx.fixturesApi(url,{})).json();
assert.equal(events.length,43);
assert.deepEqual(events.slice(0,3).map(e=>e.competition),['eng.league_cup','ksa.1','usa.1']);
assert.equal(events[0].teams[0].score,'2');
assert.equal(events[0].state,'post');
const partial=await ctx.footballBoard('2026-12-15',async address=>{
  if(address.includes('20261214'))throw Error();
  return {events:rows.slice(0,2)};
});
assert.equal(partial.partial,true);
assert.equal(partial.events.length,2);
ctx.fetch=async address=>{
  if(address.includes('?dates='))throw Error();
  return Response.json({events:rows});
};
assert.equal((await (await ctx.fixturesApi(url,{})).json()).events.length,3);
ctx.fetch=async address=>{
  if(address.includes('20261215'))throw Error();
  return Response.json({events:rows});
};
assert.equal((await ctx.fixturesApi(url,{})).headers.get('Cache-Control'),'no-store');
url.searchParams.set('id','1');
assert.equal((await ctx.fixturesApi(url,{})).status,400);
console.log('Passed football competition mapping, full-time results, WAT boundary, duplicates, partial feeds and large boards');
