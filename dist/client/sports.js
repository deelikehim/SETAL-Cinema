const escape=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const zone='Africa/Lagos';
const dateFormat=new Intl.DateTimeFormat('sv-SE',{timeZone:zone});
const clock=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit'});
const dayOf=v=>dateFormat.format(new Date(v));
const shift=(d,n)=>new Date(Date.parse(d+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
const longDate=d=>new Intl.DateTimeFormat('en-GB',{weekday:'long',day:'numeric',month:'long',timeZone:zone}).format(new Date(d+'T12:00:00Z'));
const link=(q,overrides)=>{const p=new URLSearchParams(q);for(const [k,v] of Object.entries(overrides)){if(v)p.set(k,v);else p.delete(k)}return '#sports/'+p.toString()};
const selectedFixtures=new Map();
let configs,active;const cache=new Map();
async function json(url,signal){const r=await fetch(url,{signal});if(!r.ok)throw Error();return r.json()}
function team(t,scores){
  const logo=String(t.logo||'').startsWith('https://')?'<img alt="" loading="lazy" src="'+escape(t.logo)+'">':'';
  return '<span class="fixture-team">'+logo+'<span>'+escape(t.name)+'</span>'+(scores?'<b>'+escape(t.score??'–')+'</b>':'')+'</span>';
}
function status(e){return e.state==='pre'?clock.format(new Date(e.date)):e.status||e.state}
function playerGroups(squad,marks=()=>""){
  const list=squad.players||[];const known=list.some(p=>p.starter===true);
  return '<section><h3>'+escape(squad.name)+'</h3>'+(squad.formation?'<p class="hint">Formation '+escape(squad.formation)+'</p>':'')+(known?['Starters','Bench']:['Players']).map(label=>{
    const rows=list.filter(p=>!known||(label==='Starters')===!!p.starter);
    return rows.length?'<h4>'+label+'</h4>'+rows.map(p=>'<div class="player-row"><small>'+escape(p.number||'')+'</small><span>'+escape(p.name)+' '+marks(p)+'</span><small>'+escape(p.position||'')+'</small></div>').join(''):'';
  }).join('')+'</section>';
}
function clubBadge(t){
  const logo=String(t.logo||'');
  const badge=logo.startsWith('https://')?'<img src="'+escape(logo)+'" alt="">':'<b>'+escape((t.name||'').slice(0,2))+'</b>';
  return '<div class="report-team"><div class="crest">'+badge+'</div><strong>'+escape(t.name)+'</strong></div>';
}
function comparison(stats){
  const [home,away]=stats;
  const metrics=new Map();
  for(const side of stats)for(const item of side.values)metrics.set(item.key,item.label);
  return [...metrics].map(([key,label])=>{
    const value=t=>t?.values.find(s=>s.key===key)?.value;
    const a=value(home),b=value(away);
    const number=v=>/^\d+(\.\d+)?%?$/.test(String(v))?parseFloat(v):NaN;
    const total=number(a)+number(b);
    const bar=total>0?'<div class="compare-track" aria-hidden="true"><i style="width:'+100*number(a)/total+'%"></i></div>':'';
    return '<div class="metric"><div><strong>'+escape(a??'–')+'</strong><span>'+escape(label)+'</span><strong>'+escape(b??'–')+'</strong></div>'+bar+'</div>';
  }).join('');
}
function clubKey(team){
  const name=typeof team==='string'?team:team?.nameI18n?.en||team?.name;
  return String(name||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\bman\s+(city|united|utd)\b/g,'manchester $1').replace(/\butd\b/g,'united')
    .replace(/\b(fc|afc|cf)\b/g,'').replace(/[^a-z0-9]/g,'');
}
function fixtureCandidates(feed,event){
  const expected=event.teams.map(clubKey).sort().join('|'), found=new Map();
  function visit(row){
    if(!row||typeof row!=='object')return;
    const id=row.matchId||row.match_id||row.id;
    const sides=[row.team1||row.homeTeam||row.home,row.team2||row.awayTeam||row.away];
    if(id&&sides.every(Boolean)&&sides.map(clubKey).sort().join('|')===expected){
      const raw=row.startTime||row.extras?.startTime||row.kickoff;
      const time=/^\d+$/.test(raw)?Number(raw)*(String(raw).length<=10?1000:1):Date.parse(raw);
      if(!Number.isFinite(time)||Math.abs(time-Date.parse(event.date))<=3*3600000)found.set(String(id),row);
    }
    Object.values(row).forEach(visit);
  }
  visit(feed);return [...found.keys()];
}
function videoUrl(value){
  try{const url=new URL(value);if(['https:','http:'].includes(url.protocol))return url}catch{}
}
const providerFeed=(action,params,signal)=>json('/api/sports/feed?'+new URLSearchParams({action,...params}),signal);
function providerResult(m){
  if(m?.status==='MatchEnded'||m?.isEnded)return 'Full time';
  if(m?.status==='MatchIng'||m?.isLive)return 'LIVE';
  return null;
}
// Following a club is separate from saving a single match.
let teamScope='guest';
export function setTeamScope(account,profile){
  teamScope=JSON.stringify([account||'guest',profile||'main']);
  document.querySelector('.goal-flash')?.remove();
}
const teamKey=t=>String(t.id||t.name);
function teamPrefs(){
  try{return JSON.parse(localStorage.getItem('clubs:'+teamScope))||{}}catch{return {}}
}
function followControls(event){
  const box=document.createElement('div');box.className='team-follow';
  function draw(){
    const clubs=teamPrefs();
    box.replaceChildren();
    for(const t of event.teams){
      const key=teamKey(t),on=Object.hasOwn(clubs,key),b=document.createElement('button');
      b.type='button';b.className='chip';b.setAttribute('aria-pressed',String(on));
      b.textContent=(on?'✓ Following ':'+ Follow ')+t.name;
      b.onclick=()=>{
        const next=teamPrefs();
        if(on)delete next[key];else next[key]=t.name;
        try{localStorage.setItem('clubs:'+teamScope,JSON.stringify(next));draw()}catch{b.textContent='Could not save this team'}
      };
      box.append(b);
    }
    const note=document.createElement('small');note.textContent='Follow for goal alerts while SCinema is open. Find team fixtures in Favourites.';box.append(note);
  }
  draw();return box;
}
const goalScores=new Map();
function goalUpdates(events,clubs,scope=teamScope){
  if(scope!==teamScope||document.hidden)return;
  const messages=[];
  for(const e of events){
    if(!e.id||!['in','post'].includes(e.state))continue;
    for(const team of e.teams){
      const club=teamKey(team);
      if(!Object.hasOwn(clubs,club)||!/^\d+$/.test(String(team.score)))continue;
      const key=JSON.stringify([teamScope,e.id,club]),before=goalScores.get(key),value=Number(team.score);
      if(goalScores.size>300)goalScores.delete(goalScores.keys().next().value);
      goalScores.set(key,value);
      if(before!=null&&value>before)messages.push({text:'⚽ '+team.name+' scored! '+e.teams.map(t=>t.name+' '+t.score).join(' – '),e});
    }
  }
  if(!messages.length)return;
  document.querySelector('.goal-flash')?.remove();
  const box=document.createElement('aside');box.className='goal-flash';box.setAttribute('role','status');
  for(const {text,e} of messages){
    const a=document.createElement('a');a.textContent=text;
    a.href=link(new URLSearchParams(),{date:dayOf(e.date),competition:e.competition,id:e.id,tab:'summary'});
    a.onclick=()=>box.remove();box.append(a);
  }
  document.body.append(box);setTimeout(()=>box.remove(),7500);
}
async function checkClubs(){
  if(document.hidden||location.hash.startsWith('#sports')||document.querySelector('video')||!Object.keys(teamPrefs()).length)return;
  const scope=teamScope,clubs=teamPrefs();
  try{
    const data=await json('/api/fixtures?league=football-all&date='+dayOf(Date.now())+'&scores=1',AbortSignal.timeout(9000));
    goalUpdates(data.events,clubs,scope);
  }catch{}
}
setInterval(checkClubs,90000);
function playerHonours(d){
  const rows=d.squads.flatMap(s=>(s.players||[]).filter(p=>p.rating!=null||p.motm).map(p=>({...p,team:s.name})));
  if(!rows.length&&!d.motm)return '';
  const winner=d.motm||rows.find(p=>p.motm)?.name;
  return '<section class="team-box">'+(winner?'<h3>Man of the Match</h3><p>'+escape(winner)+'</p>':'')+
    (rows.some(p=>p.rating!=null)?'<h3>Player ratings</h3>'+rows.filter(p=>p.rating!=null).sort((a,b)=>b.rating-a.rating).map(p=>'<p>'+escape(p.name)+' · '+escape(p.team)+' <strong>'+escape(p.rating)+'</strong></p>').join(''):'')+'</section>';
}
function followScoreboard(signal,read,apply){
  let timer;
  async function refresh(){
    try{if(document.hidden)return schedule();const m=await read();if(!signal.aborted&&m)apply(m)}catch{}
    schedule();
  }
  function schedule(){if(!signal.aborted)timer=setTimeout(refresh,30000);
  }
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  void refresh();
}
function mediaIcon(kind){
  const paths={
    play:'<path fill="currentColor" stroke="none" d="M7 4.8a1.25 1.25 0 0 1 1.9-1.06l12 7.2a1.25 1.25 0 0 1 0 2.12l-12 7.2A1.25 1.25 0 0 1 7 19.2Z"/>',
    live:'<circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4m8.4 0a6 6 0 0 0 0-8.4M5 5a10 10 0 0 0 0 14m14 0a10 10 0 0 0 0-14"/>',
    replay:'<path d="M3.5 9a9 9 0 1 1 .4 7M3.5 3.8V9h5.2"/><path fill="currentColor" stroke="none" d="M10 8.5v7l6-3.5z"/>',
    clip:'<rect x="2" y="5" width="20" height="15" rx="3"/><path d="M2 10h20M6 5l3 5m3-5 3 5"/><path fill="currentColor" stroke="none" d="M10 12.3v5.4l5-2.7z"/>'
  };
  return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">'+paths[kind]+'</svg>';
}
function mediaActions(panel,d,signal,id){
  panel.cancelCoverage?.();
  const e=d.event,ended=e.state==='post';
  const controls=document.createElement('div'),stage=document.createElement('div');
  controls.className='coverage-actions';
  const replayStage=document.createElement('div');
  replayStage.hidden=true;
  panel.replaceChildren(controls,stage,replayStage);
  let request,replayRequest,wasPlaying=false;
  function stop(){request?.abort();replayRequest?.abort()}
  panel.cancelCoverage=()=>{stop();signal.removeEventListener('abort',stop)};
  signal.addEventListener('abort',stop,{once:true});
  function action(label,kind,direct){
    const btn=document.createElement('button');
    btn.className='watch-game';
    btn.innerHTML=mediaIcon(kind);btn.append(label);
    btn.onclick=()=>{
      if(btn.getAttribute('aria-pressed')==='true')return;
      const replay=replayStage.querySelector('video');
      request?.abort();
      stage.replaceChildren();
      for(const other of controls.children)other.setAttribute('aria-pressed',String(btn===other));
      if(kind==='replay'){
        replayStage.hidden=false;
        if(replay&&!replay.error){
          if(wasPlaying)replay.play().catch(()=>{});
          return;
        }
        replayRequest?.abort();
        replayRequest=new AbortController();
        replayStage.replaceChildren();
        void matchVideo(replayStage,e,replayRequest.signal,id,kind,direct);
        return;
      }
      if(!replayStage.hidden){
        wasPlaying=!!replay&&!replay.paused&&!replay.ended;
        if(replay&&!replay.error){replay.autoplay=false;replay.pause()}
        else replayRequest?.abort();
        replayStage.hidden=true;
      }
      request=new AbortController();
      void matchVideo(stage,e,request.signal,id,kind,direct);
    };
    controls.append(btn);
    return btn;
  }
  const main=action(ended?'Watch replay':e.state==='in'?'Watch live':'Check live coverage',ended?'replay':'live',d.replay);
  if(d.highlight||ended||id){
    const clip=d.highlight;
    const label=clip?.title&&!/highlights|recap/i.test(clip.title)?'Match clip':'Highlights';
    const otherClip=clip&&label==='Match clip'&&ended&&e.clipQuery;
    if(otherClip)action('Highlights','clip');
    const button=action(label,'clip',clip);
    if(clip?.poster?.startsWith('https://')){
      const cover=document.createElement('button'),img=document.createElement('img');
      cover.className='match-cover';img.src=clip.poster;img.alt='';
      img.onerror=()=>cover.remove();
      cover.append(img,document.createElement('span'));
      cover.setAttribute('aria-label','Play '+label);cover.lastChild.innerHTML=mediaIcon('play');
      cover.onclick=()=>button.click();
      stage.append(cover);
    }
  }
  return main;
}
function coverageNotice(title,text,signal,retry){
  if(signal.aborted)return;
  const dialog=document.createElement('dialog');
  dialog.className='coverage-notice';
  dialog.setAttribute('aria-label',title);
  dialog.innerHTML='<i aria-hidden="true">'+mediaIcon('replay')+'</i><h3>'+escape(title)+'</h3><p>'+escape(text)+'</p><button>Got it</button> <button>Check again</button>';
  document.body.append(dialog);
  const close=()=>dialog.close();
  dialog.onclose=()=>{signal.removeEventListener('abort',close);dialog.remove()};
  dialog.querySelector('button').onclick=close;
  dialog.lastChild.onclick=()=>{close();retry(true)};
  signal.addEventListener('abort',close,{once:true});
  dialog.showModal();
}
async function matchVideo(panel,event,signal,providerId,kind,direct){
  const ended=kind!=='live';
  const body=document.createElement('div');panel.append(body);
  function message(text,retry){
    if(signal.aborted)return;
    if(retry){
      panel.parentElement?.querySelectorAll('.coverage-actions button').forEach(b=>b.removeAttribute('aria-pressed'));
      const missing=text.startsWith('No replay');
      const title=missing?'Replay not available yet':kind==='clip'?'Clip unavailable':ended?'Can’t load replay':'Live coverage unavailable';
      coverageNotice(title,missing?'There’s no full replay for this match yet. Check back later.':text,signal,lookup);
      body.replaceChildren();return;
    }
    body.replaceChildren(document.createTextNode(text+' '));

  }
  let refreshed=false;
  async function lookup(click){
    if(click)refreshed=false;
    message('Checking match coverage…',false);
    try{
      if(kind==='clip'&&!direct&&event.clipQuery){
        const result=await json(event.clipQuery,signal).catch(()=>null);
        if(signal.aborted)return;
        const clips=result?.clips?.filter?.(c=>/^[a-zA-Z0-9_-]{11}$/.test(c.id));
        if(clips?.length){
          const frame=document.createElement('iframe'),choices=document.createElement('div'),link=document.createElement('a');
          frame.allow='fullscreen; picture-in-picture; encrypted-media';
          frame.allowFullscreen=true;
          frame.referrerPolicy='strict-origin-when-cross-origin';
          link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open on YouTube ↗';
          link.className='clip-link';
          function play(c){
            frame.title=c.title;
            frame.src='https://www.youtube-nocookie.com/embed/'+c.id;
            link.href='https://www.youtube.com/watch?v='+c.id;
            [...choices.children].forEach((btn,i)=>btn.setAttribute('aria-pressed',String(clips[i]===c)));
          }
          if(clips.length>1)clips.forEach((c,i)=>{
            const btn=document.createElement('button');btn.className='chip';btn.textContent='Clip '+(i+1);
            btn.title=c.title;btn.onclick=()=>play(c);choices.append(btn);
          });
          body.replaceChildren(frame,choices,link);play(clips[0]);return;
        }
      }
      let sources=direct?[direct]:[];
      const missing=kind==='clip'?'No highlights have been posted yet.':ended?'No replay yet.':event.state==='pre'?'This match hasn’t started yet. Check back at game time.':'There’s no live feed for this fixture right now.';
      if(!direct){
      let id=providerId;
      if(!id){
        let ids=[],received=false;
        const date=dayOf(event.date);
        const searches=event.state==='in'?['live','matches']:ended?['matches','aggregate']:['matches'];
        for(const action of searches){
          try{
            const listing=await providerFeed(action,{date},signal);
            received=true;ids=fixtureCandidates(listing,event);
            if(ids.length)break;
          }catch{if(signal.aborted)return}
        }
        if(!ids.length&&!ended)try{ids=fixtureCandidates(await json('/api/sports',signal),event);received=true}catch{}
        if(!received)throw Error();
        if(ids.length!==1){message(missing,true);return}
        id=ids[0];
      }
      const detail=await providerFeed('stream',{matchId:id},signal);
      if(signal.aborted)return;
      if(String(detail.match?.id)!==String(id))throw Error();
      sources=kind==='clip'?detail.highlights||[]:ended?detail.replays||[]:[detail.primaryHls,...(detail.streams||[]).filter(x=>x.playable!==false)];
      }
      const links=sources.map(x=>({url:videoUrl(typeof x==='string'?x:x?.path||x?.url),title:x?.title})).filter(x=>x.url);
      const feeds=[];
      for(const source of links){
        let url=source.url;
        // This player wrapper carries its signed media URL in the url parameter.
        if(url.hostname==='play.88player.top'&&url.pathname==='/m3u8.html'){
          const nested=videoUrl(url.searchParams.get('url'));
          if(!nested)continue;
          for(const key of ['txTime','txSecret'])if(url.searchParams.has(key)&&!nested.searchParams.has(key))nested.searchParams.set(key,url.searchParams.get(key));
          url=nested;
        }
        if(url.protocol==='https:'&&/\.(m3u8|mp4|webm)$/i.test(url.pathname)&&!feeds.some(f=>f.url.href===url.href))feeds.push({url,title:source.title});
      }
      if(!feeds.length){message(sources.some(Boolean)?'This video format is unavailable here.':missing,true);return}
      body.replaceChildren();
      const stage=document.createElement('div'),channels=document.createElement('div');
      body.append(stage,channels);
      let engine,video,selection=0;
      function stop(){
        selection++;
        engine?.destroy();engine=null;
        if(video){video.onerror=null;video.pause();video.removeAttribute('src');video.load();video=null}
      }
      signal.addEventListener('abort',stop,{once:true});
      async function select(index){
        stop();
        const ticket=selection,feed=feeds[index];
        for(const [i,button] of [...channels.children].entries())button.setAttribute('aria-pressed',String(i===index));
        video=document.createElement('video');video.controls=true;video.autoplay=true;video.playsInline=true;if(direct?.poster)video.poster=direct.poster;video.preload='metadata';video.style.cssText='display:block;width:100%;aspect-ratio:16/9;background:#000;border-radius:12px;margin-bottom:12px';
        stage.replaceChildren(video);
        function failed(){
          if(ticket!==selection||signal.aborted)return;
          if(index+1<feeds.length){void select(index+1);return}
          stop();signal.removeEventListener('abort',stop);
          if(!ended&&!refreshed){refreshed=true;void lookup();return}
          message('This video feed is unavailable on Setal right now.',true);
        }
        video.onerror=failed;
        if(!/\.m3u8$/i.test(feed.url.pathname)||video.canPlayType('application/vnd.apple.mpegurl'))video.src=feed.url.href;
        else try{
          const {default:Hls}=await import('https://cdn.jsdelivr.net/npm/hls.js@1.6.13/+esm');
          if(ticket!==selection||signal.aborted)return;
          if(!Hls.isSupported())throw Error();
          engine=new Hls();
          engine.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal)failed()});
          engine.loadSource(feed.url.href);engine.attachMedia(video);
        }catch{failed()}
      }
      if(feeds.length>1)feeds.forEach((feed,index)=>{
        const button=document.createElement('button');button.type='button';button.className='chip';
        button.textContent=feed.title||(index===0?'Main feed':'Channel '+(index+1));button.onclick=()=>select(index);channels.append(button);
      });
      await select(0);
    }catch{if(!signal.aborted)message('The video provider is unavailable right now.',true)}
  }
  await lookup();
}
let changeTab;
export function switchMatchTab(hash){
  if(!hash.startsWith('#sports/')||!changeTab)return false;
  return changeTab(new URLSearchParams(hash.slice(8)));
}
async function report(root,q,league,signal){
  const back=link(q,{id:null,tab:null,competition:null});
  root.innerHTML='<section class="page sports-page"><a href="'+back+'">‹ Fixtures</a><div class="panel" role="status">Loading match centre…</div></section>';
  const competition=q.get('competition')||q.get('league'),id=q.get('id');
  const params=new URLSearchParams({date:q.get('date'),league:competition});
  if(q.get('tab')==='lineups')params.set('lineups','1');
  const key=competition+'/'+id;
  const usable=e=>e?.teams?.length>=2&&e.teams.slice(0,2).every(t=>t?.name)&&Number.isFinite(Date.parse(e.date));
  let event=selectedFixtures.get(key);
  if(!usable(event))try{event=JSON.parse(sessionStorage.getItem('fixture:'+key))}catch{}
  let player,watching=false,currentEvent,confirmed;
  function applyProvider(m){
    const label=providerResult(m);
    if(!label||!currentEvent||currentEvent.state==='post'&&label==='LIVE'||providerResult(confirmed)==='Full time'&&label==='LIVE')return;
    confirmed=m;
    const state=label==='LIVE'?'in':'post';
    if(currentEvent.state!==state&&!player?.querySelector('video,iframe')){
      currentEvent={...currentEvent,state};
      if(player)mediaActions(player,{event:currentEvent},signal);
    }
    const result=root.querySelector('.scoreboard .result');
    if(!result)return;
    result.querySelector('span').textContent=label;
    const scores=String(m.score||'').match(/^\s*(\d+)\s*[-–:]\s*(\d+)\s*$/);
    if(scores){
      const ordered=clubKey(m.home)===clubKey(currentEvent.teams[0])?[scores[1],scores[2]]:[scores[2],scores[1]];
      result.querySelector('strong').textContent=ordered.join(' – ');
    }else if(currentEvent.state==='pre')result.querySelector('strong').textContent='–';
  }
  function startClock(e){
    currentEvent=e;
    if(confirmed)applyProvider(confirmed);
    if(watching||league[3]!=='soccer'||e.state==='post')return;
    watching=true;
    let providerId;
    followScoreboard(signal,async()=>{
      if(providerId)return (await providerFeed('stream',{matchId:providerId},signal)).match;
      let feed=await providerFeed('live',{},signal);
      let ids=fixtureCandidates(feed,e);
      if(!ids.length){feed=await providerFeed('matches',{date:dayOf(e.date)},signal);ids=fixtureCandidates(feed,e)}
      if(ids.length!==1)return;
      providerId=ids[0];return feed.matches?.find(m=>String(m.id)===providerId);
    },applyProvider);
  }
  function basic(e){return {event:e,venue:e.venue,plays:[],squads:[],stats:[],partial:true}}
  let showingComments=false,lastReport,loadingLineups=false;
  const tabKey=query=>{
    const copy=new URLSearchParams(query);
    copy.delete('tab');copy.sort();return copy.toString();
  };
  changeTab=next=>{
    if(signal.aborted||!lastReport||!player?.isConnected||tabKey(next)!==tabKey(q))return false;
    q=next;
    paintReport(lastReport,true);
    if(q.get('tab')==='lineups'&&!params.has('lineups')&&!loadingLineups){
      loadingLineups=true;
      const query=new URLSearchParams(params);
      query.set('id',id);query.set('lineups','1');
      json('/api/fixtures?'+query,signal).then(full=>{
        if(signal.aborted||!usable(full.event))return;
        params.set('lineups','1');
        paintReport({...lastReport,...full},true);
      }).catch(()=>{}).finally(()=>{loadingLineups=false});
    }
    return true;
  };
  signal.addEventListener('abort',()=>{changeTab=null},{once:true});
  const painted=usable(event);
  if(painted)paintReport(basic(event));
  let timer;
  signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  async function updateReport(){
    if(signal.aborted)return;
    if(!document.hidden){
      try{
        const next=await json('/api/fixtures?'+params+'&id='+encodeURIComponent(id),signal);
        if(signal.aborted)return;
        if(usable(next.event)){
          paintReport({plays:[],stats:[],squads:[],...next});
          if(next.event.state==='post')return;
        }
      }catch{}
    }
    if(!signal.aborted)timer=setTimeout(updateReport,65000);
  }
  try{
    const full=await json('/api/fixtures?'+params+'&id='+encodeURIComponent(id),signal);
    if(signal.aborted)return;
    if(!usable(full.event))throw Error();
    if(full.event.state==='in'||full.event.state==='pre')timer=setTimeout(updateReport,65000);
    paintReport({...full,plays:full.plays||[],stats:full.stats||[],squads:full.squads||[]});
  }catch{
    if(signal.aborted)return;
    if(!usable(event)){
      const schedule=await json('/api/fixtures?'+params,signal).catch(()=>null);
      event=schedule?.events?.find(e=>String(e.id)===id);
      if(!usable(event)){
        const stored=await json('/sports/snapshot.json',signal).catch(()=>null);
        event=stored?.scores?.[competition]?.find(e=>String(e.id)===id);
      }
    }
    if(signal.aborted)return;
    if(painted)return;
    if(usable(event))paintReport(basic(event));
    else root.innerHTML='<section class="page sports-page"><h1>'+escape(league[1])+'</h1><p>The provider could not load this fixture.</p><button class="chip" data-refresh>Retry match</button> <a href="'+back+'">Browse fixtures</a></section>';
    if(!usable(event))root.querySelector('[data-refresh]').onclick=()=>fixturesPage(root,q.toString());
  }
  function paintReport(d,tabOnly=false){
  lastReport=d;
  const e=d.event,[home,away]=e.teams;
  d.sport=league[3];
  if(d.sport!=='tennis')e.clipQuery='/api/fixtures?'+new URLSearchParams({league:competition,id,date:q.get('date'),clips:'1'});
  const tabs={info:'Info',summary:'Summary',stats:'Stats',lineups:'Line-ups',table:'Table',h2h:'H2H'};
  if(league[3]==='tennis'){tabs.lineups='Players';tabs.table='Sets'}else if(league[3]!=='soccer'){tabs.lineups='Roster';tabs.table='Standings'}
  const chosen=q.get('tab'),tab=Object.hasOwn(tabs,chosen)?chosen:'summary';
  const score=e.state==='pre'?clock.format(new Date(e.date)):escape(e.teams.map(t=>t.score??'–').join(' – '));
  const matchState=e.state==='pre'?'Scheduled':e.state==='post'?'Full Time':e.state==='in'?('LIVE · '+(e.status||'')):status(e);
  const facts=[['Competition',league[1]],['Date',longDate(dayOf(e.date))],['Start time',clock.format(new Date(e.date))+' WAT'],['Venue',d.venue],['Attendance',d.attendance],['Officials',d.officials?.join(', ')]];
  const info='<dl class="match-facts">'+facts.filter(([,v])=>v!=null&&v!=='').map(([k,v])=>'<div><dt>'+k+'</dt><dd>'+escape(v)+'</dd></div>').join('')+'</dl>';
  let content='';
  if(tab==='info')content=info;
  if(tab==='summary')content=summaryView(d,showingComments);
  if(tab==='lineups')content=sportRoster(d,league[3])+lineupCards(d,league[3]);
  if(tab==='stats'&&d.stats.some(t=>t.values.length))content='<div class="compare-heading"><b>'+escape(d.stats[0].name)+'</b><b>'+escape(d.stats[1]?.name)+'</b></div>'+comparison(d.stats);
  if(tab==='table')content=leagueTable(d,league[3]);
  if(tab==='h2h')content=d.meetings?.map(m=>'<div class="meeting"><small>'+escape(dayOf(m.date))+'</small>'+m.teams.map(t=>'<span>'+escape(t.name)+'<b>'+escape(t.score)+'</b></span>').join('')+'</div>').join('');
  const layout=document.createElement('div');
  layout.innerHTML=`<article class="page sports-page report">
    <a class="fixtures-back" href="${back}">‹ All fixtures</a>
    ${leagueTitle(league,event?.leagueLogo,link(q,{id:null,tab:null,competition:null,league:competition}))}
    <div class="match-media"></div>
    <header class="scoreboard"><div class="score-line">${clubBadge(home)}<div class="result"><strong>${score}</strong><span>${escape(matchState)}</span></div>${clubBadge(away)}</div></header>
    <nav aria-label="Match sections" class="report-tabs">${Object.entries(tabs).map(([k,name])=>'<a '+(tab===k?'aria-current="page"':'')+' href="'+link(q,{tab:k})+'">'+name+'</a>').join('')}</nav>
    <section class="report-body">${content||'<p class="source-note">'+tabs[tab]+' unavailable for this fixture.</p>'}</section>
    ${d.saved?'<p class="hint">Archived match report</p>':''}</article>`;
  if(d.sport==='soccer'){
    if(!tabOnly)goalUpdates([{...e,competition}],teamPrefs());
    layout.querySelector('.scoreboard').after(followControls(e));
    if(tab==='lineups')layout.querySelector('.report-body').insertAdjacentHTML('beforeend',playerHonours(d));
  }
  const body=layout.querySelector('.report-body');
  body.onclick=ev=>{
    const btn=ev.target.closest('[data-comments]');
    if(btn){showingComments=btn.dataset.comments==='1';body.innerHTML=summaryView(d,showingComments)}
  };
  const media=layout.querySelector('.match-media');
  if(!tabOnly&&(!player||(!player.querySelector('video,iframe')&&!player.dataset.open))){
    player?.cancelCoverage?.();
    player=document.createElement('div');
    mediaActions(player,d,signal);
    player.onclick=()=>player.dataset.open='1';
  }
  // Moving a connected iframe, even briefly, resets its browsing context.
  if(player?.isConnected&&root.contains(player)){
    const nav=root.querySelector('.report-tabs');
    for(const item of nav.querySelectorAll('a')){
      const key=new URL(item.href).hash.slice(8);
      if(new URLSearchParams(key).get('tab')===tab)item.setAttribute('aria-current','page');
      else item.removeAttribute('aria-current');
    }
    root.querySelector('.report-body').replaceWith(body);
    if(!tabOnly)root.querySelector('.scoreboard').replaceWith(layout.querySelector('.scoreboard'));
  }else{
    media.append(player);
    root.replaceChildren(layout.firstElementChild);
  }
  if(!tabOnly)startClock(e);
  if(d.partial){
    const retry=document.createElement('button');retry.className='chip';retry.textContent='Refresh match details';
    retry.onclick=()=>fixturesPage(root,q.toString());body.append(retry);
  }
}
}
function sportIcon(i){
  const paths=[
    '<circle cx="12" cy="12" r="10"/><path d="m12 7 5 4-2 5H9l-2-5 5-4Zm0 0V2m5 9 5-1m-7 6 3 4m-9-4-3 4m1-9-5-1"/>',
    '<ellipse cx="12" cy="8" rx="9" ry="6"/><path d="M3 8v8a9 6 0 0 0 18 0V8"/>',
    '<circle cx="12" cy="12" r="10"/><path d="m5 5 14 14M5 19 19 5M2 10q10 2 12 12M10 2q2 10 12 12"/>',
    '<circle cx="12" cy="12" r="10"/><path d="M2 13Q12 13 12 2m0 20q0-11 10-11"/>',
    '<path d="M2 22Q1 1 22 2q1 21-20 20Zm5-5L17 7m-7 3 4 4"/>',
    '<circle cx="12" cy="12" r="10"/><path d="M5 5q8 7 0 14M19 5q-8 7 0 14"/>'
  ];
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">'+paths[i]+'</svg>';
}
function leagueTitle(v,logo,href){
  const badge=logo?.startsWith('https://')?'<img alt="" src="'+escape(logo)+'">':sportIcon(['soccer','hockey','basketball','tennis','football','baseball'].indexOf(v[3]));
  return '<a class="competition-head" href="'+href+'">'+badge+'<span>'+escape(v[1])+'<small>'+escape(v[2])+'</small></span><i>›</i></a>';
}
const assistBoot='<svg role="img" aria-label="Assist" viewBox="0 0 24 24" width="16" height="16" style="vertical-align:middle;color:#68efc0" fill="currentColor"><title>Assist</title><path d="M2 5h4l2 3 3-1 4 4 6 2q2 1 1 5H2Q1 13 2 5Zm1 14h3v2H3zm6 0h3v2H9zm8 0h3v2h-3z"/><path stroke="#13221e" stroke-width="1.5" d="m10 11 2-2m1 4 2-2M3 16h18"/></svg>';
function goalCredit(play){
  const names=play.names||[],ids=play.participantIds||[];
  const own=/own[- ]goal/i.test(play.type+' '+play.text);
  const assisted=play.text?.match(/assisted by (.+?)(?= with | following | after | from |[.!]?$)/i)?.[1];
  const scorer=names[0]||play.text?.match(/\d+\. (.+?) \(/)?.[1];
  const assist=own?'':names[1]||assisted;
  return {scorer,assist:assist!==scorer?assist:'',own,ids};
}
function playerMarks(d,p,team){
  let icons='';
  for(const play of d.plays){
    if(play.goal){
      const {scorer,assist,own,ids}=goalCredit(play);
      const matches=(name,i)=>name&&(p.id&&ids[i]?String(p.id)===String(ids[i]):
        name===p.name&&(!team||!play.team||own||team===play.team));
      if(matches(scorer,0))icons+=own?'<abbr title="Own goal">OG</abbr>':'<span role="img" aria-label="Goal">⚽</span>';
      else if(matches(assist,1))icons+=assistBoot;
    }else if(play.names?.includes(p.name)&&(!team||!play.team||team===play.team)){
      icons+=play.type==='substitution'?(play.names[0]===p.name?'↑':'↓'):play.type?.includes('yellow')?'🟨':play.type?.includes('red-card')?'🟥':'';
    }
  }
  return icons;
}
function summaryView(d,comments){
  const items=comments?d.commentary||[]:d.plays;
  const score=[0,0];
  let rows='';
  for(const p of items){
    const side=d.event.teams.findIndex(t=>t.id&&t.id===p.team);
    if(comments||(!p.type&&!p.goal)||d.sport!=='soccer'){rows+='<li><time>'+escape(p.time)+'</time><span>'+escape(p.text)+'</span></li>';continue}
    const isGoal=p.goal&&side>=0;
    if(isGoal)score[side]++;
    const half=p.type==='halftime',end=p.type==='end-regular-time';
    if(half||end){rows+='<li class="period"><time>'+(half?'HT':'FT')+'</time><b>'+escape(end?d.event.teams.map(t=>t.score).join(' – '):score.join(' – '))+'</b></li>';continue}
    if(!p.names?.length&&!p.goal)continue;
    const symbol=p.goal?'⚽':p.type.includes('yellow')?'🟨':p.type.includes('red-card')?'🟥':p.type==='substitution'?'⇄':'•';
    const credit=p.goal&&goalCredit(p);
    const names=credit?escape(credit.scorer||p.text)+(credit.own?' (OG)':'')+
      (credit.assist?'<small class="goal-assist">'+assistBoot+' Assist · '+escape(credit.assist)+'</small>':''):p.names.map(escape).join('<br>');
    rows+='<li class="moment'+(isGoal?' scored':'')+'"><time>'+escape(p.time)+'</time><span>'+(side===0?names:'')+'</span><b>'+symbol+(isGoal?' '+score.join(' – '):'')+'</b><span>'+(side!==0?names:'')+'</span></li>';
  }
  return '<div class="event-switch">'+['Events','Commentary'].map((n,i)=>'<button data-comments="'+i+'" aria-pressed="'+(!!i===comments)+'">'+n+'</button>').join('')+'</div>'+
    (rows?'<ol class="moments">'+rows+'</ol>':'<p class="source-note">'+(comments?'Commentary':'Events')+' unavailable for this match.</p>');
}
function formations(d){
  const sides=d.event.teams.map((t,i)=>d.squads.find(s=>s.id&&s.id===t.id)||d.squads[i]);
  if(!sides.every(s=>s?.formation&&s.players.filter(p=>p.starter).length===11&&s.formation.split('-').reduce((n,v)=>n+Number(v),0)===10))return d.squads.length?'<div class="squad-grid">'+d.squads.map(s=>playerGroups(s,p=>playerMarks(d,p,s.id))).join('')+'</div>':'';
  function badge(p){
    const icon=playerMarks(d,p,sides.find(s=>s.players.includes(p))?.id);
    return '<b class="jersey">'+escape(p.number||'–')+'<em>'+icon+'</em></b>';
  }
  function half(s,i){
    const depth=p=>({G:0,GK:0,LB:1,RB:1,CD:1,CB:1,DM:2,CM:3,LM:3,RM:3,AM:4,F:5,FW:5,ST:5})[p.position?.split('-')[0]]??3;
    const players=s.players.filter(p=>p.starter).sort((a,b)=>depth(a)-depth(b));
    const lines=[1,...s.formation.split('-').map(Number)].map(n=>players.splice(0,n));
    const flank=p=>/^(LB|LM|LW|LWB)$/.test(p.position)?-2:/-L$/.test(p.position)?-1:/^(RB|RM|RW|RWB)$/.test(p.position)?2:/-R$/.test(p.position)?1:0;
    for(const line of lines)line.sort((a,b)=>(flank(a)-flank(b))*(i?1:-1));
    if(i)lines.reverse();
    return '<div class="half"><small>'+escape(s.formation)+'</small>'+lines.map(line=>'<div>'+line.map(p=>'<span>'+badge(p)+'<strong>'+escape(p.short||p.name)+'</strong></span>').join('')+'</div>').join('')+'</div>';
  }
  function pair(label,render){
    const cols=sides.map(render);
    return cols.some(Boolean)?'<section class="team-box"><h3>'+label+'</h3><div class="team-cols">'+cols.map(c=>'<div>'+(c||'—')+'</div>').join('')+'</div></section>':'';
  }
  const list=players=>players.map(p=>'<div class="bench">'+badge(p)+'<span>'+escape(p.name)+'<small>'+escape(p.position)+'</small></span></div>').join('');
  return '<div class="football-pitch">'+sides.map(half).join('')+'</div>'+
    pair('Substitutions',s=>d.plays.filter(x=>x.type==='substitution'&&x.team===s.id).map(x=>'<div class="swap"><time>'+escape(x.time)+'</time><span><i>↑</i> '+escape(x.names[0])+'<br><i>↓</i> '+escape(x.names[1])+'</span></div>').join(''))+
    pair('Substitute players',s=>list(s.players.filter(p=>!p.starter)));
}
function lineupCards(d,sport){
  const teams=d.event.teams.slice(0,2);
  const officials=d.people?.officials||d.officials?.map(name=>({name}))||[];
  const umpire=sport==='baseball'||sport==='tennis';
  const title=umpire?'Umpires':sport==='soccer'?'Referee':'Match officials';
  function row(person,letter,secondary,mark=''){
    const flag=mark?'<i class="'+mark+'" aria-label="'+(mark==='ban'?'Suspension':'Injury')+'">'+(mark==='ban'?'':'✚')+'</i>':'';
    return '<div class="staff-row"><b class="jersey">'+escape(letter)+flag+'</b><span>'+escape(person.name)+(secondary?'<small>'+escape(secondary)+'</small>':'')+'</span></div>';
  }
  function card(label,body){
    return '<section class="team-box staff-box"><h3>'+label+'</h3>'+(body||'<small class="unreported">Not reported for this match</small>')+'</section>';
  }
  function columns(field){
    const groups=teams.map((team,i)=>{
      const entries=d.people?.sides?.[i]?.[field]||[];
      return entries.map(p=>field==='coaches'?row(p,'M',p.country||p.role):row(p,p.number||'–',p.detail,p.banned?'ban':'injury')).join('');
    });
    if(!groups.some(Boolean))return '';
    return '<div class="team-cols">'+groups.map((html,i)=>'<div><strong class="staff-team">'+escape(teams[i].name)+'</strong>'+(html||'<small class="unreported">Not reported</small>')+'</div>').join('')+'</div>';
  }
  const referees=officials.map(p=>row(p,umpire?'U':'R',[p.role,p.country].filter(Boolean).join(' · '))).join('');
  const injuries=columns('absences'),coaches=columns('coaches');
  const source=d.teamNews?'<p class="source-note">Pre-match team news · <a href="https://www.bundesliga.com/de/bundesliga/news/voraussichtliche-aufstellungen-13-spieltag-ausfalle-verletzungen-sperren-40358" target="_blank" rel="noopener">Bundesliga</a> · <a href="https://app.fcbayern.com/en/news/matchpreviews/2026/12/preview-hoffenheim-bayern-bundesliga-matchday-13" target="_blank" rel="noopener">FC Bayern</a></p>':'';
  const missing=[!referees&&title,!injuries&&'Injuries &amp; Suspensions',!coaches&&'Coaches'].filter(Boolean);
  return (referees?card(title,referees):'')+(injuries?card('Injuries &amp; Suspensions',injuries):'')+(coaches?card('Coaches',coaches):'')+source+
    (missing.length?'<p class="source-note">'+(d.partial?'Checking match details…':'Unavailable for this fixture · '+missing.join(' · '))+'</p>':'');
}
function sportRoster(d,sport){
  if(sport==='soccer')return formations(d);
  const sides=d.event.teams.map(t=>d.squads.find(s=>s.id!=null&&String(s.id)===String(t.id))||d.squads.find(s=>s.name===t.name));
  if(!sides.some(s=>s?.players?.length))return '';
  const starters=sides.some(s=>s?.players?.some(p=>p.starter));
  const labels={basketball:['Starters','Bench'],baseball:['Starting line-up','Reserves'],hockey:['Starters','Reserves'],football:['Starters','Reserves']};
  const groups=starters?labels[sport]||['Starters','Reserves']:[sport==='tennis'?'Players':'Roster'];
  return groups.map((title,i)=>{
    const cols=sides.map(s=>(s?.players||[]).filter(p=>!starters||!!p.starter===(i===0)).map(p=>{
      const stats=sport==='basketball'?['PTS','REB','AST','MIN'].filter(k=>p.box?.[k]!=null).map(k=>escape(p.box[k])+' '+k).join(' · '):'';
      return '<div class="staff-row"><b class="jersey">'+escape(p.number??p.position??'–')+'</b><span>'+escape(p.name)+'<small>'+escape(p.position)+' </small>'+(stats?'<small>'+stats+'</small>':'')+'</span></div>';
    }).join(''));
    return cols.some(Boolean)?'<section class="team-box staff-box"><h3>'+title+'</h3><div class="team-cols">'+cols.map((col,j)=>'<div><strong class="staff-team">'+escape(d.event.teams[j].name)+'</strong>'+(col||'—')+'</div>').join('')+'</div></section>':'';
  }).join('');
}
function leagueTable(d,sport){
  const tennis=sport==='tennis';
  const sets=Math.max(0,...d.event.teams.map(t=>t.sets?.length||0));
  const fields={
    basketball:{wins:'W',losses:'L',pct:'PCT',gamesBehind:'GB',streak:'STRK'},
    baseball:{wins:'W',losses:'L',pct:'PCT',gamesBehind:'GB',streak:'STRK'},
    hockey:{gamesPlayed:'GP',wins:'W',losses:'L',ot:'OTL',points:'PTS',pointDifferential:'DIFF'},
    football:{wins:'W',losses:'L',ties:'T',pct:'PCT',pointDifferential:'DIFF'},
    soccer:{gamesPlayed:'P',wins:'W',ties:'D',losses:'L',pointDifferential:'GD',points:'Pts'},
    tennis:Object.fromEntries(Array.from({length:sets},(_,i)=>['set'+i,'S'+(i+1)]))
  }[sport];
  const groups=new Map();
  const valid=x=>x!=null&&!['','-','–','—'].includes(String(x));
  for(const t of tennis?d.event.teams:d.table||[]){
    const row={...t,ot:t.overtimeLosses??t.otLosses,pointDifferential:t.pointDifferential??t.differential,pct:t.winPercent??t.winPercentage};
    if(tennis)t.sets?.forEach((v,i)=>row['set'+i]=v);
    const w=Number(t.wins),l=Number(t.losses),ties=sport==='football'?Number(t.ties||0):0;
    if(!valid(row.pct)&&valid(t.wins)&&valid(t.losses)&&w+l+ties>0)row.pct=((w+ties/2)/(w+l+ties)).toFixed(3).replace(/^0/,'');
    const group=t.group||'';
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push(row);
  }
  return [...groups].map(([group,rows])=>{
    const columns=Object.entries({rank:tennis?'Rank':'#',name:tennis?'Player':'Team',...fields}).filter(([k])=>rows.some(r=>valid(r[k])));
    if(columns.length<2)return '';
    return (group?'<h3 class="division">'+escape(group)+'</h3>':'')+'<div class="standings"><table><thead><tr>'+columns.map(([,v])=>'<th>'+v+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr class="'+(!tennis&&d.event.teams.some(t=>t.id!=null&&String(t.id)===String(row.id))?'in-match':'')+'">'+columns.map(([k])=>'<td>'+escape(row[k]??'–')+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  }).join('');
}
function sportsHub(panel,q,signal){
  const sections={live:'Live now',matches:'Matches',leagues:'Leagues',news:'Sports news',aggregate:'Highlights & replays'};
  const section=Object.hasOwn(sections,q.get('feed'))?q.get('feed'):'live';
  const page=Math.max(1,parseInt(q.get('p'),10)||1);
  panel.innerHTML='<nav class="report-tabs" aria-label="Sports coverage">'+Object.entries(sections).map(([key,label])=>'<a '+(key===section?'aria-current="page"':'')+' href="'+link(q,{feed:key,p:null,providerLeague:null})+'">'+label+'</a>').join('')+'</nav><section class="panel"><h2>'+sections[section]+'</h2><div data-results></div></section>';
  const results=panel.querySelector('[data-results]');
  async function refresh(){
    try{
      const params={page,perPage:20};
      if(section==='matches'){params.date=q.get('date');if(q.get('providerLeague'))params.leagueId=q.get('providerLeague')}
      const d=await providerFeed(section,params,signal);
      if(signal.aborted)return;
      let html='';
      if(section==='live'||section==='matches'){
        for(const m of d.matches||d.live||[]){
          if(!m.id)continue;
          html+='<a class="fixture-card" href="'+link(q,{provider:String(m.id)})+'"><span>'+escape(m.league)+'</span><strong>'+escape(m.home?.name||m.home)+' · '+escape(m.away?.name||m.away)+'</strong><span>'+escape(m.score||m.status)+'</span></a>';
        }
      }else if(section==='leagues'){
        for(const l of d.leagues||[])html+='<a class="chip" href="'+link(q,{feed:'matches',providerLeague:String(l.id||l.leagueId),p:null})+'">'+escape(l.name||l.league||l.title)+'</a> ';
      }else if(section==='news'){
        for(const n of d.news||d.items||[])html+='<article><h3>'+escape(n.title)+'</h3><p>'+escape(n.summary||n.description)+'</p></article>';
      }else{
        const clips=[...(d.highlights||[]),...(d.replays||[]),...(d.matches||[]).flatMap(m=>[...(m.highlights||[]),...(m.replays||[])])];
        const seen=new Set();
        for(const clip of clips){const u=videoUrl(clip.url||clip.path);if(u?.protocol!=='https:'||seen.has(u.href))continue;seen.add(u.href);
          html+='<article><h3>'+escape(clip.title||'Match video')+'</h3><video controls playsinline preload="none" style="width:100%;max-height:60vh" src="'+escape(u.href)+'"></video></article>'}
      }
      results.innerHTML=(html||'<p>No entries listed right now.</p>')+(page>1?'<a class="chip" href="'+link(q,{p:String(page-1)})+'">Previous</a> ':'')+(d.hasMore?'<a class="chip" href="'+link(q,{p:String(page+1)})+'">Next</a>':'');
    }catch{if(!signal.aborted&&!results.childElementCount)results.textContent='Sports coverage is temporarily unavailable.'}
    if(!signal.aborted&&section!=='aggregate'){const t=setTimeout(refresh,60000);signal.addEventListener('abort',()=>clearTimeout(t),{once:true})}
  }
  results.textContent='Loading…';void refresh();
}
export async function fixturesPage(root,arg){
  active?.abort();active=new AbortController();const signal=active.signal;
  const today=dayOf(Date.now()),q=new URLSearchParams(arg==='6213559394166621280'?'date=2026-04-21&competition=eng.1&id=740928':arg||'');
  const day=Number.isFinite(Date.parse(q.get('date')))&&/^\d{4}-\d{2}-\d{2}$/.test(q.get('date'))?q.get('date'):today;q.set('date',day);
  root.innerHTML='<section class="page sports-page"><h1>Match centre</h1><p>Loading fixtures…</p></section>';
  try{
    configs??=await json('/sports/leagues.json?v=114',signal);const league=q.get('league'),sport=q.get('sport');
    if(q.has('provider')){
      const id=q.get('provider');
      const detail=await providerFeed('stream',{matchId:id},signal);
      if(signal.aborted)return;
      const m=detail.match;
      if(String(m?.id)!==id)throw Error();
      root.innerHTML='<article class="page sports-page"><a href="'+link(q,{provider:null})+'">Back to sports</a><div class="match-media"></div><header class="scoreboard"><p>'+escape(m.league)+'</p><h1>'+escape(m.home)+' · '+escape(m.away)+'</h1><div class="result"><strong>'+escape(m.score)+'</strong><span>'+escape(providerResult(m)||m.status)+'</span></div></header><section class="report-body"></section></article>';
      const media=root.querySelector('.match-media');
      const stateOf=row=>providerResult(row)==='Full time'?'post':providerResult(row)==='LIVE'?'in':'pre';
      let state=stateOf(m);
      mediaActions(media,{event:{state}},signal,id);
      followScoreboard(signal,async()=>(await providerFeed('stream',{matchId:id},signal)).match,latest=>{
        if(String(latest.id)!==id)return;
        if(stateOf(latest)!==state&&!media.querySelector('video')){state=stateOf(latest);mediaActions(media,{event:{state}},signal,id)}
        root.querySelector('.result span').textContent=providerResult(latest)||latest.status;
        root.querySelector('.result strong').textContent=latest.score??'–';
      });
      return;
    }
    if(q.has('id') && configs[q.get('competition')||league]){await report(root,q,configs[q.get('competition')||league],signal);return}
    const sports=['Football','Ice hockey','Basketball','Tennis','American football','Baseball'];
    const choice=sports.includes(sport)?sport:configs[league]?.[0]||'Football';
    const entries=Object.entries(configs).filter(([k,v])=>v[0]===choice&&(!league||k===league))
      .sort(([a],[b])=>Number(b==='nga.1')-Number(a==='nga.1'));
    const football=choice==='Football';
    const featured=['eng.league_cup','ksa.1','usa.1','eng.1','nga.1','uefa.champions','eng.fa'];
    const footballOptions=football?Object.entries(configs).filter(([,v])=>v[3]==='soccer')
      .sort(([a,x],[b,y])=>(featured.indexOf(a)+1||999)-(featured.indexOf(b)+1||999)||x[1].localeCompare(y[1]))
      .map(([k,v])=>'<option value="'+escape(k)+'" '+(league===k?'selected':'')+'>'+escape(v[1])+' · '+escape(v[2])+'</option>').join(''):'';
    const live=q.has('live'),savedOnly=q.has('stars');
    const dateLabel=day===today?'Today':day===shift(today,-1)?'Yesterday':day===shift(today,1)?'Tomorrow':longDate(day).replace(/^\w+ /,'');
    const dayLink=n=>link(q,{date:shift(day,n),live:null});
    const chips=sports.map((name,i)=>'<a aria-pressed="'+(name===choice)+'" href="'+link(q,{sport:name,league:null,feed:null,p:null})+'">'+sportIcon(i)+(name==='Ice hockey'?'Hockey':name)+'</a>').join('');
    root.innerHTML=`<section class="page sports-page score-feed">
      <div class="sport-switch" aria-label="Choose sport">${chips}<a aria-pressed="${savedOnly}" href="${link(q,{stars:savedOnly?null:1})}">☆ Favourites</a></div>
      <div class="day-strip">
        <a class="live-filter" aria-pressed="${live}" href="${link(q,{live:live?null:1,date:today})}">LIVE</a>
        <a aria-label="Previous day" href="${dayLink(-1)}">‹</a>
        <a class="day-title" href="${link(q,{date:today,live:null})}">${dateLabel}</a>
        <a aria-label="Next day" href="${dayLink(1)}">›</a>
        <label class="date-button"><b>${Number(day.slice(-2))}</b><input aria-label="Fixture date" type="date" value="${day}"></label>
      </div>
      ${football?'<select class="competition-picker" aria-label="Football competition"><option value="">All football competitions</option>'+footballOptions+'</select>':''}
      ${league?'<a class="return-leagues" href="'+link(q,{league:null})+'">‹ All leagues</a>':''}
      <div id="schedule" aria-live="polite"></div>
      <small class="source-note">Lagos time (WAT) · Match data from ESPN</small>
      <details class="coverage"><summary>Live streams, news &amp; highlights</summary><div></div></details>
    </section>`;
    const coverage=root.querySelector('.coverage');
    coverage.ontoggle=()=>{if(coverage.open&&!coverage.lastElementChild.children.length)sportsHub(coverage.lastElementChild,q,signal)};
    coverage.open=q.has('feed')||q.has('providerLeague');
    const selected=root.querySelector('.sport-switch [aria-pressed=true]');
    if(selected)selected.parentElement.scrollLeft=Math.max(0,selected.offsetLeft-24);
    const competitionPicker=root.querySelector('.competition-picker');
    if(competitionPicker)competitionPicker.onchange=()=>location.hash=link(q,{league:competitionPicker.value||null,live:null,stars:null,competition:null});
    const picker=root.querySelector('input');
    picker.onclick=()=>{try{picker.showPicker?.()}catch{}};
    picker.onchange=e=>{if(e.target.value)location.hash=link(q,{date:e.target.value,live:null})};
    const container=root.querySelector('#schedule'),rows=new Map();
    let incomplete=0,done=0;
    const favKey='sc-fixture-stars:'+teamScope;
    let stars=new Set();
    try{stars=new Set(JSON.parse(localStorage.getItem(favKey)||'[]'))}catch{}
    container.onclick=click=>{
      const star=click.target.closest('[data-star]');
      if(star){
        const key=star.dataset.star;
        if(stars.has(key))stars.delete(key);else stars.add(key);
        try{localStorage.setItem(favKey,JSON.stringify([...stars]))}catch{}
        if(savedOnly)paint();else star.setAttribute('aria-pressed',String(stars.has(key)));
        return;
      }
      const href=click.target.closest('a.fixture-card')?.getAttribute('href');
      if(!href)return;
      const item=new URLSearchParams(href.slice('#sports/'.length)),key=item.get('competition')+'/'+item.get('id');
      try{sessionStorage.setItem('fixture:'+key,JSON.stringify(selectedFixtures.get(key)))}catch{}
    };
    function paint(){
      if(signal.aborted)return;
      let html='';
      const clubs=football?teamPrefs():{};
      const follows=e=>e.teams.some(t=>Object.hasOwn(clubs,teamKey(t)));
      const groups=[...entries].sort(([a],[b])=>Number(rows.get(b)?.events?.some(follows)||false)-Number(rows.get(a)?.events?.some(follows)||false));
      for(const [k,v] of groups){
        const result=rows.get(k);
        const events=(result?.events||[]).filter(e=>dayOf(e.date)===day&&(!live||e.state==='in')&&(!savedOnly||stars.has(k+'/'+e.id)||follows(e))).sort((a,b)=>Number(follows(b))-Number(follows(a))||a.date.localeCompare(b.date));
        if(!events.length)continue;
        html+='<section class="league-group">'+leagueTitle(v,events[0].leagueLogo,link(q,{league:league?null:k}))+events.map(e=>{
          const key=k+'/'+e.id;
          selectedFixtures.set(key,e);
          return `<div class="match-row"><a class="fixture-card" href="${link(q,{competition:k,id:e.id,tab:'summary'})}">
            <span class="fixture-time ${e.state==='in'?'live':''}">${escape(e.state==='in'?e.status||'LIVE':e.state==='post'?'FT':status(e))}</span>
            <span class="both-teams">${e.teams.map(t=>team(t,e.state!=='pre')).join('')}</span></a>
            <button class="star-game" data-star="${escape(key)}" aria-pressed="${stars.has(key)}" aria-label="Favourite ${escape(e.teams.map(t=>t.name).join(' vs '))}"><svg viewBox="0 0 24 24"><path d="m12 2 3 6.5 7 1-5 5 1.2 7-6.2-3.3-6.2 3.3 1.2-7-5-5 7-1Z"/></svg></button></div>`;
        }).join('')+(result.saved?'<small>Saved fixtures</small>':'')+'</section>';
      }
      const note=done<entries.length?'Loading leagues…':incomplete===entries.length&&!html?'The schedule is temporarily unavailable. Try selecting a competition.':!html?savedOnly?'No favourites for this date. Follow teams from a match or tap a star.':live?'No live matches right now.':incomplete?'Some league feeds are unavailable.':league?'No fixtures for this competition on this date. Try another day.':'No fixtures for this date.':incomplete?'Some league feeds are unavailable.':'';
      container.innerHTML=html+(note?'<p class="source-note">'+note+'</p>':'');
    }
    async function refresh(){
      if(signal.aborted)return;
      done=0;incomplete=0;
      if(football&&!league){
        const key='football-all:'+day;
        try{
          let slot=cache.get(key);
          if(!slot||Date.now()-slot.at>45000){
            const data=await json('/api/fixtures?league=football-all&date='+day,signal);
            slot={at:Date.now(),data};cache.set(key,slot);
          }
          const grouped=new Map();
          for(const event of slot.data.events){
            const k=event.competition;
            if(!grouped.has(k))grouped.set(k,{events:[],saved:slot.data.saved});
            grouped.get(k).events.push(event);
          }
          rows.clear();
          for(const [k,v] of grouped)rows.set(k,v);
          if(slot.data.partial)incomplete++;
        }catch{incomplete=entries.length}
        done=entries.length;paint();
      }else await Promise.all(entries.map(async([k])=>{
        const key=k+day;
        try{
          let slot=cache.get(key);
          if(!slot||Date.now()-slot.at>45000){
            const data=await json('/api/fixtures?'+new URLSearchParams({league:k,date:day}),signal);
            slot={at:Date.now(),data};cache.set(key,slot);
          }
          rows.set(k,slot.data);if(slot.data.partial)incomplete++;
        }catch{incomplete++}
        done++;paint();
      }));
      if(!signal.aborted&&day===today){
        if(football)for(const [competition,result] of rows)if(!result.saved)goalUpdates(result.events.map(e=>({...e,competition})),teamPrefs());
        const timer=setTimeout(()=>{if(!document.hidden)refresh();else document.addEventListener('visibilitychange',refresh,{once:true,signal})},60000);
        signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
      }
    }
    paint();await refresh();
  }catch{if(!signal.aborted)root.innerHTML='<section class="page"><h1>Match centre</h1><p class="panel">Match data is temporarily unavailable.</p><a href="'+link(q,{id:null,tab:null,competition:null,provider:null})+'">Browse fixtures</a></section>'}
}
export function leaveFixtures(){active?.abort()}
