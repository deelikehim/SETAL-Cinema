// Read only public title metadata from the provider's server-rendered library.
function readCatalog(html){
  const payload=html.match(/id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if(!payload)throw Error('No catalog');
  const data=JSON.parse(payload[1]),items=[];
  for(const row of data){
    if(!row?.detailPath||!row.subjectId||!row.title)continue;
    const field=k=>data[row[k]],cover=data[row.cover];
    const art=img=>img&&/^https:\/\//.test(data[img.url])?{url:data[img.url],width:data[img.width],height:data[img.height]}:null;
    const x={};
    for(const k of ['subjectId','subjectType','title','releaseDate','duration','countryName','imdbRatingValue','detailPath','genre']){
      const v=field(k);
      if(typeof v==='string'||typeof v==='number')x[k]=v;
    }
    if(![1,2].includes(x.subjectType)||!x.title||!/^\d+$/.test(x.subjectId)||!/^[-\w]{1,300}$/.test(x.detailPath)||!art(cover)||field('hasResource')===false)continue;
    if(['isPornographic','isAdult','adult'].some(k=>/^(true|1)$/i.test(field(k)))||/\b(adult|erotica|erotic|pornography|pornographic|xxx)\b/i.test(x.genre)||/\[CAM\]/i.test(x.title))continue;
    if(x.subjectType===1&&x.genre==='Reality'&&!x.duration)continue;
    x.cover=art(cover);
    const still=art(field('stills'))||art(data[field('trailer')?.cover]);
    if(still)x.stills=still;
    x.description=String(field('description')||'').slice(0,350);
    x.genre=(x.genre||'').split(',').map(g=>g.trim().replace(/^./,c=>c.toUpperCase())).join(',');
    items.push(x);
  }
  return items;
}
const catalogFeeds={
  'made-in-africa':['Nigeria','South Africa','Egypt','Kenya','Ghana','Morocco'],
  'made-in-asia':['India','China','Japan','Indonesia','Korea','Thailand','Philippines'],
  'k-dramas':['Korea'],anime:['Japan'],cartoons:['All'],movies:['All'],series:['All'],trending:['All']
};
async function catalogPage(url){
  const reply=(body,status=200)=>Response.json(body,{status});
  const key=url.searchParams.get('category'),page=Number(url.searchParams.get('page'));
  if(!Object.hasOwn(catalogFeeds,key)||!Number.isInteger(page)||page<1)return reply({},400);
  const markets=catalogFeeds[key],index=page-1;
  const market=markets[index%markets.length],year=new Date().getUTCFullYear()-Math.floor(index/markets.length);
  if(index>=markets.length*3)return reply({items:[],end:true});
  const series=['series','k-dramas','anime'].includes(key)||(key==='cartoons'&&page%2===1);
  const query=new URLSearchParams({genre:key==='anime'?'Anime':key==='cartoons'?'Animation':'All',country:market,year,sort:'Latest',classify:'All',tab:'library'});
  try{
    const source=key==='trending'?'https://moviebox.ph/web/movie':'https://moviebox.ph/web/'+(series?'tv-series':'movie')+'?'+query;
    const r=await fetch(source,{signal:AbortSignal.timeout(9500),cf:{cacheEverything:true,cacheTtl:1800}});
    if(!r.ok)throw Error();
    const items=readCatalog(await r.text());
    if(key==='trending')items.forEach(x=>x.trending=true);
    return Response.json({items,end:key==='trending'||page===markets.length*3},{headers:{'Cache-Control':'public,max-age=900'}});
  }catch{
    // The client already holds the dated snapshot. Avoid returning it twice.
    return Response.json({items:[],end:true,unavailable:true},{headers:{'Cache-Control':'public,max-age=60'}});
  }
}
const actions=new Set(['trending','search','filter','detail','download']);
const params=new Set(['action','subjectId','detailPath','season','episode','se','ep','page','perPage','keyword','region','subjectType']);
const quotaMessage="The file host has reached its download quota for this copy. Try a different quality or check back later.";
function fileError(message,status){
  return new Response(message,{status,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
}
// Reuse the fresh result that populated the quality picker on this Worker instance.
const recentSources=new Map();
function sourceKey(query){
  return JSON.stringify(['subjectId','detailPath','se','ep','season','episode'].map(key=>query.get(key)||''));
}
function rememberSources(query,data){
  if(!data.success || !data.qualities?.length)return;
  const key=sourceKey(query);
  recentSources.delete(key);
  if(recentSources.size>=64)recentSources.delete(recentSources.keys().next().value);
  recentSources.set(key,{data,until:Date.now()+60000});
}
async function downloadFile(params,request,watch){
  const query=new URLSearchParams({action:'download'});
  for(const key of ['subjectId','detailPath','se','ep','season','episode']){
    const value=params.get(key);
    if(value!==null)query.set(key,value);
  }
  const quality=params.get('quality');
  if(!/^\d+$/.test(query.get('subjectId')||'') || !query.get('detailPath') || !quality)return fileError('Select a title and quality again.',400);
  let stage='download provider';
  try{
    const entry=recentSources.get(sourceKey(query));
    let data=entry && entry.until>Date.now()?entry.data:null;
    if(!data){
      const metadata=await fetch('https://api.omegatech.app/api/movie/MovieBox-pro2?'+query,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(20000)});
      if(!metadata.ok)return fileError('The download provider could not refresh this link (HTTP '+metadata.status+'). Reopen Downloads and try again later.',502);
      data=await metadata.json();
      if(data.success===false)return fileError('The download provider could not issue a fresh link for this title.',502);
      rememberSources(query,data);
    }
    stage='file host';
    const rows=[...(data.qualities||[]),...(data.availableStreams||[]),...(data.downloads||[])];
    const source=rows.find(row=>!row.vipLocked && (row.quality||row.resolution)===quality && (row.directUrl || (watch?row.streamUrl||row.url:row.downloadUrl)));
    if(!source)return fileError('This quality is currently unavailable. Select another quality.',404);
    let target=new URL(watch?source.streamUrl||source.url||source.directUrl:source.downloadUrl||source.directUrl);
    if(source.directUrl){
      const media=new URL(source.directUrl);
      if(media.protocol==='https:' && !media.username && !media.password && !media.port && /^(?:[a-z0-9-]+\.)+hakunaymatata\.com$/i.test(media.hostname)){
        target=new URL('https://api.omegatech.app/api/movie/MovieBox-pro2');
        target.search=new URLSearchParams({action:'video',url:media.href});
      }
    }
    for(let hop=0;hop<8;hop++){
      if(target.protocol!=='https:' || target.port || target.username || target.password || !/^(?:api\.omegatech\.app|mbx-core-gateway-v2\.mymovieroom\.workers\.dev|proxy\.cinemind\.name\.ng|(?:[a-z0-9-]+\.)*(?:googleapis\.com|googleusercontent\.com|googlevideo\.com|usercontent\.google\.com|hakunaymatata\.com)|drive\.google\.com)$/i.test(target.hostname))return fileError('This provider link uses a file host Setal does not currently support.',502);
      const abort=new AbortController();
      const timeout=setTimeout(()=>abort.abort(),20000);
      let file;
      try{file=await fetch(target,{method:request.method,headers:request.headers.has('Range')?{Range:request.headers.get('Range')}:{},redirect:'manual',signal:abort.signal})}finally{clearTimeout(timeout)}
      if([301,302,303,307,308].includes(file.status)&&file.headers.has('Location')){
        await file.body?.cancel();
        target=new URL(file.headers.get('Location'),target);
        continue;
      }
      const type=file.headers.get('Content-Type')||'';
      if(file.ok && /^(video\/|application\/(?:octet-stream|force-download|mp4|x-download))/.test(type)){
        const name=(query.get('detailPath')+'-'+quality).replace(/[^a-z0-9_-]/gi,'_').slice(0,160);
        const headers={'Content-Type':type,'Content-Disposition':(watch?'inline':'attachment')+'; filename="'+name+'.mp4"','Cache-Control':'no-store'};
        if(file.headers.has('Content-Length')&&!file.headers.has('Content-Encoding'))headers['Content-Length']=file.headers.get('Content-Length');
        for(const key of ['Content-Range','Accept-Ranges'])if(file.headers.has(key))headers[key]=file.headers.get(key);
        return new Response(file.body,{status:file.status,headers});
      }
      const reader=file.body?.getReader();
      let errorText='';
      if(reader){
        const decoder=new TextDecoder();
        try{while(errorText.length<8192){const {value,done}=await reader.read();if(done)break;errorText+=decoder.decode(value.subarray(0,8192),{stream:true})}}finally{await reader.cancel()}
      }
      if(/downloadQuotaExceeded|download quota.{0,60}exceeded/i.test(errorText))return fileError(quotaMessage,429);
      if(file.status===429)return fileError('The provider is rate-limiting this video (HTTP 429). Try again later.',429);
      return fileError('The file host could not provide this download. Try another quality or check back later.',502);
    }
    return fileError('The file host redirected the request too many times.',502);
  }catch(error){
    if(['AbortError','TimeoutError'].includes(error?.name))return fileError('The '+stage+' timed out. Try the download again later.',504);
    return fileError('Setal could not complete the request to the '+stage+'. Try again later.',502);
  }
}
const captionCache=new Map();
let captionCatalog;
// Stable routing across workers for the lifetime of each playback or download.
// Temporary health state is local to this worker. Never log signed request URLs.
const cineHealth=new Map();
function cineKeys(env){
  const names=[...new Set([...Object.getOwnPropertyNames(env),...Array.from({length:10},(_,i)=>'CINEBASE_API_KEY_'+(i+1))])]
    .filter(name=>/^CINEBASE_API_KEY_[1-9]\d*$/.test(name))
    .sort((a,b)=>Number(a.slice(17))-Number(b.slice(17)));
  names.unshift('CINEBASE_API_KEY');
  return [...new Set(names.map(name=>env[name]).filter(v=>typeof v==='string')
    .map(v=>v.trim()).filter(Boolean))];
}
const lastSample=new Map();
async function recordProvider(env,key,status){
  if(!env.DB)return;
  const now=Date.now(),prev=lastSample.get(key);
  if(prev?.status===status&&now-prev.at<120000)return;
  try{
    await initAuth(env.DB);
    await env.DB.prepare('INSERT INTO sc_provider_health(fingerprint,status,checked) VALUES(?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET status=excluded.status,checked=excluded.checked WHERE excluded.checked>=checked').bind(await digest(key),status,now).run();
    lastSample.set(key,{status,at:now});
  }catch{/* Monitoring must never interrupt a stream. */}
}
async function providerHealth(env){
  const {results}=await env.DB.prepare('SELECT fingerprint,status,checked FROM sc_provider_health').all();
  const labels=key=>Object.getOwnPropertyNames(env).find(k=>/^CINEBASE_API_KEY(?:_[1-9]\d*)?$/.test(k)&&typeof env[k]==='string'&&env[k].trim()===key);
  return Promise.all(cineKeys(env).map(async(key,i)=>{
    const fingerprint=await digest(key);
    const row=results.find(r=>r.fingerprint===fingerprint);
    return {name:labels(key)||'Key '+(i+1),status:row?.status,checked:row?.checked};
  }));
}
async function cineFetch(env,target,session,init,timeout){
  const keys=cineKeys(env);
  if(!keys.length)return new Response(null,{status:503});
  let hash=2166136261;
  for(const c of session)hash=Math.imul(hash^c.charCodeAt(0),16777619);
  const first=(hash>>>0)%keys.length;
  const order=keys.slice(first).concat(keys.slice(0,first));
  let status=503;
  for(const key of order){
    if(init.signal?.aborted)throw init.signal.reason;
    const health=cineHealth.get(key);
    if(health?.until>Date.now()){status=health.status;continue}
    const url=new URL(target);
    url.searchParams.set('apikey',key);
    const controller=new AbortController();
    const signal=init.signal&&AbortSignal.any?AbortSignal.any([init.signal,controller.signal]):controller.signal;
    if(init.signal&&!AbortSignal.any)init.signal.addEventListener('abort',()=>controller.abort(),{once:true});
    // Bound time to headers only. Long responses may continue uninterrupted.
    const timer=setTimeout(()=>controller.abort(),timeout);
    let res;
    try{
      res=await fetch(url,{...init,signal});
    }catch(err){
      if(init.signal?.aborted)throw err;
      status=controller.signal.aborted?504:502;
    }finally{
      clearTimeout(timer);
    }
    if(res){
      status=res.status;
      // Preserve content restrictions, account billing limits and range errors.
      if(![401,402,403,408,429,500,502,503,504].includes(status)&&!(init.video&&res.ok&&!/^(video\/|application\/(octet-stream|mp4|force-download|x-download))/i.test(res.headers.get('Content-Type')||''))){
        await recordProvider(env,key,status);
        cineHealth.delete(key);
        return res;
      }
      await res.body?.cancel().catch(()=>{});
    }
    await recordProvider(env,key,status);
    if(![402,403].includes(status))cineHealth.set(key,{status,until:Date.now()+(status===401?300000:12000)});
  }
  return new Response(null,{status});
}
async function subtitleTracks(slug,season,episode,subject,env){
  if(!subject){
    captionCatalog??=new Map(Object.values(JSON.parse(pages['/catalog.json'].body)).flat().filter(x=>x.detailPath&&x.subjectId).map(x=>[x.detailPath,String(x.subjectId)]));
    subject=captionCatalog.get(slug)||'';
  }
  const cacheKey=JSON.stringify([slug,season,episode,subject]),cached=captionCache.get(cacheKey);
  if(cached&&cached.until>Date.now())return cached.list;
  const params=new URLSearchParams({id:slug});
  if(season){params.set('season',season);params.set('episode',episode)}
  const base='https://api.globalmovie.site/proxy-api/api/';
  const feeds=[];
  if(cineKeys(env).length)feeds.push([new URL('subtitles?'+params,base),'GlobalMovie subtitles',true]);
  feeds.push([new URL((season?'tv?':'movie?')+params,base),'GlobalMovie title']);
  if(/^\d+$/.test(subject))feeds.push([new URL('https://api.omegatech.app/api/movie/MovieBox-pro2?'+new URLSearchParams({action:'download',subjectId:subject,detailPath:slug,season,episode,se:season,ep:episode})),'MovieBox subtitles']);
  let empty=false;
  const failures=[];
  for(const [url,label,keyed] of feeds){
    try{
      const init={redirect:'manual',headers:{Accept:'application/json'},signal:AbortSignal.timeout(7000)};
      const res=keyed?await cineFetch(env,url,cacheKey,init,3500):await fetch(url,init);
      if(!res.ok){failures.push(label+' returned HTTP '+res.status);continue}
      const data=await res.json();
      if(data.error||data.success===false||Number(data.statusCode)>=400){failures.push(label+' reported a provider error');continue}
      if(data.detailPath&&data.detailPath!==slug||data.season!=null&&Number(data.season)!==season||data.episode!=null&&Number(data.episode)!==episode){failures.push(label+' returned a different title or episode');continue}
      const list=[data.captions,data.subtitles,data.data?.captions,data.data?.subtitles,data.data,data].find(v=>Array.isArray(v)&&v.length)||[];
      if(!list.length){empty=true;continue}
      const tracks=list.filter(t=>typeof t?.url==='string'&&t.url.startsWith('https://')).map((t,i)=>({
        id:String(t.id??i),url:t.url,lan:t.lan||t.lang||t.language||'und',lanName:t.lanName||t.langName||t.label||t.language
      }));
      if(!tracks.length){failures.push(label+' returned no readable track URLs');continue}
      if(captionCache.size>=64)captionCache.delete(captionCache.keys().next().value);
      captionCache.set(cacheKey,{list:tracks,until:Date.now()+60000});return tracks;
    }catch(error){failures.push(label+(['AbortError','TimeoutError'].includes(error.name)?' timed out':' could not return readable track data'))}
  }
  if(empty&&!failures.length)return [];
  return fileError('Subtitle lookup: '+failures.join('. ')+(empty?'. The remaining source supplied no tracks.':'.'),502);
}

async function mediaExtras(url,env){
  const q=url.searchParams,slug=q.get('detailPath')||'',season=Number(q.get('season')),episode=Number(q.get('episode'));
  if(!/^[\w-]{1,300}$/.test(slug)||![season,episode].every(n=>Number.isSafeInteger(n)&&n>=0))return fileError('Invalid title.',400);
  const listing=url.pathname.endsWith('/season');
  try{
    if(listing){
      const u=new URL('https://api.globalmovie.site/proxy-api/api/episode-matrix');
      u.search=new URLSearchParams({id:slug,season,episode:1});
      const r=await fetch(u,{signal:AbortSignal.timeout(15000)});
      if(!r.ok)return fileError('Season provider returned HTTP '+r.status+'.',502);
      const d=await r.json();
      const info=d.seasonInfo;
      if(Number(info?.season)!==season||!Number.isSafeInteger(Number(info.maxEp))||Number(info.maxEp)<1)return fileError('Season unavailable.',404);
      return Response.json({count:Number(info.maxEp)});
    }
    const tracks=await subtitleTracks(slug,season,episode,q.get('subjectId')||'',env);
    if(tracks instanceof Response)return tracks;
    const language=q.get('language');
    if(!language&&!q.has('track'))return Response.json(tracks.map(t=>({id:String(t.id),language:t.lan==='in_id'?'id':t.lan,label:t.lanName||t.lan})));
    const track=language?tracks.find(t=>(t.lan==='in_id'?'id':t.lan)===language):tracks.find(t=>String(t.id)===q.get('track'));
    if(!track)return fileError('Subtitle unavailable.',404);
    const file=new URL(track.url);
    if(file.protocol!=='https:'||file.hostname!=='cacdn.hakunaymatata.com')return fileError('Subtitle host unavailable.',502);
    const sub=await fetch(file,{redirect:'error',signal:AbortSignal.timeout(15000)});
    if(!sub.ok)return fileError('Subtitle file host returned HTTP '+sub.status+'.',502);
    const raw=(await sub.text()).replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
    if(!raw.includes('-->'))return fileError('The subtitle file contains no timed captions.',502);
    if(language){
      const ext=raw.startsWith('WEBVTT')?'vtt':'srt';
      const name=slug+(season?'-S'+season+'E'+episode:'')+'.'+language.replace(/[^a-z0-9_-]/gi,'')+'.'+ext;
      return new Response(raw,{headers:{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="'+name+'"','Cache-Control':'private, max-age=1800'}});
    }
    const vtt=raw.startsWith('WEBVTT')?raw:'WEBVTT\n\n'+raw.replace(/^(\d+:\d{2}:\d{2}),(\d{3}) --> (\d+:\d{2}:\d{2}),(\d{3})/gm,'$1.$2 --> $3.$4');
    return new Response(vtt,{headers:{'Content-Type':'text/vtt; charset=utf-8','Cache-Control':'private, max-age=1800'}});
  }catch{return fileError('The provider could not return this information.',502)}
}

// Keep title metadata briefly in this worker only. Media and credentials are never cached here.
const cineMetadata=new Map();
async function cinebase(url,request,env){
  const q=url.searchParams, slug=q.get('detailPath')||'';
  const season=Number(q.get('season')||0),episode=Number(q.get('episode')||0);
  if(!/^[a-zA-Z0-9_-]{1,300}$/.test(slug)||![season,episode].every(v=>Number.isSafeInteger(v)&&v>=0)||Boolean(season)!==Boolean(episode))return fileError('Invalid title or episode.',400);
  const base='https://api.globalmovie.site/proxy-api/';
  try{
    const details=new URL(season?'api/tv':'api/movie',base);
    details.searchParams.set('id',slug);
    if(season){details.searchParams.set('season',season);details.searchParams.set('episode',episode)}
    const cached=cineMetadata.get(details.href);
    let data=cached?.until>Date.now()?cached.data:null;
    if(!data){
      const metadata=await fetch(details,{signal:AbortSignal.timeout(20000)});
      if(!metadata.ok)return fileError('CineBase could not load this title.',502);
      data=await metadata.json();
      if(data.error||data.detailPath&&data.detailPath!==slug)return fileError('CineBase could not resolve this title.',404);
      if(data.qualities?.length||data.best_free?.url){
        if(cineMetadata.size>=48)cineMetadata.delete(cineMetadata.keys().next().value);
        cineMetadata.set(details.href,{data,until:Date.now()+30000});
      }
    }
    const qualities=new Map(),sizesMB={};
    for(const item of [...(data.qualities||[]),data.best_free]){
      if(!item||item.vipLocked||!/^https:\/\//i.test(item.url||''))continue;
      const label=item.resolution?String(item.resolution).replace(/p$/,'')+'p':'Default';
      if(!qualities.has(label)){
        qualities.set(label,item.url);
        const size=Number(item.size_mb);
        if(Number.isFinite(size)&&size>0)sizesMB[label]=size;
      }
    }
    if(url.pathname==='/api/cinebase/options'){
      // Ask the file host for the size (one byte only) when the provider gives none.
      await Promise.all([...qualities].filter(([label,link])=>!sizesMB[label]&&/^https:\/\/([a-z0-9-]+\.)+hakunaymatata\.com\//i.test(link)).slice(0,6).map(async([label,link])=>{
        try{
          const probe=await fetch(link,{headers:{Range:'bytes=0-0'},signal:AbortSignal.timeout(4000)});
          const total=Number(probe.status===206?probe.headers.get('Content-Range')?.split('/')[1]:probe.ok&&probe.headers.get('Content-Length'));
          await probe.body?.cancel();
          if(total>1048576&&!/text|json/i.test(probe.headers.get('Content-Type')||''))sizesMB[label]=Math.round(total/104857.6)/10;
        }catch{}
      }));
      const seasons=(Array.isArray(data.available_seasons)?data.available_seasons:[])
        .map(row=>({season:Number(row.season),episodes:Number(row.maxEp)}))
        .filter(row=>Number.isSafeInteger(row.season)&&row.season>0&&Number.isSafeInteger(row.episodes)&&row.episodes>0)
        .sort((a,b)=>a.season-b.season);
      const start=Number(data.intro?.start??data.intro_start),end=Number(data.intro?.end??data.intro_end);
      const intro=start>=0&&end>start&&end-start<=600?{start,end}:undefined;
      return Response.json({qualities:[...qualities.keys()],sizesMB,seasons,intro});
    }
    const raw=qualities.get(q.get('quality'));
    if(!raw)return fileError('This quality is unavailable.',404);
    if(!cineKeys(env).length)return fileError('The media provider key is missing.',503);
    const downloading=url.pathname.endsWith('/download');
    const target=new URL(downloading?'dl':'stream',base);
    target.searchParams.set('url',raw);target.searchParams.set('dp',slug);
    if(downloading)target.searchParams.set('name',slug+'.mp4');
    const headers=new Headers();
    for(const name of ['Range','If-Range'])if(request.headers.has(name))headers.set(name,request.headers.get(name));
    const session=q.get('attempt')?.slice(0,64)||JSON.stringify([slug,season,episode,q.get('quality'),downloading]);
    const media=await cineFetch(env,target,session,{method:request.method,headers,signal:request.signal,redirect:'follow',video:true},15000);
    if(!media.ok||! /^(video\/|application\/(octet-stream|mp4|force-download|x-download))/i.test(media.headers.get('Content-Type')||'')){
      await media.body?.cancel();
      cineMetadata.delete(details.href);
      return fileError(media.status===402?'CineBase streaming credit is exhausted.':media.status===401||media.status===403?'CineBase denied access to this file.':'CineBase could not deliver this video.',media.ok?502:media.status);
    }
    const out=new Headers({'Cache-Control':'private, no-store','Content-Type':'video/mp4','Content-Disposition':downloading?'attachment; filename="'+slug+(season?'-S'+season+'E'+episode:'')+'.mp4"':'inline'});
    for(const k of ['Content-Length','Content-Range','Accept-Ranges','ETag','Last-Modified'])if(media.headers.has(k))out.set(k,media.headers.get(k));
    return new Response(media.body,{status:media.status,headers:out});
  }catch{return fileError('CineBase is temporarily unavailable.',502)}
}

const sessionCookie='__Host-sc-session';
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const randomToken=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const digest=async text=>hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
function cookieValue(request,key){return (request.headers.get('Cookie')||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(key+'='))?.slice(key.length+1)||''}
function cookie(key,value,age){return key+'='+value+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age}
let authSchema;
async function initAuth(db){
  if(!authSchema)authSchema=db.batch([
    'CREATE TABLE IF NOT EXISTS sc_provider_health(fingerprint TEXT PRIMARY KEY,status INTEGER,checked INTEGER)',
    'CREATE TABLE IF NOT EXISTS sc_login_accounts (id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT NOT NULL,method TEXT NOT NULL,login TEXT NOT NULL,salt TEXT,hash TEXT,UNIQUE(method,login))',
    'CREATE TABLE IF NOT EXISTS sc_disabled(account TEXT PRIMARY KEY,changed_by TEXT,changed_at INTEGER)',
    "CREATE TABLE IF NOT EXISTS sc_memberships (account TEXT PRIMARY KEY,plan TEXT NOT NULL CHECK(plan IN ('Free','Pro')),changed_by TEXT NOT NULL,changed_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS sc_notices (account TEXT NOT NULL,kind TEXT NOT NULL,seen INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account,kind))",
    "CREATE TRIGGER IF NOT EXISTS sc_welcome AFTER INSERT ON sc_login_accounts BEGIN INSERT OR IGNORE INTO sc_notices(account,kind) VALUES(NEW.id,'welcome'); END",
    'CREATE TABLE IF NOT EXISTS sc_taste(owner TEXT PRIMARY KEY,genres TEXT)',
    'CREATE TABLE IF NOT EXISTS sc_resume_alert(owner TEXT,film TEXT,slot INTEGER,PRIMARY KEY(owner,film))',
    'CREATE TABLE IF NOT EXISTS sc_picks(owner TEXT,slot INTEGER,film TEXT,title TEXT,PRIMARY KEY(owner,slot),UNIQUE(owner,title))',
    'CREATE TABLE IF NOT EXISTS sc_release_read(owner TEXT PRIMARY KEY,latest INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sc_vapid(id INTEGER PRIMARY KEY,pub TEXT,secret TEXT)',
    'CREATE TABLE IF NOT EXISTS sc_push(endpoint TEXT PRIMARY KEY,origin TEXT,owner TEXT,sent INTEGER,retry INTEGER)',
    'CREATE INDEX IF NOT EXISTS sc_push_pending ON sc_push(origin,sent,retry)',
    'CREATE TABLE IF NOT EXISTS sc_pin(owner TEXT PRIMARY KEY,salt TEXT,hash TEXT)',
    'CREATE TABLE IF NOT EXISTS sc_pin_access(owner TEXT,token TEXT,expires INTEGER,PRIMARY KEY(owner,token))',
    'CREATE TABLE IF NOT EXISTS sc_follow(owner TEXT,slug TEXT,title TEXT,latest INTEGER DEFAULT 0,checked INTEGER DEFAULT 0,unread INTEGER DEFAULT 0,announced INTEGER DEFAULT 0,PRIMARY KEY(owner,slug))',
    'CREATE TABLE IF NOT EXISTS sc_presence (tab TEXT PRIMARY KEY,account TEXT,seen INTEGER NOT NULL)',
    'CREATE INDEX IF NOT EXISTS sc_presence_seen ON sc_presence(seen)',
    'CREATE TABLE IF NOT EXISTS sc_login_sessions (token TEXT PRIMARY KEY,owner TEXT NOT NULL,expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sc_legacy_claims (token TEXT PRIMARY KEY,owner TEXT NOT NULL,email TEXT NOT NULL,expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sc_owner_links (account TEXT PRIMARY KEY,owner TEXT UNIQUE NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sc_signin_links (digest TEXT PRIMARY KEY,account TEXT NOT NULL,expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sc_login_attempts (bucket TEXT PRIMARY KEY,n INTEGER NOT NULL,expires INTEGER NOT NULL)'
  ].map(sql=>db.prepare(sql))).catch(e=>{authSchema=null;throw e});
  await authSchema;
}
function sessionToken(request){
  return request.headers.get('X-SCinema-Session')||cookieValue(request,sessionCookie);
}
async function sessionIdentity(request,env){
  const token=sessionToken(request);
  if(!/^[a-f0-9]{64}$/.test(token))return null;
  await initAuth(env.DB);
  return env.DB.prepare('SELECT COALESCE(l.owner,a.id) AS id,a.id AS accountId,a.email,a.name,a.method FROM sc_login_sessions s JOIN sc_login_accounts a ON a.id=s.owner LEFT JOIN sc_owner_links l ON l.account=a.id WHERE s.token=? AND s.expires>? AND NOT EXISTS(SELECT 1 FROM sc_disabled WHERE account=a.id)').bind(await digest(token),Date.now()).first();
}
async function passwordHash(password,salt){
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',iterations:100000,salt:new TextEncoder().encode(salt)},key,256));
}
function authJson(data,status=200){return Response.json(data,{status,headers:{'Cache-Control':'no-store'}})}
async function issueSession(request,db,account){
  if(await db.prepare('SELECT 1 FROM sc_disabled WHERE account=?').bind(account.id).first())return authJson({error:'This account has been disabled. Contact support.'},403);
  const token=randomToken(),now=Date.now(),age=30*86400;
  await db.batch([db.prepare('DELETE FROM sc_login_sessions WHERE expires<=? OR token=?').bind(now,await digest(sessionToken(request))),db.prepare('INSERT INTO sc_login_sessions VALUES(?,?,?)').bind(await digest(token),account.id,now+age*1000)]);
  const proof=cookieValue(request,'__Host-sc-claim');
  if(proof){
    const key=await digest(proof);
    await db.batch([db.prepare('INSERT OR IGNORE INTO sc_owner_links(account,owner) SELECT a.id,c.owner FROM sc_login_accounts a JOIN sc_legacy_claims c ON lower(a.email)=lower(c.email) WHERE a.id=? AND c.token=? AND c.expires>?').bind(account.id,key,now),db.prepare('DELETE FROM sc_legacy_claims WHERE token=? OR expires<=?').bind(key,now)]);
  }
  const tab=request.method==='POST'&&request.headers.get('X-SCinema-Client')==='tab';
  const res=authJson(tab?{ok:true,tabSession:token}:{ok:true});res.headers.append('Set-Cookie',cookie(sessionCookie,token,age));return res;
}
// Signup budgets are separate from password login. Only trust the edge address.
function signupAddress(request){
  const ip=request.headers.get('CF-Connecting-IP')||'';
  if(!ip.includes(':'))return ip;
  const [left,right='']=ip.split('::');
  const parts=v=>v?v.split(':'):[];
  const a=parts(left),b=parts(right);
  return [...a,...Array(Math.max(0,8-a.length-b.length)).fill('0'),...b].slice(0,4).map(n=>parseInt(n,16).toString(16)).join(':');
}
async function signupBudget(db,ip,phase,limit,period){
  const now=Date.now(),bucket='signup:'+phase+':'+await digest(ip||'shared');
  const row=await db.prepare('INSERT INTO sc_login_attempts VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=CASE WHEN expires<=? THEN 1 ELSE n+1 END, expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING n,expires').bind(bucket,now+period,now,now).first();
  if(row.n===1)await db.prepare('DELETE FROM sc_login_attempts WHERE expires<=?').bind(now).run();
  if(row.n<=(ip?limit:limit*20))return null;
  const seconds=Math.max(1,Math.ceil((row.expires-now)/1000));
  const res=authJson({error:'Too many signup attempts. Try again in '+Math.ceil(seconds/60)+' min.'},429);
  res.headers.set('Retry-After',String(seconds));
  return res;
}
async function signupCheck(db,request,email,body,issue){
  const ip=signupAddress(request);
  const blocked=await signupBudget(db,ip,'checks',24,600000);
  if(blocked)return blocked;
  const denied=()=>authJson({error:'Signup check failed or expired. Please try again.'},403);
  if(body.website!=='')return denied();
  const challenge=issue?randomToken():body.challenge;
  if(typeof challenge!=='string'||!/^[a-f0-9]{64}$/.test(challenge))return denied();
  const bucket='proof:'+await digest(JSON.stringify([challenge,ip,email]));
  if(issue){
    await db.prepare('INSERT INTO sc_login_attempts VALUES(?,0,?)').bind(bucket,Date.now()+120000).run();
    return authJson({challenge});
  }
  if(!Number.isSafeInteger(body.nonce)||body.nonce<0||!(await digest(challenge+':'+body.nonce)).startsWith('000'))return denied();
  // Atomic consumption prevents duplicate submissions from reusing a proof.
  const used=await db.prepare('DELETE FROM sc_login_attempts WHERE bucket=? AND expires>? RETURNING n').bind(bucket,Date.now()).first();
  if(!used)return denied();
  return signupBudget(db,ip,'create',5,3600000);
}
async function authRoute(request,env,path){
  const url=new URL(request.url),db=env.DB;
  try{
    if(path==='options'&&request.method==='GET')return authJson({google:!!(env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET)});
    await initAuth(db);
    if(path==='google'&&request.method==='GET'){
      if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)return new Response('Google sign-in is awaiting setup. Return to SCinema to sign in with email.',{status:503});
      const state=randomToken(),target=new URL('https://accounts.google.com/o/oauth2/v2/auth');
      target.search=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,response_type:'code',scope:'openid email profile',redirect_uri:url.origin+'/api/auth/google/callback',state,prompt:'select_account'}).toString();
      return new Response(null,{status:302,headers:{Location:target.href,'Cache-Control':'no-store','Set-Cookie':cookie('__Host-sc-oauth',state,600)}});
    }
    if(path==='google/callback'&&request.method==='GET'){
      const state=cookieValue(request,'__Host-sc-oauth'),back=(ok)=>new Response(null,{status:303,headers:{Location:url.origin+(ok?'/#profile':'/?signin=failed#profile'),'Cache-Control':'no-store','Set-Cookie':cookie('__Host-sc-oauth','',0)}});
      if(!state||state!==url.searchParams.get('state')||!url.searchParams.get('code'))return back(false);
      const exchange=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,grant_type:'authorization_code',code:url.searchParams.get('code'),redirect_uri:url.origin+'/api/auth/google/callback'})});
      if(!exchange.ok)return back(false);
      const token=await exchange.json(),info=await fetch('https://openidconnect.googleapis.com/v1/userinfo',{headers:{Authorization:'Bearer '+token.access_token}});
      if(!info.ok)return back(false);
      const user=await info.json();
      if(!user.sub||!user.email||user.email_verified!==true)return back(false);
      const known=await db.prepare("SELECT id FROM sc_login_accounts WHERE method='google' AND login=?").bind(user.sub).first();
      if(!known&&await signupBudget(db,signupAddress(request),'create',5,3600000))return back(false);
      await db.prepare("INSERT INTO sc_login_accounts(id,name,email,method,login) VALUES(?,?,?,'google',?) ON CONFLICT(method,login) DO UPDATE SET name=excluded.name,email=excluded.email").bind(crypto.randomUUID(),String(user.name||user.email).slice(0,80),user.email,user.sub).run();
      const account=await db.prepare("SELECT id FROM sc_login_accounts WHERE method='google' AND login=?").bind(user.sub).first();
      const session=await issueSession(request,db,account),res=back(true);if(!session.ok)return back(false);res.headers.append('Set-Cookie',session.headers.get('Set-Cookie'));return res;
    }
    if(request.method!=='POST'||request.headers.get('Origin')!==url.origin)return authJson({},403);
    if(path==='logout'){
      await db.prepare('DELETE FROM sc_login_sessions WHERE token=?').bind(await digest(sessionToken(request))).run();
      const res=authJson({ok:true});res.headers.append('Set-Cookie',cookie(sessionCookie,'',0));return res;
    }
    if(path==='find'){
      const text=await request.text();if(text.length>1024)return authJson({},413);
      const {email}=JSON.parse(text),identity=await sessionIdentity(request,env);
      if(typeof email!=='string'||email.length>254)return authJson({},400);
      const address=email.trim().toLowerCase();
      if(identity&&identity.email.toLowerCase()===address)return authJson({canContinue:true});
      if(!env.RESEND_API_KEY||!env.SIGNIN_EMAIL_FROM)return authJson({canContinue:false});
      const now=Date.now();
      const bucket='mail-'+await digest((request.headers.get('CF-Connecting-IP')||'shared')+'|'+Math.floor(now/600000));
      const throttle=await db.prepare('INSERT INTO sc_login_attempts VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=n+1 RETURNING n').bind(bucket,now+600000).first();
      if(throttle.n>10)return authJson({error:'Please wait before requesting another sign-in link.'},429);
      const user=await db.prepare("SELECT id FROM sc_login_accounts WHERE lower(email)=? ORDER BY (method='google') DESC LIMIT 1").bind(address).first();
      if(user){
        const token=randomToken(),key=await digest(token);
        await db.batch([db.prepare('DELETE FROM sc_signin_links WHERE expires<=? OR account=?').bind(now,user.id),db.prepare('INSERT INTO sc_signin_links VALUES(?,?,?)').bind(key,user.id,now+600000)]);
        const result=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:env.SIGNIN_EMAIL_FROM,to:[address],subject:'Your SCinema sign-in link',text:'Open this link within 10 minutes to sign in to SCinema. If you did not request it, you can ignore this email.\n\n'+url.origin+'/#email-signin/'+token})});
        if(!result.ok)await db.prepare('DELETE FROM sc_signin_links WHERE digest=?').bind(key).run();
      }
      return authJson({canContinue:false,emailLink:true});
    }
    if(path==='redeem'){
      const raw=await request.text();if(raw.length>200)return authJson({},400);
      const {token}=JSON.parse(raw);
      if(typeof token!=='string'||!/^[0-9a-f]{64}$/.test(token))return authJson({},400);
      const link=await db.prepare('DELETE FROM sc_signin_links WHERE digest=? AND expires>? RETURNING account').bind(await digest(token),Date.now()).first();
      if(!link)return authJson({error:'This link has expired or was already used. Request another link.'},401);
      return issueSession(request,db,{id:link.account});
    }
    if(!['register','signup-check','login'].includes(path))return authJson({},404);
    if(path==='login'){
      const now=Date.now(),bucket=await digest((request.headers.get('CF-Connecting-IP')||'shared')+'|'+Math.floor(now/600000));
      const attempts=await db.prepare('INSERT INTO sc_login_attempts VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=n+1 RETURNING n').bind(bucket,now+600000).first();
      if(attempts.n===1)await db.prepare('DELETE FROM sc_login_attempts WHERE expires<?').bind(now).run();
      if(attempts.n>40)return authJson({error:'Too many attempts. Try again in ten minutes.'},429);
    }
    const raw=await request.text();if(raw.length>2000)return authJson({},413);
    let body;try{body=JSON.parse(raw)}catch{return authJson({},400)}
    if(!body||typeof body!=='object')return authJson({},400);
    const email=String(body.email||'').trim().toLowerCase(),name=String(body.name||'').trim(),password=body.password;
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return authJson({error:'Enter a valid email.'},400);
    if(path==='signup-check')return await signupCheck(db,request,email,body,true);
    if(typeof password!=='string'||!password.length||password.length>256)return authJson({error:'Enter a valid email and password.'},400);
    if(path==='register'){
      if(!name||name.length>80||password.length<12)return authJson({error:'Enter a name and a password of at least 12 characters.'},400);
      const blocked=await signupCheck(db,request,email,body,false);
      if(blocked)return blocked;
      const salt=randomToken(),id=crypto.randomUUID(),hash=await passwordHash(password,salt);
      const result=await db.prepare("INSERT INTO sc_login_accounts VALUES(?,?,?,'password',?,?,?) ON CONFLICT(method,login) DO NOTHING").bind(id,name,email,email,salt,hash).run();
      if(!result.meta.changes)return authJson({error:'Could not create this account. Try signing in.'},409);
      return issueSession(request,db,{id});
    }
    const account=await db.prepare("SELECT * FROM sc_login_accounts WHERE method='password' AND login=?").bind(email).first();
    const hash=await passwordHash(password,account?.salt||'missing-account');
    if(!account||hash!==account.hash)return authJson({error:'Email or password is incorrect.'},401);
    return issueSession(request,db,account);
  }catch{return authJson({error:'Sign-in is temporarily unavailable. Please try again.'},503)}
}

