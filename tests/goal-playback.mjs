import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const src=file=>readFileSync(file,'utf8');
const football={};
runInNewContext(src('worker/fixtures.js'),football);
const ui=src('dist/client/sports.js');
runInNewContext(ui.slice(0,ui.indexOf('const zone'))+ui.slice(ui.indexOf('function playerGroups'),ui.indexOf('function clubBadge'))+ui.slice(ui.indexOf('const assistBoot'),ui.indexOf('function lineupCards')),football);
const data=process.argv[2]?JSON.parse(src(process.argv[2])):null;
if(data){
 const d=football.matchReport(data);d.sport='soccer';
 const html=football.summaryView(d,false),lineup=football.formations(d);
 for(const goal of d.plays.filter(p=>p.goal)){
   const [a,b]=goal.names;
   assert(html.includes(a+'<small class="goal-assist">'));
   assert(html.includes('Assist · '+b));
   assert(football.playerMarks(d,{name:a}).includes('⚽'));
   assert(!football.playerMarks(d,{name:b}).includes('⚽'));
   assert(football.playerMarks(d,{name:b}).includes('aria-label="Assist"'));
   console.log(goal.time,a,b);
 }
 assert(lineup.includes('aria-label="Assist"'));
}
const d={sport:'soccer',event:{teams:[{id:'1'},{id:'2'}]},plays:[{goal:true,team:'1',names:['Ada','Ben'],participantIds:['5','8'],type:'goal'}]};
assert(football.playerMarks(d,{id:'8',name:'Ben'}).includes('aria-label="Assist"'));
assert(!football.playerMarks(d,{id:'6',name:'Ben'}));
assert(!football.playerMarks(d,{id:'8',name:'Ben'}).includes('⚽'));
assert(football.summaryView(d,false).includes('Ada<small'));
assert(!football.goalCredit({names:['Ada'],text:'Penalty'}).assist);
assert(!football.goalCredit({names:['Ada','Ben'],type:'own-goal'}).assist);
assert.equal(football.goalCredit({names:['Ada'],text:'Assisted by Ben following a corner.'}).assist,'Ben');
let lookups=0,streams=0;
const ctx={URL,Headers,Response,AbortSignal,cineKeys:()=>['mock'],cineFetch:async()=>{streams++;return new Response(null,{headers:{'Content-Type':'video/mp4'}})},fetch:async()=>{lookups++;return Response.json({qualities:[{url:'https://example.invalid/movie',resolution:360}]})}};
const server=src('worker/handler.js');
runInNewContext(server.slice(server.indexOf('const cineMetadata'),server.indexOf('const sessionCookie')),ctx);
const call=async(path,slug)=>assert((await ctx.cinebase(new URL('https://example.invalid/api/cinebase/'+path+'?detailPath='+slug+'&quality=360p'),new Request('https://example.invalid'),{})).ok);
await call('options','example');assert.equal(streams,0);
await call('stream','example');assert.equal(lookups,1);assert.equal(streams,1);
await call('options','other');assert.equal(lookups,2);
console.log('Goal credits and simulated playback passed');
const client=src('dist/client/app.js');
let logo='',intent,playing=0;
const name={append:image=>logo=image.src,classList:{add(){}}};
const uiCtx={document:{hidden:false},dataSaver:()=>true,Image:class{set src(url){this.url=url;this.onload()}get src(){return this.url}},
app:{addEventListener:(_,callback)=>intent=callback}};
runInNewContext(client.match(/const studioArt=.*;/)[0]+client.slice(client.indexOf('function fetchDesign'),client.indexOf('function landscapeArt'))+client.slice(client.indexOf('let nextPlaybackHash'),client.indexOf('function detail(x,tab')),uiCtx);
uiCtx.paintDesign({isConnected:true,querySelector:s=>s==='.film-name'?name:null},{subjectId:'7560929242381797904'});
await Promise.resolve();await Promise.resolve();
assert.equal(logo,'/art/wordmark.webp');
const hash='#title/123/watch';
intent({button:0,target:{closest:()=>null}});
assert.equal(runInNewContext('nextPlaybackHash',uiCtx),null);
intent({button:0,target:{closest:()=>({hash})}});
assert.equal(runInNewContext('nextPlaybackHash',uiCtx),hash);
uiCtx.startPlayer({play:async()=>{playing++}},{});assert.equal(playing,1);
console.log('Data Saver logo and explicit Play intent passed');
