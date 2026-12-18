import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const sql=new DatabaseSync(':memory:');
const db={
 prepare(query){
   const stmt=()=>sql.prepare(query);
   let args=[];
   return {bind(...params){args=params;return this},first(){return stmt().get(...args)},run(){return {meta:stmt().run(...args)}},all(){return {results:stmt().all(...args)}}};
 },
 async batch(rows){return rows.map(row=>row.all())}
};
const env={DB:db,SETAL_MANAGER_ACCOUNT_ID:'manager'};
const ctx={crypto,Request,Response,TextEncoder,URL};
const src=readFileSync('worker/handler.js','utf8');
runInNewContext(src.slice(src.indexOf('const sessionCookie='),src.indexOf('// Only individually selected catalog')),ctx);
await ctx.initAuth(db);
const base='https://example.test';
const login=id=>ctx.issueSession(new Request(base,{method:'POST',headers:{'X-SCinema-Client':'tab'}}),db,{id});
const tokens={};
for(const id of ['manager','viewer']){
 sql.prepare("INSERT INTO sc_login_accounts(id,email,name,method,login) VALUES(?,?,?,'password',?)").run(id,id+'@example.test',id,id);
 tokens[id]=(await (await login(id)).json()).tabSession;
}
function request(id,query='',body){
 const url=new URL(base+'/api/manage?q='+encodeURIComponent(query));
 const req=new Request(url,{method:body?'POST':'GET',headers:{'X-SCinema-Session':tokens[id],Origin:base,'Content-Type':'application/json'},body:JSON.stringify(body)});
 return ctx.accountSupport(req,env,url);
}
const update=fields=>request('manager','',{account:'viewer',...fields});
const lookup=async q=>(await (await request('manager',q)).json()).accounts;
assert.equal((await request('viewer')).status,403);
assert.equal((await request('viewer','',{account:'manager',disabled:true})).status,403);
assert.equal((await update({account:'manager',disabled:true})).status,403);
assert.equal((await lookup('VIEWER'))[0].email,'viewer@example.test');
assert.equal((await lookup('Viewer@EXAMPLE.test'))[0].id,'viewer');
assert.equal((await lookup('unknown')).length,0);
assert.equal((await update({plan:'Pro'})).status,200);
assert.equal((await update({disabled:true})).status,200);
assert.equal((await request('viewer')).status,401);
assert.equal((await login('viewer')).status,403);
assert.equal((await lookup('viewer'))[0].disabled,1);
assert.equal((await update({disabled:false})).status,200);
assert.equal((await lookup('viewer'))[0].plan,'Pro');
assert.equal((await request('viewer')).status,401);
assert.equal((await login('viewer')).status,200);
assert.equal((await update({plan:'Free'})).status,200);
assert.equal((await lookup('viewer'))[0].plan,'Free');
console.log('Passed ID/email lookup, manager checks, disable, session revocation, re-enable and plan changes');
