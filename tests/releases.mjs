import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {stampReleases} from '../scripts/catalog.mjs';

const now=Date.now(), releaseDate=new Date(now).toISOString().slice(0,10);
const film=(n,genre='Drama')=>({subjectId:String(n),title:'Film '+n,genre,subjectType:1,releaseDate});
const movies=[film(1),film(2),film(3,'Comedy'),film(4),film(5,'Comedy'),{...film(6),subjectType:2}];
stampReleases(movies.slice(0,3),movies,now);
assert.deepEqual(movies.map(x=>x.scBatch),[1,1,1,now,now,undefined]);
const dub={...film(7),title:'Film 4 [English]'};
stampReleases(movies,[dub],now+10000);
assert.equal(dub.scBatch,now);
const client=readFileSync('dist/client/app.js','utf8');
const watched=movies.map(item=>({item})).slice(0,3);
const ctx={viewer:null,watched,id:x=>x.subjectId,titleIdentity:x=>x.title,tags:x=>x.genre.split(','),
  records:new Map(movies.map(x=>[x.subjectId,x])),kidsMode:()=>false,kidsCatalog:()=>[],
  newestTitles:x=>x,pic:()=>true,adultMovie:()=>false};
runInNewContext(client.slice(client.indexOf('function taste(rows)'),client.indexOf('function releases()')),ctx);
assert.equal(ctx.taste([...watched.slice(0,2),watched[0]]).favorites.length,0);
assert.equal(ctx.taste([...watched,{item:movies[4]}]).favorites.length,0);
assert.deepEqual(Array.from(ctx.personalMovies(),x=>x.subjectId),['4']);
ctx.kidsMode=()=>true;
assert.equal(ctx.personalMovies().length,0);

const sql=new DatabaseSync(':memory:');
sql.exec('CREATE TABLE sc_vapid(id INTEGER PRIMARY KEY,pub TEXT,secret TEXT);CREATE TABLE sc_push(endpoint TEXT PRIMARY KEY,origin TEXT,owner TEXT,sent INTEGER,retry INTEGER)');
const origin='https://test.example';
sql.prepare('INSERT INTO sc_push VALUES(?,?,?,?,?)').run('https://fcm.googleapis.com/fcm/send/test',origin,'test',0,0);
const db={prepare(query){
  const stmt=sql.prepare(query);
  return {bind(...params){return {first:()=>stmt.get(...params),all:()=>({results:stmt.all(...params)}),run:()=>stmt.run(...params)}},first:()=>stmt.get()};
}};
sql.exec("CREATE TABLE sc_disabled(account TEXT); CREATE TABLE sc_owner_links(account TEXT,owner TEXT); CREATE TABLE sc_taste(owner TEXT PRIMARY KEY,genres TEXT); CREATE TABLE sc_resume_alert(owner TEXT,film TEXT,slot INTEGER,PRIMARY KEY(owner,film)); CREATE TABLE sc_picks(owner TEXT,slot INTEGER,film TEXT,title TEXT,PRIMARY KEY(owner,slot),UNIQUE(owner,title)); CREATE TABLE viewer_library(owner TEXT,kind TEXT,item TEXT,updated_at INTEGER)");
for(const {item} of watched)sql.prepare("INSERT INTO viewer_library VALUES('test','watched',?,0)").run(JSON.stringify(item));
sql.prepare('INSERT INTO sc_push VALUES(?,?,?,?,?)').run('https://fcm.googleapis.com/fcm/send/empty',origin,'empty',0,0);
const calls=[], server=readFileSync('worker/handler.js','utf8');
const start=Date.UTC(2026,11,16,11),hour=3600000;
let clock=start;
const recent=[...movies,film(8),film(9),{...film(10),title:'Film 4 [English]'}].map(x=>({...x,releaseDate:'2026-12-10',cover:{url:'https://example.org/pic'}}));
sql.exec("UPDATE viewer_library SET item=json_set(item,'$.releaseDate','2026-12-10')");
const env={pages:{'/catalog.json':{body:JSON.stringify({recent})}},URL,crypto,btoa,TextEncoder,AbortSignal,
  Date:class extends Date{static now(){return clock}},
  initAuth:async()=>{},fetch:async(url,opts)=>{calls.push(opts);return new Response(null,{status:201})}};
runInNewContext(server.slice(server.indexOf('// Two distinct picks'),server.indexOf('export default {')),env);
assert.equal(env.pushTarget('https://untrusted.example/fcm/send/abc'),false);
for(const [elapsed,expected] of [[-1,0],[0,1],[1,1],[7,1],[8,2],[24,2],[48,2],[72,2],[95,2],[96,3],[104,3]]){
  clock=start+elapsed*hour;
  await env.sendDigest(db,origin);
  await env.sendDigest(db,origin);
  assert.equal(calls.length,expected,'hour '+elapsed);
}
assert.deepEqual(sql.prepare('SELECT film FROM sc_picks ORDER BY slot').all().map(x=>x.film),['4','8','9']);
assert.match(calls[0].headers.Authorization,/^vapid t=.*?, k=.{87}$/);
const sw=readFileSync('dist/client/sw.js','utf8'),listeners={},alerts=[];
const settings={private:false};
runInNewContext(sw.slice(sw.indexOf("self.addEventListener('push'")),{
 self:{addEventListener:(event,fn)=>listeners[event]=fn,registration:{pushManager:{getSubscription:async()=>({endpoint:'test'})},showNotification:(title,opts)=>alerts.push([title,opts.body])}},
 caches:{open:async()=>({match:()=>Response.json(settings)})},fetch:async()=>Response.json({title:'Film 4',slot:clock})
});
for(const elapsed of [0,8,96]){
 clock=start+elapsed*hour;
 settings.private=elapsed===96;
 let pending;
 listeners.push({waitUntil:p=>pending=p});
 await pending;
}
assert.match(alerts[0][1],/afternoon/);
assert.match(alerts[1][1],/Tonight/);
assert.equal(alerts[2][0],'SETAL Cinema');
console.log('Passed four-day schedule, separate day/night pushes, history matching, deduplication, and skipped slots');
const evening=start+6*hour;
const save=(name,item,at)=>sql.prepare("INSERT INTO viewer_library VALUES(?,'watched',?,?)").run(name,JSON.stringify(item),at);
const paused={...recent[0],progress:{time:90,duration:2000}};
save('viewer',paused,evening-26*hour);
assert.equal((await env.reminderFor(db,'viewer',evening)).film,'1');
assert.equal(await env.reminderFor(db,'viewer',evening+24*hour),null);
for(const [name,extra,age] of [['hidden',{resumeHidden:1},25],['done',{finished:true},25],['recent',{},2],['end',{progress:{time:2000,duration:2000}},27]]){
 save(name,paused,evening-48*hour);
 save(name,{...paused,...extra,subjectId:'2'},evening-age*hour);
 assert.equal(await env.reminderFor(db,name,evening),null);
}
sql.prepare("INSERT INTO sc_taste VALUES(?,?)").run('other','["Comedy"]');
save('other',{...recent[2],finished:true},start-48*hour);
assert.equal((await env.picksFor(db,'other',start))[0].film,'5');
assert.equal((await env.picksFor(db,'empty',start)).length,0);
assert.equal(env.choosePick([...recent.slice(0,3),...Array.from({length:31},(_,i)=>film(i+100)),{...recent[3],finished:true}],new Set(),start).subjectId,'8');
console.log('Passed profile preferences, older completions, hidden, finished, recent and one-time reminder checks');