function isManager(identity,env){
  // Email admins must sign in with Google: password sign-up does not prove who owns an address.
  const admins=['divineagbonkhina@gmail.com','agbonkhinadivine@gmail.com'];
  return !!identity?.accountId&&(identity.accountId===env.SETAL_MANAGER_ACCOUNT_ID||(identity.method==='google'&&admins.includes(String(identity.email).toLowerCase())));
}
async function accountSupport(request,env,url){
  const user=await sessionIdentity(request,env);
  if(!user)return authJson({error:'Sign in to continue.'},401);
  const db=env.DB;
  const post=request.method==='POST';
  if(post&&(request.headers.get('Origin')!==url.origin||!request.headers.get('Content-Type')?.startsWith('application/json')))return authJson({},403);
  if(url.pathname==='/api/notifications'&&post){
    await db.prepare('UPDATE sc_notices SET seen=1 WHERE account=?').bind(user.accountId).run();
    return authJson({ok:true});
  }
  if(url.pathname!=='/api/manage'||!isManager(user,env))return authJson({},403);
  if(request.method==='GET'&&url.searchParams.has('health'))return authJson({keys:await providerHealth(env)});
  if(request.method==='GET'){
    const query=(url.searchParams.get('q')||url.searchParams.get('email')||'').trim();
    const after=url.searchParams.get('after')||'';
    const [totals,rows]=await db.batch([
      db.prepare('SELECT (SELECT COUNT(*) FROM sc_login_accounts) AS registered, COUNT(DISTINCT account) AS active,COUNT(CASE WHEN account IS NULL THEN 1 END) AS guests FROM sc_presence WHERE seen>=?').bind(Date.now()-300000),
      db.prepare("SELECT a.id,a.email,a.name,a.method,d.account IS NOT NULL AS disabled,COALESCE(m.plan,'Free') AS plan FROM sc_login_accounts a LEFT JOIN sc_memberships m ON m.account=a.id LEFT JOIN sc_disabled d ON d.account=a.id WHERE a.id>? AND (?='' OR a.id=? COLLATE NOCASE OR a.email=? COLLATE NOCASE) ORDER BY a.id LIMIT 26").bind(after,query,query,query)
    ]);
    const accounts=rows.results.slice(0,25);
    return authJson({accounts,totals:totals.results[0],next:rows.results.length>25?accounts[24].id:null});
  }
  if(!post)return authJson({},405);
  const input=await request.json().catch(()=>null);
  if(typeof input?.account==='string'&&typeof input.disabled==='boolean'){
    const id=input.account;
    if(id===user.accountId)return authJson({error:'You cannot disable your own manager account.'},403);
    if(!await db.prepare('SELECT 1 FROM sc_login_accounts WHERE id=?').bind(id).first())return authJson({error:'Account not found.'},404);
    if(input.disabled){
      await db.batch([
        db.prepare('INSERT OR REPLACE INTO sc_disabled VALUES(?,?,?)').bind(id,user.accountId,Date.now()),
        db.prepare('DELETE FROM sc_login_sessions WHERE owner=?').bind(id),
        db.prepare('DELETE FROM sc_signin_links WHERE account=?').bind(id),
        db.prepare('DELETE FROM sc_presence WHERE account=?').bind(id)
      ]);
    }else await db.prepare('DELETE FROM sc_disabled WHERE account=?').bind(id).run();
    return authJson({ok:true,disabled:input.disabled});
  }
  if(!input||typeof input.account!=='string'||!['Free','Pro'].includes(input.plan))return authJson({error:'Choose an account and plan.'},400);
  const result=await db.prepare('INSERT INTO sc_memberships(account,plan,changed_by,changed_at) SELECT id,?,?,? FROM sc_login_accounts WHERE id=? ON CONFLICT(account) DO UPDATE SET plan=excluded.plan,changed_by=excluded.changed_by,changed_at=excluded.changed_at').bind(input.plan,user.accountId,Date.now(),input.account).run();
  return authJson({ok:!!result.meta.changes},result.meta.changes?200:404);
}
// Only individually selected catalog entries are eligible for Kids.
const kidsTitleIds=new Set([
  '7560929242381797904', // Zootopia 2
  '4133967316415663152', // GOAT
  '5018341308788787888', // Ron's Gone Wrong
  '8932844263369493208', // Sonic the Hedgehog 3
  '6415467904841960144'  // Our Universe
]);
let kidsCatalog;
function kidsTitles(){
  if(!kidsCatalog){
    const catalog=JSON.parse(pages['/catalog.json'].body);
    const rows=Object.values(catalog).flat();
    kidsCatalog=new Map(rows.filter(x=>kidsTitleIds.has(String(x.subjectId))).map(x=>[String(x.subjectId),x]));
    for(const x of catalog.kidsClassics||[])kidsCatalog.set(x.catalogKey,x);
  }
  return kidsCatalog;
}
function kidsSeries(slug){
  return [...kidsTitles().values()].some(x=>x.detailPath===slug && Number(x.subjectType)===2);
}
async function profileFeatures(request,env,owner,profileId,active){
  const db=env.DB, url=new URL(request.url);
  const lock=await db.prepare('SELECT salt,hash FROM sc_pin WHERE owner=?').bind(owner).first();
  active.locked=Boolean(lock);
  const post=request.method==='POST';
  if(post && request.headers.get('Origin')!==url.origin)return authJson({},403);
  const action=url.searchParams.get('action');
  const grant=request.headers.get('X-Profile-Key')||'';
  const credential=await digest(sessionToken(request)+'/'+grant);
  if(action==='unlock' && post && lock){
    const body=await request.json();
    if(!/^\d{4,8}$/.test(String(body.pin||'')))return authJson({error:'Enter a 4–8 digit PIN.'},400);
    const bucket='pin:'+owner,now=Date.now();
    const count=await db.prepare('INSERT INTO sc_login_attempts VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=CASE WHEN expires<=? THEN 1 ELSE n+1 END,expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING n').bind(bucket,now+300000,now,now).first();
    if(count.n>8)return authJson({error:'Too many attempts. Try again in five minutes.'},429);
    if(await passwordHash(body.pin,lock.salt)!==lock.hash)return authJson({error:'Incorrect PIN.'},403);
    const token=randomToken();
    await db.batch([db.prepare('DELETE FROM sc_login_attempts WHERE bucket=?').bind(bucket),db.prepare('DELETE FROM sc_pin_access WHERE expires<=?').bind(now),db.prepare('INSERT INTO sc_pin_access VALUES(?,?,?)').bind(owner,await digest(sessionToken(request)+'/'+token),now+12*3600000)]);
    return authJson({token});
  }
  if(lock && (!grant || !await db.prepare('SELECT 1 FROM sc_pin_access WHERE owner=? AND token=? AND expires>?').bind(owner,credential,Date.now()).first())){
    const profiles=(await db.prepare('SELECT id,name FROM cinema_profiles WHERE account=?').bind(active.account).all()).results;
    return authJson({error:'Profile PIN required',name:active.name,profiles},423);
  }
  if(!action)return null;
  if(!post)return authJson({},405);
  const body=await request.json();
  if(action==='picks')return authJson(active.isKids?{picks:[]}:await recommendations(db,owner));
  if(action==='taste'&&!active.isKids){
    if(!Array.isArray(body.genres)||body.genres.length>20||body.genres.some(g=>typeof g!=='string'||!/^[-a-zA-Z ]{1,30}$/.test(g)))return authJson({},400);
    await db.prepare('INSERT OR REPLACE INTO sc_taste VALUES(?,?)').bind(owner,JSON.stringify([...new Set(body.genres)])).run();
    return authJson(await recommendations(db,owner));
  }
  if(action==='release-seen'){
    const latest=Number(body.latest);
    if(!Number.isSafeInteger(latest)||latest<1||latest>Date.now())return authJson({},400);
    await db.prepare('INSERT INTO sc_release_read VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET latest=max(latest,excluded.latest)').bind(owner,latest).run();
    return authJson({ok:true});
  }
  if(action==='release-key'&&!active.isKids)return authJson({publicKey:(await pushKeys(db)).pub});
  if(action==='release-unsubscribe'){
    if(!pushTarget(body.endpoint))return authJson({},400);
    await db.prepare('DELETE FROM sc_push WHERE owner=? AND endpoint=?').bind(owner,body.endpoint).run();
    return authJson({ok:true});
  }
  if(action==='release-subscribe'&&!active.isKids){
    if(!pushTarget(body.endpoint))return authJson({},400);
    const count=await db.prepare('SELECT count(*) AS n FROM sc_push WHERE owner=?').bind(owner).first();
    if(count.n>=12)return authJson({},429);
    await db.prepare('INSERT OR REPLACE INTO sc_push VALUES(?,?,?,?,0)').bind(body.endpoint,url.origin,owner,dispatchSlot(Date.now())).run();
    return authJson({ok:true});
  }
  if(action==='pin'){
    if(lock && (typeof body.old!=='string'||await passwordHash(body.old,lock.salt)!==lock.hash))return authJson({error:'Current PIN is incorrect.'},403);
    if(typeof body.pin!=='string'||(body.pin && !/^\d{4,8}$/.test(body.pin)))return authJson({error:'Choose a 4–8 digit PIN.'},400);
    const salt=randomToken();
    await db.batch([db.prepare('DELETE FROM sc_pin_access WHERE owner=?').bind(owner),body.pin?db.prepare('INSERT OR REPLACE INTO sc_pin VALUES(?,?,?)').bind(owner,salt,await passwordHash(body.pin,salt)):db.prepare('DELETE FROM sc_pin WHERE owner=?').bind(owner)]);
    return authJson({ok:true});
  }
  if(action==='follow'){
    if(typeof body.slug!=='string'||!/^[-\w]{1,300}$/.test(body.slug)||typeof body.title!=='string'||!body.title.trim())return authJson({},400);
    if(active.isKids && body.enabled && !kidsSeries(body.slug))return authJson({},403);
    if(body.enabled)await db.prepare('INSERT OR IGNORE INTO sc_follow(owner,slug,title) VALUES(?,?,?)').bind(owner,body.slug,body.title.slice(0,250)).run();
    else await db.prepare('DELETE FROM sc_follow WHERE owner=? AND slug=?').bind(owner,body.slug).run();
    return authJson({ok:true});
  }
  if(action==='seen'){
    await db.prepare('UPDATE sc_follow SET unread=0 WHERE owner=? AND slug=? AND latest=?').bind(owner,body.slug,body.latest).run();
    return authJson({ok:true});
  }
  if(action==='episodes'){
    const row=await db.prepare('UPDATE sc_follow SET checked=? WHERE owner=? AND slug=(SELECT slug FROM sc_follow WHERE owner=? AND checked<? ORDER BY checked LIMIT 1) RETURNING slug').bind(Date.now(),owner,owner,Date.now()-1800000).first();
    if(row){
      const feed=new URL('/api/cinebase/options',url);feed.search=new URLSearchParams({detailPath:row.slug,season:1,episode:1});
      const response=await cinebase(feed,request,env);
      if(response.ok){
        const latest=(await response.json()).seasons.at(-1);
        if(latest && latest.episodes<100000){
          const value=latest.season*100000+latest.episodes;
          await db.prepare('UPDATE sc_follow SET unread=CASE WHEN latest>0 THEN 1 ELSE unread END,announced=CASE WHEN latest>0 THEN 1 ELSE announced END,latest=? WHERE owner=? AND slug=? AND latest<?').bind(value,owner,row.slug,value).run();
        }
      }
    }
    return authJson({follows:(await db.prepare('SELECT slug,title,latest,unread,announced FROM sc_follow WHERE owner=?').bind(owner).all()).results.filter(row=>!active.isKids||kidsSeries(row.slug))});
  }
  return authJson({},400);
}

