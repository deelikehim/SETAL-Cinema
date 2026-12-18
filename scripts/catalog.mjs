// Public metadata only. Never request playback URLs or use CineBase secrets here.
export async function collect(app){
  const jobs=Object.entries({'made-in-africa':6,'made-in-asia':7,'k-dramas':1,anime:1,cartoons:1,movies:1,series:1,trending:1})
    .flatMap(([category,count])=>Array.from({length:count},(_,i)=>category+'&page='+(i+1)));
  const results=[];
  for(let i=0;i<jobs.length;i+=4){
    const batch=await Promise.allSettled(jobs.slice(i,i+4).map(async query=>{
      const r=await app.fetch(new Request('https://catalog.local/api/catalog?category='+query),{});
      return (await r.json()).items||[];
    }));
    for(const row of batch)if(row.status==='fulfilled')results.push(...row.value);
  }
  if(!results.length)throw Error('No catalog feeds available. Prior catalog retained.');
  return results;
}
export function merge(previous,rows,now){
  const cutoff=new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear()-2);
  const since=cutoff.toISOString().slice(0,10),today=new Date(now).toISOString().slice(0,10);
  const titles=new Map(previous.map(x=>[String(x.subjectId),x]));
  for(const item of rows){
    const date=item.releaseDate?.slice?.(0,10);
    if(!/^\d{4}-\d\d-\d\d$/.test(date)||date<since||date>today)continue;
    const key=String(item.subjectId);
    titles.set(key,{...titles.get(key),...item});
  }
  return [...titles.values()].sort((a,b)=>String(b.releaseDate).localeCompare(String(a.releaseDate)));
}
export async function scheduledRefresh(app,db,now){
  await db.prepare('CREATE TABLE IF NOT EXISTS sc_refresh (id INTEGER PRIMARY KEY, due INTEGER, items TEXT)').run();
  const lease=now+3600000;
  const row=await db.prepare("INSERT INTO sc_refresh VALUES(1,?,'[]') ON CONFLICT(id) DO UPDATE SET due=excluded.due WHERE due<=? RETURNING items").bind(lease,now).first();
  if(!row)return;
  const items=merge(JSON.parse(row.items),await collect(app),now);
  const cutoff=new Date(now);cutoff.setUTCFullYear(cutoff.getUTCFullYear()-2);
  const recent=items.filter(x=>x.releaseDate>=cutoff.toISOString().slice(0,10)).slice(0,1200);
  const json=JSON.stringify(recent);
  if(new TextEncoder().encode(json).length>1900000)throw Error('Catalog update exceeds storage budget');
  await db.prepare('UPDATE sc_refresh SET items=?,due=? WHERE id=1 AND due=?').bind(json,now+5*86400000,lease).run();
  return recent;
}

// Keep the original publication batch across metadata and language updates.
export function stampReleases(previous,items,now){
  const titleKey=x=>x.title.toLowerCase().replace(/\s*\[(english|hindi|french|arabic|dubbed)\]$/,'').trim()+'|'+x.releaseDate.slice(0,4);
  const known=new Map(),ids=new Map();
  for(const x of previous)if(+x.subjectType===1&&x.releaseDate){
    known.set(titleKey(x),x.scBatch||1);ids.set(x.subjectId,x.scBatch||1);
  }
  for(const x of items){
    if(+x.subjectType!==1||!x.releaseDate)continue;
    const age=now-Date.parse(x.releaseDate);
    x.scBatch=ids.get(x.subjectId)||known.get(titleKey(x))||(age>=0&&age<30*86400000?now:1);
  }
}
