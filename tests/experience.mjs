import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
const read=f=>readFileSync(f,'utf8');
const app=read('dist/client/app.js'),worker=read('worker/handler.js'),sports=read('dist/client/sports.js');
const chunk=(s,a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
const db=new DatabaseSync(':memory:');
const adapter={prepare(sql){let args=[];return {bind(...a){args=a;return this},run(){return db.prepare(sql).run(...args)},all(){return {results:db.prepare(sql).all(...args)}},first(){return db.prepare(sql).get(...args)}}},async batch(rows){for(const row of rows)row.run()}};
const ctx={crypto,TextEncoder,Headers,Request,Response,URL,URLSearchParams,AbortSignal,AbortController,setTimeout,clearTimeout,fetch:async()=>new Response('',{status:402})};
runInNewContext(chunk(worker,'const cineHealth','async function subtitleTracks')+chunk(worker,'const sessionCookie=','// Only individually selected catalog'),ctx);
const env={DB:adapter,SETAL_MANAGER_ACCOUNT_ID:'admin',CINEBASE_API_KEY_4:'fake_credential'};
await ctx.initAuth(adapter);
await ctx.cineFetch(env,new URL('https://example.invalid/'),'session',{},1000);
const url=new URL('https://example.invalid/api/manage?health=1');
for(const id of ['viewer','admin']){
  db.prepare("INSERT INTO sc_login_accounts(id,name,email,method,login) VALUES(?,?,?,'password',?)").run(id,id,id+'@example.invalid',id);
  const token=(await (await ctx.issueSession(new Request(url,{method:'POST',headers:{'X-SCinema-Client':'tab'}}),adapter,{id})).json()).tabSession;
  const res=await ctx.accountSupport(new Request(url,{headers:{'X-SCinema-Session':token}}),env,url);
  assert.equal(res.status,id==='admin'?200:403);
  const body=await res.text();assert(!body.includes('fake_credential'));
  if(id==='admin')assert.equal(JSON.parse(body).keys[0].status,402);
}
const timer=[],events=[],document={hidden:false,createElement:()=>({append(){},setAttribute(){},remove(){}}),body:{append(el){events.push(el)}},querySelector:()=>null,createTextNode:v=>v};
let code=503,calls=0;
const c={document,navigator:{onLine:true},location:{origin:url.origin},crypto,URL,URLSearchParams,Intl,performance:{getEntriesByName:()=>[{responseStatus:code}]},setTimeout:f=>timer.push(f),startPlayer:()=>calls++};
runInNewContext(chunk(app,'function introRange','function expandPlayer')+chunk(app,'function playbackUrl','function showPlayHint'),c);
assert.equal(c.introRange({intro:{start:24,end:4}}),null);
assert.equal(c.introRange({intro:{start:4,end:24}})[1],24);
const handlers={},video={isConnected:true,currentTime:63,duration:300,src:'https://example.invalid/stream',addEventListener:(k,f)=>handlers[k]=f},status={replaceChildren(){}};
c.prepareRecovery(video);handlers.play();handlers.timeupdate();video.error={code:2};video.currentTime=0;
for(const x of [401,402,403,404,429]){code=x;await c.explainPlaybackFailure(video,status);assert.equal(timer.length,0)}
code=503;
for(let i=0;i<2;i++){await c.explainPlaybackFailure(video,status);timer.shift()();video.onloadedmetadata();assert.equal(video.currentTime,63)}
await c.explainPlaybackFailure(video,status);assert.equal(timer.length,0);assert.equal(calls,2);
runInNewContext(chunk(sports,'const zone','const selectedFixtures')+chunk(sports,'let teamScope','async function checkClubs').replace('export ',''),c);
const e={id:'abc',competition:'eng.1',state:'in',teams:[{id:'1',score:'0',name:'A'},{id:'2',score:'0',name:'B'}],date:new Date().toISOString()};
const update=()=>c.goalUpdates([e],{'1':'A'});
update();e.teams[1].score='1';update();assert.equal(events.length,0);
e.teams[0].score='1';update();update();assert.equal(events.length,1);
console.log('Admin isolation, credit status, bounded recovery, resume, intro markers and goal alerts passed');
// Delayed metadata and byte ranges use a local fixture, never a provider key.
let metacalls=0;
ctx.fetch=async(address,options)=>{
 await new Promise(resolve=>setTimeout(resolve,220));
 if(address.pathname.endsWith('/movie')){
  metacalls++;
  return Response.json({qualities:[{resolution:360,url:'https://media.invalid/a.mp4'}]});
 }
 assert.equal(options.headers.get('Range'),'bytes=6-8');
 return new Response('abc',{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 6-8/12'}});
};
runInNewContext(chunk(worker,'function fileError','// Reuse the fresh')+chunk(worker,'const cineMetadata','const sessionCookie='),ctx);
for(const mode of ['options','stream','download']){
 const url=new URL('https://example.invalid/api/cinebase/'+mode+'?detailPath=example&quality=360p');
 const result=await ctx.cinebase(url,new Request(url,{headers:{range:'bytes=6-8'}}),env);
 if(mode==='options'){assert.equal(result.status,200);continue}
 assert.equal(result.status,206);assert.equal(result.headers.get('content-range'),'bytes 6-8/12');
 assert.equal(result.headers.get('content-disposition').startsWith('attachment'),mode==='download');
 assert.equal(await result.text(),'abc');
}
assert.equal(metacalls,1);
console.log('Slow stream and download byte ranges passed');