async function viewerLibrary(request,env){
  const identity=await sessionIdentity(request,env);
  const account=identity?.id;
  const reply=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'private, no-store'}});
  if(!account){
    const res=reply({signedIn:false},401);
    const old=request.headers.get('oai-authenticated-user-id'),email=request.headers.get('oai-authenticated-user-email');
    if(request.method==='GET'&&old&&email&&!cookieValue(request,'__Host-sc-claim')){
      await initAuth(env.DB);const proof=randomToken();
      await env.DB.prepare('INSERT INTO sc_legacy_claims VALUES(?,?,?,?)').bind(await digest(proof),old,email,Date.now()+600000).run();
      res.headers.append('Set-Cookie',cookie('__Host-sc-claim',proof,600));
    }
    return res;
  }
  try{
    const profileId=new URL(request.url).searchParams.get('profile')||'main';
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS cinema_profiles(account TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, avatar TEXT NOT NULL, PRIMARY KEY(account,id))').run();
    await env.DB.batch([
      env.DB.prepare('CREATE TABLE IF NOT EXISTS cinema_kids_profile(account TEXT PRIMARY KEY,id TEXT NOT NULL)'),
      env.DB.prepare("INSERT OR IGNORE INTO cinema_profiles VALUES(?,'main','My profile','crimson')").bind(account),
      env.DB.prepare("INSERT OR IGNORE INTO cinema_kids_profile SELECT ?,coalesce((SELECT id FROM cinema_profiles WHERE account=? AND id!='main' AND lower(trim(name))='kids' ORDER BY rowid LIMIT 1),'kids')").bind(account,account),
      env.DB.prepare("INSERT OR IGNORE INTO cinema_profiles SELECT account,id,'Kids','kids' FROM cinema_kids_profile WHERE account=?").bind(account),
      env.DB.prepare("UPDATE cinema_profiles SET avatar='kids' WHERE account=? AND id=(SELECT id FROM cinema_kids_profile WHERE account=?) AND avatar!='kids'").bind(account,account),
      env.DB.prepare("UPDATE cinema_profiles SET avatar='crimson' WHERE account=? AND id!=(SELECT id FROM cinema_kids_profile WHERE account=?) AND avatar NOT IN ('crimson','turquoise','periwinkle','gold','emerald')").bind(account,account)
    ]);
    const active=await env.DB.prepare('SELECT p.*,EXISTS(SELECT 1 FROM cinema_kids_profile k WHERE k.account=p.account AND k.id=p.id) AS isKids FROM cinema_profiles p WHERE account=? AND id=?').bind(account,profileId).first();
    if(!active)return reply({error:'Profile no longer available.'},404);
    const owner=profileId==='main'?account:JSON.stringify(['cinema-profile',account,profileId]);
    const feature=await profileFeatures(request,env,owner,profileId,active);
    if(feature)return feature;
    delete active.account;
    if(request.method==='GET'){
      const follows=(await env.DB.prepare('SELECT slug,title,latest,unread,announced FROM sc_follow WHERE owner=?').bind(owner).all()).results;
      const {results}=await env.DB.prepare('SELECT kind,item,season,episode FROM viewer_library WHERE owner=? ORDER BY updated_at DESC').bind(owner).all();
      const profile=await env.DB.prepare('SELECT photo FROM viewer_profile WHERE owner=?').bind(owner).first();
      const profiles=await env.DB.prepare("SELECT id,name,avatar FROM cinema_profiles WHERE account=? ORDER BY (id='main') DESC,rowid").bind(account).all();
      const membership=await env.DB.prepare('SELECT plan FROM sc_memberships WHERE account=?').bind(identity.accountId).first();
      const personal=active.isKids?{picks:[]}:await recommendations(env.DB,owner);
      const releaseSeen=(await env.DB.prepare('SELECT latest FROM sc_release_read WHERE owner=?').bind(owner).first())?.latest||0;
      const notices=await env.DB.prepare('SELECT kind,seen FROM sc_notices WHERE account=?').bind(identity.accountId).all();
      return reply({signedIn:true,...personal,releaseSeen,accountId:identity.accountId,kidsTitles:active.isKids?[...kidsTitles().keys()]:undefined,canManage:!active.isKids&&isManager(identity,env),plan:membership?.plan||'Free',notices:notices.results,follows:follows.filter(row=>!active.isKids||kidsSeries(row.slug)),active,profiles:profiles.results,photo:profile?.photo||null,email:identity.email,name:identity.name,entries:results.map(row=>({...row,item:JSON.parse(row.item)})).filter(row=>!active.isKids||kidsTitles().has(String(row.item.catalogKey||row.item.subjectId)))});
    }
    if(request.method!=='POST')return reply({},405);
    if(request.headers.get('Origin')!==new URL(request.url).origin)return reply({},403);
    const raw=await request.text();
    if(raw.length>90000)return reply({},413);
    const {kind,item,remove,photo,season=0,episode=0}=JSON.parse(raw);
    if(['createProfile','editProfile','deleteProfile'].includes(kind)){
      const {name,avatar}=JSON.parse(raw);
      if(kind==='deleteProfile'){
        if(active.isKids)return reply({error:'Keep the Kids profile for this account.'},400);
        if(profileId==='main')return reply({error:'Keep the main profile for this account.'},400);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM cinema_profiles WHERE account=? AND id=?').bind(account,profileId),
          env.DB.prepare('DELETE FROM sc_pin WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_pin_access WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_follow WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_push WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_taste WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_resume_alert WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM sc_picks WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM viewer_library WHERE owner=?').bind(owner),
          env.DB.prepare('DELETE FROM viewer_profile WHERE owner=?').bind(owner)
        ]);
        return reply({id:'main'});
      }
      if(typeof name!=='string'||!name.trim()||name.trim().length>40||!(kind==='editProfile'&&active.isKids?avatar==='kids':['crimson','turquoise','periwinkle','gold','emerald'].includes(avatar)))return reply({error:'Choose a name and avatar.'},400);
      if(kind==='createProfile'){
        const id=crypto.randomUUID();
        // One statement, so two requests at once cannot pass the limit.
        const added=await env.DB.prepare('INSERT INTO cinema_profiles(account,id,name,avatar) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM cinema_profiles WHERE account=?)<5').bind(account,id,name.trim(),avatar,account).run();
        if(!added.meta.changes)return reply({error:'You can have up to 5 profiles.'},409);
        return reply({id});
      }
      const updates=[env.DB.prepare('UPDATE cinema_profiles SET name=?,avatar=? WHERE account=? AND id=?').bind(name.trim(),avatar,account,profileId)];
      if(JSON.parse(raw).useAvatar)updates.push(env.DB.prepare('DELETE FROM viewer_profile WHERE owner=?').bind(owner));
      await env.DB.batch(updates);
      return reply({id:profileId});
    }
    if(kind==='photo'){
      if(active.isKids)return reply({error:'Kids uses the orange mask.'},400);
      if(typeof photo!=='string'||!/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo))return reply({},400);
      await env.DB.prepare('INSERT INTO viewer_profile(owner,photo) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET photo=excluded.photo').bind(owner,photo).run();
      return reply({ok:true});
    }
    if(raw.length>24000)return reply({},413);
    const key=item?.catalogKey||item?.subjectId;
    if(active.isKids && !kidsTitles().has(String(key)))return reply({error:'This title is outside the Kids catalog.'},403);
    if(kind==='resumeVisibility'){
      if(typeof key!=='string'||!key||key.length>256||typeof remove!=='boolean')return reply({},400);
      await env.DB.prepare("UPDATE viewer_library SET item=json_set(item,'$.resumeHidden',?) WHERE owner=? AND kind='watched' AND title_id=?").bind(remove?1:0,owner,key).run();
      return reply({ok:true});
    }
    if(!['saved','watched','downloaded'].includes(kind)||typeof key!=='string'||key.length>256||!key||typeof item.title!=='string'||![season,episode].every(n=>Number.isSafeInteger(n)&&n>=0)||(kind==='saved'&&(season||episode)))return reply({},400);
    if(kind==='watched')item.market=request.cf?.country||request.headers.get('cf-ipcountry')||'';
    if(remove)await env.DB.prepare('DELETE FROM viewer_library WHERE owner=? AND kind=? AND title_id=? AND season=? AND episode=?').bind(owner,kind,key,season,episode).run();
    else await env.DB.prepare('INSERT INTO viewer_library(owner,kind,title_id,season,episode,item,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner,kind,title_id,season,episode) DO UPDATE SET item=excluded.item,updated_at=excluded.updated_at').bind(owner,kind,key,season,episode,JSON.stringify(item),Date.now()).run();
    return reply({ok:true});
  }catch{return reply({error:'Library temporarily unavailable.'},503)}
}

// Resolve only catalog IDs. Keep credentials and search responses on the server.
function parseCredits(html,id){
  const payload=html.match(/id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if(!payload)return {};
  const data=JSON.parse(payload[1]);
  const info=data.find(row=>row?.subject&&String(data[data[row.subject]?.subjectId])===String(id));
  if(!info)return {};
  const subject=data[info.subject],season=data[subject.updateInfo];
  const actors=(data[info.stars]||[]).map(i=>data[i]).filter(p=>data[p?.staffType]===1)
    .map(p=>data[p.name]).filter(n=>typeof n==='string'&&n.length<100);
  const out={cast:[...new Set(actors)].slice(0,3)};
  if(Number(data[season?.maxSe])>0)out.seasons=Number(data[season.maxSe]);
  if(out.seasons===1&&Number(data[season?.maxEp])>0)out.episodes=Number(data[season.maxEp]);
  if(Number(data[subject.duration])>0)out.duration=Number(data[subject.duration]);
  return out;
}
export async function providerCredits(x){
  if(!/^[-\w]{1,300}$/.test(x.detailPath||''))return {};
  const r=await fetch('https://moviebox.ph/movies/'+x.detailPath,{signal:AbortSignal.timeout(5500)});
  if(!r.ok)throw Error('Credits unavailable');
  return parseCredits(await r.text(),x.subjectId);
}

let artIndex;
const artRequests=new Map();
async function artworkFor(url,env){
  const token=env.TMDB_READ_TOKEN?.trim();

  const id=url.searchParams.get('id');
  artIndex??=new Map(Object.values(JSON.parse(pages['/catalog.json'].body)).flat().map(x=>[String(x.subjectId),x]));
  let x=artIndex.get(id);
  if(!x&&/^\d{1,23}$/.test(id)){
    const row=await env.DB.prepare('SELECT items FROM sc_refresh WHERE id=1').first().catch(()=>null);
    if(row)x=JSON.parse(row.items).find(t=>String(t.subjectId)===id);
  }
  if(!x||!/^\d{4}-/.test(x.releaseDate))return Response.json({});
  if(!token&&x.cast?.length)return Response.json({cast:x.cast,episodes:x.episodes,seasons:x.seasons,duration:x.duration});
  const key=(token?'tmdb2-':'cast-')+id+'-'+x.releaseDate;
  if(!artRequests.has(key))artRequests.set(key,resolveArtwork(x,key,token,env.DB).finally(()=>artRequests.delete(key)));
  try{
    const result=await artRequests.get(key);
    return Response.json(result,{headers:{'Cache-Control':'public,max-age=3600'}});
  }catch{return Response.json({},{status:503})}
}
async function resolveArtwork(x,key,token,db){
  await db.prepare('CREATE TABLE IF NOT EXISTS sc_art (id TEXT PRIMARY KEY, expires INTEGER, payload TEXT)').run();
  const cached=await db.prepare('SELECT expires,payload FROM sc_art WHERE id=?').bind(key).first();
  if(cached?.expires>Date.now())return JSON.parse(cached.payload);
  const get=async path=>{
    const res=await fetch('https://api.themoviedb.org/3/'+path,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(4500)});
    if(!res.ok)throw Error('Artwork service unavailable');
    return res.json();
  };
  try{
    const type=Number(x.subjectType)===2?'tv':'movie',year=x.releaseDate.slice(0,4);
    const title=x.title.replace(/\s*\[[^\]]+\]$/,'').trim();
    const norm=t=>String(t||'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
    const q=new URLSearchParams({query:title,include_adult:'false',[type==='tv'?'first_air_date_year':'year']:year});
    const credits=providerCredits(x).catch(()=>({}));
    const matches=token?(await get('search/'+type+'?'+q).catch(()=>({results:[]}))).results.filter(t=>!t.adult&&
      (t.release_date||t.first_air_date||'').startsWith(year)&&
      [t.name,t.title,t.original_name,t.original_title].some(n=>norm(n)&&norm(n)===norm(title))):[];
    const out=await credits;
    if(matches.length===1){
      const details=await get(type+'/'+matches[0].id+'?append_to_response=images,credits&include_image_language=en,null').catch(()=>({}));
      const data=details.images||{backdrops:[],logos:[]};
      if(!out.cast?.length&&details.credits?.cast)out.cast=details.credits.cast.slice(0,3).map(p=>p.name);
      if(type==='movie'&&details.runtime)out.duration=details.runtime*60;
      if(details.number_of_seasons)out.seasons=details.number_of_seasons;
      const valid=t=>/^\/[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(t.file_path);
      const bg=data.backdrops.filter(t=>valid(t)&&!t.iso_639_1&&t.width>=1280&&t.height>=720&&t.width>t.height)
        .sort((a,b)=>Math.min(3840,b.width)-Math.min(3840,a.width)||b.vote_average-a.vote_average)[0];
      const logo=data.logos.filter(t=>valid(t)&&t.iso_639_1==='en'&&t.width>=300&&t.file_path.endsWith('.png'))
        .sort((a,b)=>b.vote_average-a.vote_average)[0];
      if(bg)Object.assign(out,{path:bg.file_path,width:bg.width,height:bg.height});
      if(logo)out.logo='https://image.tmdb.org/t/p/w500'+logo.file_path;
    }
    if(!Object.keys(out).length)return cached?JSON.parse(cached.payload):{};
    await db.prepare('INSERT OR REPLACE INTO sc_art VALUES(?,?,?)').bind(key,Date.now()+432000000,JSON.stringify(out)).run();
    return out;
  }catch(e){if(cached)return JSON.parse(cached.payload);throw e}
}

// Two distinct picks per four-day cycle, at noon and 20:00 in Lagos.
const hour=3600000, cycle=96*hour, firstPick=Date.UTC(2026,11,16,11);
function pickSlot(now){
  if(now<firstPick)return 0;
  const day=firstPick+Math.floor((now-firstPick)/cycle)*cycle;
  return now>=day+8*hour?day+8*hour:day;
}
let moviePool;
function pool(){
  return moviePool??=Object.values(JSON.parse(pages['/catalog.json'].body)).flat().filter(x=>
    x?.title&&+x.subjectType===1&&/^\d+$/.test(x.subjectId)&&x.cover?.url?.startsWith('https://')&&
    !x.isAdult&&!x.adult&&!x.isPornographic&&!/\b(adult|erotica|erotic|pornography|pornographic|xxx)\b/i.test(x.genre));
}
function movieKey(x){
  return x.title.toLowerCase().replace(/\s*\[(english|hindi|french|arabic|dubbed)\]$/,'').trim()+'|'+String(x.releaseDate||'').slice(0,4);
}
async function preferences(db,owner){
  const row=await db.prepare('SELECT genres FROM sc_taste WHERE owner=?').bind(owner).first();
  return JSON.parse(row?.genres||'[]');
}
function reminderSlot(now){
  const today=Math.floor(now/86400000)*86400000+17*hour;
  return now>=today?today:today-24*hour;
}
function dispatchSlot(now){
  return Math.max(pickSlot(now),reminderSlot(now));
}
async function reminderFor(db,owner,slot){
  if(slot<firstPick)return null;
  const row=await db.prepare("SELECT item,updated_at FROM viewer_library WHERE owner=? AND kind='watched' AND CAST(json_extract(item,'$.subjectType') AS INTEGER)=1 ORDER BY updated_at DESC LIMIT 1").bind(owner).first();
  if(!row||slot-row.updated_at<24*hour||slot-row.updated_at>7*24*hour)return null;
  const x=JSON.parse(row.item),film=String(x.catalogKey||x.subjectId);
  if(x.finished||x.resumeHidden||!(x.progress?.time>=60&&x.progress.time<x.progress.duration)||!/^\d+$/.test(film))return null;
  await db.prepare('INSERT OR IGNORE INTO sc_resume_alert VALUES(?,?,?)').bind(owner,film,slot).run();
  const sent=await db.prepare('SELECT slot FROM sc_resume_alert WHERE owner=? AND film=?').bind(owner,film).first();
  return sent?.slot===slot?{film,slot,resume:true}:null;
}
async function recommendations(db,owner){
  const now=Date.now(),preferred=await preferences(db,owner);
  const picks=await picksFor(db,owner,pickSlot(now),preferred);
  const reminder=await reminderFor(db,owner,reminderSlot(now));
  if(reminder)picks.push(reminder);
  return {picks:picks.sort((a,b)=>b.slot-a.slot),preferred};
}
function choosePick(history,previous,slot,preferred=[]){
  const seen=new Set(), counts=new Map(),genres=x=>new Set(String(x.genre||'').toLowerCase().split(',').map(g=>g.trim()).filter(Boolean));
  let count=0;
  for(const x of history){
    if(typeof x?.title!=='string'||!x.title||seen.has(movieKey(x)))continue;
    seen.add(movieKey(x));seen.add(String(x.subjectId));
    if(x.progress&&!x.finished&&x.progress.time<60)continue;
    if(count>=30)continue;
    count++;
    for(const g of genres(x))counts.set(g,(counts.get(g)||0)+1);
  }
  if(count<3&&!preferred.length)return null;
  const selected=new Set(preferred.map(g=>g.toLowerCase()));
  function score(x){
    let total=0;
    for(const g of genres(x)){
      const views=counts.get(g)||0;
      if(selected.size){if(selected.has(g))total+=31+views}
      else if(views>count/2)total+=views;
    }
    return total;
  }
  const cutoff=new Date(slot);cutoff.setUTCFullYear(cutoff.getUTCFullYear()-2);
  return pool().filter(x=>Date.parse(x.releaseDate)>=+cutoff&&Date.parse(x.releaseDate)<=slot&&
    !seen.has(String(x.subjectId))&&!seen.has(movieKey(x))&&!previous.has(movieKey(x))&&score(x)>0)
    .sort((a,b)=>score(b)-score(a)||Date.parse(b.releaseDate)-Date.parse(a.releaseDate)||(+b.imdbRatingValue||0)-(+a.imdbRatingValue||0))[0];
}
async function picksFor(db,owner,slot,preferred){
  if(!slot)return [];
  const list=async()=> (await db.prepare('SELECT slot,film,title FROM sc_picks WHERE owner=? ORDER BY slot DESC').bind(owner).all()).results;
  let rows=await list();
  if(rows[0]?.slot!==slot){
    const {results}=await db.prepare("SELECT item FROM viewer_library WHERE owner=? AND kind='watched' ORDER BY updated_at DESC").bind(owner).all();
    const pick=choosePick(results.map(r=>JSON.parse(r.item)),new Set(rows.map(x=>x.title)),slot,preferred||await preferences(db,owner));
    if(pick){
      await db.prepare('INSERT OR IGNORE INTO sc_picks VALUES(?,?,?,?)').bind(owner,slot,String(pick.subjectId),movieKey(pick)).run();
      rows=await list();
    }
  }
  const start=slot-(slot-firstPick)%cycle;
  const choices=preferred||await preferences(db,owner);
  return rows.filter(row=>row.slot>=start&&row.slot<=slot&&(!choices.length||pool().some(x=>String(x.subjectId)===row.film&&String(x.genre).split(',').some(g=>choices.includes(g.trim())))));
}
function push64(bytes){
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}
async function pushKeys(db){
  let row=await db.prepare('SELECT * FROM sc_vapid WHERE id=1').first();
  if(!row){
    const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
    const pub=push64(await crypto.subtle.exportKey('raw',pair.publicKey));
    const priv=JSON.stringify(await crypto.subtle.exportKey('jwk',pair.privateKey));
    await db.prepare('INSERT OR IGNORE INTO sc_vapid VALUES(1,?,?)').bind(pub,priv).run();
    row=await db.prepare('SELECT * FROM sc_vapid WHERE id=1').first();
  }
  return row;
}
function pushTarget(endpoint){
  try{
    const u=new URL(endpoint);
    if(u.protocol!=='https:'||u.port||u.username||u.password||u.hash||u.href.length>2048)return false;
    return (u.hostname==='fcm.googleapis.com'&&/^\/(fcm|wp)\//.test(u.pathname))||
      (u.hostname==='updates.push.services.mozilla.com'&&u.pathname.startsWith('/wpush/'))||
      (u.hostname==='web.push.apple.com'&&u.pathname.length>10)||
      (/^[a-z0-9-]+\.notify\.windows\.com$/.test(u.hostname)&&u.pathname.startsWith('/w/'));
  }catch{return false}
}
async function sendDigest(db,origin){
  const batch=dispatchSlot(Date.now());
  if(!batch||Date.now()-batch>=2*hour)return 0;
  await initAuth(db);
  const now=Date.now();
  const {results}=await db.prepare("UPDATE sc_push SET retry=? WHERE endpoint IN (SELECT endpoint FROM sc_push p WHERE origin=? AND sent<? AND retry<? AND NOT EXISTS (SELECT 1 FROM sc_disabled d LEFT JOIN sc_owner_links l ON l.account=d.account WHERE COALESCE(l.owner,d.account)=CASE WHEN json_valid(p.owner) THEN json_extract(p.owner,'$[1]') ELSE p.owner END) LIMIT 6) RETURNING endpoint,owner").bind(now+300000,origin,batch,now).all();
  if(!results.length)return 0;
  const keys=await pushKeys(db);
  const privateKey=await crypto.subtle.importKey('jwk',JSON.parse(keys.secret),{name:'ECDSA',namedCurve:'P-256'},false,['sign']);
  const encode=x=>new TextEncoder().encode(x);
  const part=x=>push64(encode(JSON.stringify(x)));
  await Promise.allSettled(results.map(async({endpoint,owner})=>{
    const picks=batch===reminderSlot(batch)?[await reminderFor(db,owner,batch)]:await picksFor(db,owner,batch);
    const pick=picks[0];
    const started=pick&&!pick.resume&&await db.prepare("SELECT 1 FROM viewer_library WHERE owner=? AND kind='watched' AND json_extract(item,'$.subjectId')=? LIMIT 1").bind(owner,pick.film).first();
    if(pick?.slot!==batch||started){
      await db.prepare('UPDATE sc_push SET sent=?,retry=0 WHERE endpoint=? AND owner=?').bind(batch,endpoint,owner).run();
      return;
    }
    if(!pushTarget(endpoint))return;
    const jwt=part({typ:'JWT',alg:'ES256'})+'.'+part({aud:new URL(endpoint).origin,sub:origin+'/',exp:Math.floor(now/1000)+3600});
    const signature=push64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},privateKey,encode(jwt)));
    const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{
      TTL:String(Math.max(1,Math.floor((batch+2*hour-Date.now())/1000))),Topic:'setal-releases',Authorization:'vapid t='+jwt+'.'+signature+', k='+keys.pub
    }});
    await response.body?.cancel();
    if(response.ok)await db.prepare('UPDATE sc_push SET sent=?,retry=0 WHERE endpoint=? AND sent<?').bind(batch,endpoint,batch).run();
    else if([404,410].includes(response.status))await db.prepare('DELETE FROM sc_push WHERE endpoint=?').bind(endpoint).run();
  }));
  return results.length;
}

// Only read announced US opening dates and film names, never render remote HTML.
function openingDates(html,year){
  const months='January February March April May June July August September October November December'.split(' ');
  const rows=[];
  for(const table of html.split(/<table\b/i).slice(1)){
    if(!/Opening<\/th>/i.test(table.slice(0,600)))continue;
    let month,day;
    for(const tr of table.split('</table>')[0].split(/<tr\b/i)){
      const name=tr.match(/aria-label="([A-Za-z]+)"/)?.[1];
      if(months.includes(name)){month=months.indexOf(name)+1;day=null}
      const n=tr.match(/<td[^>]*>\s*<b[^>]*>(\d{1,2})<\/b>/)?.[1];
      if(n)day=Number(n);
      const t=tr.match(/<td[^>]*>\s*<i[^>]*>(.*?)<\/i>/)?.[1];
      if(!month||!day||!t)continue;
      const date=year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
      const title=t.replace(/<[^>]+>/g,'').replaceAll('&amp;','&').replaceAll('&#39;',"'").replaceAll('&quot;','"').trim();
      if(title&&title.length<125&&day<=31&&new Date(date).toISOString().startsWith(date))rows.push({title,date});
    }
  }
  return rows;
}
let premieres;
async function upcomingMovies(env){
  const today=new Date(Date.now()+3600000).toISOString().slice(0,10);
  if(premieres?.until>Date.now()&&premieres.date===today)return authJson(premieres.payload);
  const films=Object.values(JSON.parse(pages['/catalog.json'].body)).flat()
    .filter(x=>Number(x?.subjectType)===1&&x.releaseDate>today&&!x.adult)
    .map(x=>({title:x.title,date:x.releaseDate,image:x.cover?.url}));
  let unavailable=false;
  if(env.TMDB_READ_TOKEN){
    try{
      const url=new URL('https://api.themoviedb.org/3/discover/movie');
      const end=new Date(Date.parse(today)+90*86400000).toISOString().slice(0,10);
      url.search=new URLSearchParams({'primary_release_date.gte':today,'primary_release_date.lte':end,include_adult:false,sort_by:'popularity.desc'});
      const r=await fetch(url,{headers:{Authorization:'Bearer '+env.TMDB_READ_TOKEN.trim()},signal:AbortSignal.timeout(5000),redirect:'error'});
      if(!r.ok)throw Error();
      for(const f of (await r.json()).results)if(!f.adult&&f.title&&f.release_date>today)
        films.push({title:f.title,date:f.release_date,image:f.poster_path?'https://image.tmdb.org/t/p/w185'+f.poster_path:''});
    }catch{unavailable=true}
  }
  if(!films.length){
    const year=Number(today.slice(0,4));
    const years=Number(today.slice(5,7))>=10?[year,year+1]:[year];
    const lists=await Promise.all(years.map(async y=>{
      try{
        const r=await fetch('https://en.wikipedia.org/wiki/List_of_American_films_of_'+y,{headers:{'User-Agent':'SCinema/1.0 (+https://www.scinema.cv)'},signal:AbortSignal.timeout(5500),cf:{cacheTtl:86400,cacheEverything:true}});
        if(r.ok)return openingDates(await r.text(),y);
      }catch{}
      return [];
    }));
    films.push(...lists.flat().filter(x=>x.date>today));
    unavailable=!films.length;
  }
  const items=[...new Map(films.map(f=>[f.title+'|'+f.date,f])).values()].sort((a,b)=>a.date.localeCompare(b.date)).slice(0,40);
  const payload={items,unavailable};
  premieres={date:today,payload,until:Date.now()+(unavailable?60000:3600000)};
  return authJson(payload);
}
export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    if(url.pathname==='/api/picks/dispatch'&&request.method==='POST'){
      await initAuth(env.DB);
      const processed=await sendDigest(env.DB,url.origin);
      return authJson({processed,slot:dispatchSlot(Date.now())});
    }
    if(url.pathname==='/api/picks/device'&&request.method==='POST'){
      const {endpoint}=await request.json();
      if(!pushTarget(endpoint))return authJson({},400);
      await initAuth(env.DB);
      const slot=dispatchSlot(Date.now());
      if(slot===reminderSlot(slot)){
        const row=await env.DB.prepare('SELECT film FROM sc_resume_alert JOIN sc_push USING(owner) WHERE endpoint=? AND origin=? AND slot=?').bind(endpoint,url.origin,slot).first();
        const film=row&&pool().find(x=>String(x.subjectId)===row.film);
        return authJson(row?{resume:true,title:film?.title,photo:film?.cover.url,film:row.film}:{});
      }
      const pick=await env.DB.prepare('SELECT film FROM sc_picks JOIN sc_push USING(owner) WHERE endpoint=? AND origin=? AND slot=?').bind(endpoint,url.origin,slot).first();
      const x=pick&&pool().find(x=>String(x.subjectId)===pick.film);
      return authJson(x?{title:x.title,genre:x.genre,rating:x.imdbRatingValue,photo:x.cover.url,slot}:{});
    }
    if(url.pathname==='/api/upcoming'&&request.method==='GET')return upcomingMovies(env);
    if(url.pathname==='/api/artwork')return artworkFor(url,env);
    if(url.pathname==='/api/presence'){
      if(request.method!=='POST'||request.headers.get('Origin')!==url.origin)return authJson({},403);
      const tab=request.headers.get('X-SCinema-Visit')||'';
      if(!/^[0-9a-f-]{36}$/.test(tab))return authJson({},400);
      await initAuth(env.DB);
      const identity=await sessionIdentity(request,env),now=Date.now();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sc_presence WHERE seen<?').bind(now-300000),
        env.DB.prepare('INSERT OR REPLACE INTO sc_presence(tab,account,seen) VALUES(?,?,?)').bind(tab,identity?.accountId||null,now)
      ]);
      if(ctx?.waitUntil)ctx.waitUntil(sendDigest(env.DB,url.origin));
      else await sendDigest(env.DB,url.origin).catch(()=>{});
      return new Response(null,{status:204});
    }
    if(['/api/manage','/api/notifications'].includes(url.pathname))return accountSupport(request,env,url);
    if(url.pathname.startsWith('/api/auth/'))return authRoute(request,env,url.pathname.slice(10));
    if(url.pathname==='/api/discover' && request.method==='GET'){
      const market=request.cf?.country||request.headers.get('cf-ipcountry')||'';
      const offset=Math.max(-840,Math.min(840,Number(url.searchParams.get('offset'))||0))*60000;
      const start=Math.floor((Date.now()-offset)/86400000)*86400000+offset;
      let shows=[],historical=[];
      if(/^[A-Z]{2}$/.test(market)){
        const rows=await env.DB.prepare(`SELECT title_id,MAX(item) AS item,COUNT(DISTINCT owner) AS viewers FROM viewer_library
          WHERE kind='watched' AND updated_at>=? AND updated_at<? AND json_extract(item,'$.market')=? AND json_extract(item,'$.subjectType')=2
          GROUP BY title_id ORDER BY viewers DESC,MAX(updated_at) DESC LIMIT 10`).bind(start,start+86400000,market).all();
        shows=rows.results.map(row=>{const {market,progress,finished,...title}=JSON.parse(row.item);return title});
        if(shows.length<10){
          const archive=await env.DB.prepare(`SELECT title_id,MAX(item) AS item,COUNT(DISTINCT owner) AS viewers FROM viewer_library
            WHERE kind='watched' AND json_extract(item,'$.market')=? AND json_extract(item,'$.subjectType')=2
            GROUP BY title_id ORDER BY viewers DESC,MAX(updated_at) DESC LIMIT 10`).bind(market).all();
          historical=archive.results.map(row=>{const {market,progress,finished,resumeHidden,...title}=JSON.parse(row.item);return title});
        }
      }
      return Response.json({market,shows,historical},{headers:{'Cache-Control':'private, no-store'}});
    }
    if(url.pathname==='/api/library')return viewerLibrary(request,env);
    if(request.method!=='GET' && request.method!=='HEAD')return new Response(null,{status:405});
    if(['/api/cinebase/subtitles','/api/cinebase/season'].includes(url.pathname))return mediaExtras(url,env);
    if(url.pathname==='/api/cinebase/playback-status'||url.pathname==='/api/cinebase/stream'){
      const attempt=url.searchParams.get('attempt')||'';
      const valid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(attempt);
      const lookup=url.pathname.endsWith('/playback-status');
      if(lookup&&!valid)return authJson({},400);
      const result=lookup?null:await cinebase(url,request,env);
      if(valid&&(lookup||!result.ok)){
        try{
          const db=env.DB,now=Date.now();
          await db.prepare('CREATE TABLE IF NOT EXISTS sc_playback_errors(attempt TEXT PRIMARY KEY,status INTEGER,expires INTEGER)').run();
          if(lookup){
            const row=await db.prepare('SELECT status FROM sc_playback_errors WHERE attempt=? AND expires>?').bind(attempt,now).first();
            return authJson({status:row?.status||null});
          }
          await db.batch([db.prepare('DELETE FROM sc_playback_errors WHERE expires<=?').bind(now),db.prepare('INSERT OR REPLACE INTO sc_playback_errors VALUES(?,?,?)').bind(attempt,result.status,now+300000)]);
        }catch{if(lookup)return authJson({},503)}
      }
      return result;
    }
    if(['/api/cinebase/options','/api/cinebase/download'].includes(url.pathname))return cinebase(url,request,env);
    if(url.pathname==='/api/fixtures')return fixturesApi(url,env);
    if(url.pathname==='/api/sports/feed'){
      const action=url.searchParams.get('action');
      if(!['leagues','matches','live','stream','news','aggregate','info'].includes(action))return fileError('Unknown sports action.',400);
      const api=new URL('https://api.omegatech.app/api/Sport/Sport');
      api.searchParams.set('action',action);
      for(const key of ['matchId','leagueId','status','date','page','perPage']){
        const value=url.searchParams.get(key);
        if(value&&value.length<=40)api.searchParams.set(key,value);
      }
      if(action==='stream'&&!/^\d{1,24}$/.test(api.searchParams.get('matchId')||''))return fileError('Invalid fixture.',400);
      try{
        const result=await fetch(api,{signal:AbortSignal.timeout(12000),headers:{Accept:'application/json'},cache:'no-store'});
        if(!result.ok)return fileError('Sports feed unavailable.',502);
        const data=JSON.parse((await result.text()).replace(/("(?:id|matchId|leagueId)"\s*:\s*)(\d{16,})(?=\s*[,}])/g,'$1"$2"'));
        if(data.success===false||!data.data)return fileError('Sports feed unavailable.',502);
        return Response.json(data.data,{headers:{'Cache-Control':action==='stream'?'no-store':'public, max-age=20'}});
      }catch{return fileError('Sports feed unavailable.',502)}
    }
    if(url.pathname==='/api/sports' || url.pathname==='/api/sports/match'){
      const detail=url.pathname.endsWith('/match');
      const id=url.searchParams.get('id');
      if(detail && (!id || id.length>128))return fileError('Enter a match ID.',400);
      const upstream=new URL(detail?'match-detail':'sport-feeds','https://api.omegatech.app/api/Sport/');
      upstream.searchParams.set(detail?'id':'leagueId',detail?id:'0');
      try{
        const response=await fetch(upstream,{signal:AbortSignal.timeout(15000)});
        if(!response.ok)return fileError('Sports provider returned HTTP '+response.status+'.',502);
        const raw=await response.text();
        // Protect large numeric IDs before the browser parses them.
        const json=raw.replace(/("(?:id|matchId|match_id)"\s*:\s*)(\d{16,})(?=\s*[,}])/gi,'$1"$2"');
        JSON.parse(json);
        return new Response(json,{headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
      }catch{return fileError('Sports provider is unavailable.',502)}
    }
    if(url.pathname==='/api/catalog')return catalogPage(url);
    if(url.pathname==='/api/file'||url.pathname==='/api/watch')return downloadFile(url.searchParams,request,url.pathname==='/api/watch');
    if(/^\/api\/movie\/MovieBox-pro2?$/.test(url.pathname)){
      if(!actions.has(url.searchParams.get('action')))return new Response(null,{status:400});
      const upstream=new URL(url.pathname,'https://api.omegatech.app');
      for(const [key,value] of url.searchParams)if(params.has(key))upstream.searchParams.set(key,value);
      try{
        const result=await fetch(upstream,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(10000)});
        if(result.ok && url.pathname.endsWith('MovieBox-pro2') && url.searchParams.get('action')==='download'){
          const data=await result.json();
          rememberSources(url.searchParams,data);
          return Response.json(data,{headers:{'Cache-Control':'no-store'}});
        }
        return new Response(result.body,{status:result.status,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
      }catch{
        return Response.json({success:false,error:'Provider unavailable'},{status:502});
      }
    }
    if(env?.ASSETS){
      const asset=await env.ASSETS.fetch(request);
      if(asset.status!==404)return asset;
    }
    if(url.pathname==='/img/account-cinema.webp')return new Response(Uint8Array.from(atob(accountArtwork),c=>c.charCodeAt(0)),{headers:{'Content-Type':'image/webp','Cache-Control':'public, max-age=86400'}});
    const page=pages[url.pathname==='/'?'/index.html':url.pathname];
    if(page&&/^\/(fonts|art)\//.test(url.pathname))return new Response(Uint8Array.from(atob(page.base64),c=>c.charCodeAt(0)),{headers:{'Content-Type':page.type,'Cache-Control':'public,max-age=604800'}});
    if(page)return new Response(page.base64 ? Uint8Array.from(atob(page.base64), c => c.charCodeAt(0)) : page.body,{headers:{'Content-Type':page.type}});
    const image=images[url.pathname];
    if(image)return Response.redirect(image,302);
    return new Response(null,{status:404});
  }
};
