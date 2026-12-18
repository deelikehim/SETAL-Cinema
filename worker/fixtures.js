function matchPeople(data,teams){
  const list=value=>Array.isArray(value)?value:value?[value]:[];
  const text=value=>typeof value==='string'?value:value?.displayName||value?.name||value?.text||'';
  function person(entry){
    const p=entry.athlete||entry.player||entry.coach||entry.official||entry;
    if(typeof p==='string')return {name:p};
    const name=text(p)||p.fullName||p.playerName||[p.firstName,p.lastName].filter(Boolean).join(' ');
    return {name,country:text(p.nationality)||text(p.country)||p.flag?.alt||'',role:text(entry.position)||text(entry.role)||text(entry.type)};
  }
  const contest=data.header?.competitions?.[0]||data;
  const officials=list(data.gameInfo?.officials||contest.officials||data.officials).map(person).filter(p=>p.name);
  const sides=teams.map(team=>{
    const matches=g=>{
      const id=g.team?.id??g.teamId??g.athlete?.team?.id??g.athlete?.id??g.id;
      if(team.id!=null&&id!=null)return String(id)===String(team.id);
      return !!team.name&&[g.team?.displayName,g.athlete?.displayName,g.displayName].includes(team.name);
    };
    const coaches=[],absences=[];
    function addCoach(entry){
      const coach=person(entry);
      if(coach.name&&!coaches.some(c=>c.name===coach.name))coaches.push(coach);
    }
    function addAbsence(entry,suspended=false){
      const p=person(entry);
      if(!p.name)return;
      const type=text(entry.details?.type)||text(entry.type);
      const reason=text(entry.reason)||text(entry.details?.detail)||type||text(entry.description);
      const status=text(entry.status);
      if(/^(active|healthy|cleared)$/i.test(status))return;
      const banned=suspended||/suspension|suspended|red card|disciplin/i.test(reason+' '+status);
      const detail=[reason,status].filter((s,i,a)=>s&&a.indexOf(s)===i).join(' · ')||(banned?'Suspended':'Injury');
      if(!absences.some(a=>a.name===p.name&&a.detail===detail))absences.push({name:p.name,number:entry.athlete?.jersey||entry.jersey,detail,banned});
    }
    const groups=[...list(contest.competitors),...list(data.rosters),...list(data.boxscore?.teams),...list(data.injuries),...list(data.suspensions),...list(data.coaches)];
    for(const group of groups.filter(matches)){
      const participant=group.team||group.athlete||{};
      for(const coach of list(group.coaches||group.coach||group.manager||participant.coaches||participant.coach))addCoach(coach);
      if(list(data.coaches).includes(group)&&!group.coach&&!group.coaches)addCoach(group);
      for(const injury of list(group.injuries||participant.injuries))addAbsence(injury.athlete?injury:{...injury,athlete:group.athlete});
      for(const suspension of list(group.suspensions||participant.suspensions))addAbsence(suspension,true);
      if(group.athlete&&list(data.suspensions).includes(group))addAbsence(group,true);
      if(group.athlete&&list(data.injuries).includes(group))addAbsence(group);
      for(const player of list(group.roster)){
        if(player.suspended||/suspended/i.test(text(player.status)))addAbsence(player,true);
        for(const injury of list(player.injuries||player.athlete?.injuries))addAbsence({...injury,athlete:player.athlete,jersey:player.jersey});
      }
    }
    return {coaches,absences};
  });
  return {officials,sides};
}
async function supplementLineups(report,base,load,sport){
  const event=report.event;
  if(event.state==='post'||Math.abs(Date.parse(event.date)-Date.now())>36*3600000)return;
  await Promise.all(event.teams.slice(0,2).map(async(team,i)=>{
    const side=report.people.sides[i];
    if(!/^\d+$/.test(team.id)||(side.coaches.length&&side.absences.length))return;
    try{
      const roster=await load(base+'teams/'+team.id+'/roster',3000);
      if(String(roster.team?.id)!==String(team.id))return;
      const staff=(Array.isArray(roster.coach)?roster.coach:[]).filter(c=>c.active!==false);
      const coaches=staff.filter(c=>c.active===true||c.isCurrent===true||c.isHeadCoach===true);
      if(!coaches.length&&sport!=='soccer'&&staff.length===1)coaches.push(staff[0]);
      const athletes=(roster.athletes||[]).flatMap(g=>g.items||[g]);
      const injuries=athletes.flatMap(a=>(a.injuries||[]).filter(x=>{
        const age=Date.now()-Date.parse(x.date);
        return age>=0&&age<7*86400000;
      }).map(x=>({...x,athlete:a})));
      const extra=matchPeople({rosters:[{team,coaches,injuries}]},[team]).sides[0];
      if(!side.coaches.length)side.coaches=extra.coaches;
      if(!side.absences.length)side.absences=extra.absences;
    }catch{} // A missing team roster must not hide the match report.
  }));
}
function fixture(event){
  const contest=event.competitions?.[0];
  if(!contest)return null;
  return {id:event.id,date:event.date,state:event.status?.type?.state,status:event.status?.type?.shortDetail,venue:contest.venue?.fullName,teams:contest.competitors.map(t=>({id:t.team?.id,name:t.team?.displayName||t.team?.name,logo:t.team?.logo||t.team?.logos?.[0]?.href,score:t.score?.displayValue??t.score,homeAway:t.homeAway}))};
}
function soccerRating(player){
  const raw=player.rating??player.athlete?.rating??(Array.isArray(player.stats)?player.stats.find(s=>/^(playerRating|matchRating|rating)$/i.test(s.name))?.value:null);
  const n=Number(raw?.value??raw);
  return n>0&&n<=10?n:undefined;
}
function matchReport(data){
  const box=data.boxscore||{};
  const event=fixture({...data.header,date:data.header.competitions[0].date,status:data.header.competitions[0].status});
  let squads=(data.rosters||[]).map(r=>({id:r.team?.id,name:r.team?.displayName,formation:r.formation,players:(r.roster||[]).map(p=>({rating:soccerRating(p),motm:p.manOfTheMatch===true||p.playerOfTheMatch===true,id:p.athlete?.id,name:p.athlete?.displayName,short:p.athlete?.shortName,number:p.jersey,position:p.position?.abbreviation,starter:p.starter}))}));
  if(!squads.some(t=>t.players.length)){
    squads=(box.players||[]).map(t=>{const seen=new Set(),players=[];for(const group of t.statistics||[])for(const p of group.athletes||[]){if(!p.athlete?.id||seen.has(p.athlete.id))continue;seen.add(p.athlete.id);players.push({name:p.athlete.displayName,number:p.athlete.jersey,box:Object.fromEntries((group.labels||[]).map((k,i)=>[k,p.stats?.[i]]).filter(([k])=>["MIN","PTS","REB","AST"].includes(k))),position:p.athlete.position?.abbreviation,starter:p.starter})}return {id:t.team?.id,name:t.team?.displayName,players}});
  }
  const stats=(box.teams||[]).map(t=>({name:t.team?.shortDisplayName||t.team?.displayName,values:(t.statistics||[]).map(s=>({key:s.name,label:s.label||s.displayName||s.name,value:s.displayValue??s.value}))}));
  const plays=(data.keyEvents?.length?data.keyEvents:data.scoringPlays||[]).map(p=>({
    time:p.clock?.displayValue||p.period?.displayValue,text:p.text||p.type?.text,
    type:p.type?.type,team:p.team?.id,goal:p.scoringPlay,
    participantIds:(p.participants||[]).filter(x=>x.athlete?.displayName).map(x=>x.athlete.id),
    names:(p.participants||[]).map(x=>x.athlete?.displayName).filter(Boolean)
  })).filter(p=>p.text);
  const commentary=(data.commentary||[]).map(p=>({time:p.time?.displayValue,text:p.text})).filter(p=>p.text);
  const table=(data.standings?.groups||[]).flatMap((g,index)=>(g.standings?.entries||[]).map(row=>({
    group:g.header||g.standings?.displayName||(data.standings.groups.length>1?'Group '+(index+1):''),name:row.team?.displayName||row.team?.name||row.team,id:row.team?.id??row.id,
    ...Object.fromEntries((row.stats||[]).filter(x=>['rank','gamesPlayed','wins','ties','losses','pointDifferential','points','winPercent','winPercentage','gamesBehind','overtimeLosses','otLosses','streak','differential'].includes(x.name)).map(x=>[x.name,x.displayValue??x.value]))
  })));
  const meetings=(data.seasonseries||[]).filter(s=>s.type==='head-to-head').flatMap(s=>(s.events||[]).filter(x=>x.date&&x.competitors?.length===2).map(x=>({
    date:x.date,teams:x.competitors.map(t=>({name:t.team?.displayName,score:t.score?.displayValue??t.score}))
  })));
  const people=matchPeople(data,event.teams);
  const clips=(data.videos||[]).map(v=>{
    const src=v.links?.source||{};
    const url=[src.HD,src.full,src.mezzanine,src.HLS,src].map(x=>x?.href).find(u=>/^https:\/\/.+\.(mp4|m3u8|webm)(\?|$)/i.test(u));
    return {url,poster:v.thumbnail,title:v.headline||'Match clip'};
  }).filter(v=>v.url);
  const replay=clips.find(v=>/full (game|match) replay/i.test(v.title));
  const highlight=clips.find(v=>v!==replay&&/highlights|recap/i.test(v.title))||clips.find(v=>v!==replay);
  const award=data.playerOfTheMatch||data.manOfTheMatch||data.gameInfo?.playerOfTheMatch;
  const motm=award?.athlete?.displayName||award?.displayName||award?.name||(typeof award==='string'?award:undefined);
  return {event,motm,squads,stats,plays,commentary,table,meetings,people,highlight,replay,attendance:data.gameInfo?.attendance,officials:people.officials.map(o=>o.name),venue:data.gameInfo?.venue?.fullName||event.venue};
}
// ESPN groups the football board by US date. Include the preceding board
// for overnight matches, then trim to a single Lagos calendar day.
async function footballBoard(day,load){
  const start=Date.parse(day+'T00:00:00+01:00');
  const codes=new Map(Object.entries(leagueMap).filter(([,v])=>v[3]==='soccer'&&v[4]).map(([k,v])=>[String(v[4]),k]));
  const boards=await Promise.allSettled([-1,0].map(async offset=>{
    const date=new Date(Date.parse(day)+offset*86400000).toISOString().slice(0,10).replaceAll('-','');
    const base='https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?';
    const board=await load(base+'dates='+date+'&limit=1000',5000)
      .catch(()=>load(base+'limit=1000&dates='+date,4500));
    if(!Array.isArray(board?.events))throw Error('Missing football board');
    return board.events;
  }));
  const matches=new Map();
  let partial=false;
  for(const board of boards){
    if(board.status==='rejected'){partial=true;continue}
    for(const raw of board.value){
      const time=Date.parse(raw.date);
      if(!(time>=start&&time<start+86400000))continue;
      const code=codes.get(raw.uid?.match(/~l:(\d+)~/)?.[1]);
      if(!code||!raw.id||raw.competitions?.[0]?.competitors?.length!==2){partial=true;continue}
      const event=fixture(raw);
      event.leagueLogo=leagueMap[code][5];
      event.competition=code;
      matches.set(code+'/'+event.id,event);
    }
  }
  if(boards.every(b=>b.status==='rejected'))throw Error('Football unavailable');
  return {events:[...matches.values()],partial};
}
async function fixturesApi(url,env){
  const league=url.searchParams.get('league'),day=url.searchParams.get('date'),id=url.searchParams.get('id');
  const combined=league==='football-all'&&id===null;
  if((!combined&&!Object.hasOwn(leagueMap,league))||!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day))||(id!==null&&!/^\d{1,16}$/.test(id)))return new Response(null,{status:400});
  const base='https://site.api.espn.com/apis/site/v2/sports/'+leagueMap[league]?.[3]+'/'+league+'/';
  const shift=n=>new Date(Date.parse(day)+86400000*n).toISOString().slice(0,10).replaceAll('-','');
  const upstream=id?base+'summary?event='+id:base+'scoreboard?dates='+shift(0);
  try{
    async function load(address,timeout=8500){
      const response=await fetch(address,{signal:AbortSignal.timeout(timeout),cf:{cacheEverything:true,cacheTtl:60}});
      if(!response.ok)throw Error();
      return response.json();
    }
    if(combined){
      const board=await footballBoard(day,load);
      if(url.searchParams.get('scores')==='1')return Response.json({events:board.events.filter(e=>e.state==='in'||e.state==='post'&&Date.now()-Date.parse(e.date)<4*3600000).map(({id,date,state,competition,teams})=>({id,date,state,competition,teams:teams.map(({id,name,score})=>({id,name,score}))}))},{headers:{'Cache-Control':'public,max-age=45'}});
      return Response.json(board,{headers:{'Cache-Control':board.partial?'no-store':'public, max-age=45'}});
    }
    if(leagueMap[league][3]==='tennis'){
      const board=await load(upstream.replace(/summary.*/, 'scoreboard?dates='+shift(0)));
      const events=(board.events||[]).flatMap(t=>(t.groupings||[]).flatMap(g=>(g.competitions||[])
        .filter(c=>c.competitors?.length===2&&c.date&&c.competitors.every(p=>p.athlete?.displayName))
        .map(c=>({id:c.id,date:c.date,venue:t.name,state:c.status?.type?.state,status:c.status?.type?.shortDetail,
          teams:c.competitors.map(p=>({id:p.id,rank:p.curatedRank?.current??p.rank,sets:p.linescores?.map(x=>x.value),name:p.athlete.displayName,logo:p.athlete.flag?.href,score:p.linescores?.map(x=>x.value).join(' ')}))}))));
      if(!id)return Response.json({events});
      const event=events.find(e=>String(e.id)===id);
      if(!event)return new Response(null,{status:404});
      const contest=board.events.flatMap(t=>(t.groupings||[]).flatMap(g=>g.competitions||[])).find(c=>String(c.id)===id);
      const people=matchPeople(contest,event.teams);
      const squads=event.teams.map(t=>({name:t.name,players:[{name:t.name,position:'Player'}]}));
      return Response.json({event,venue:event.venue,people,squads,officials:people.officials.map(o=>o.name)});
    }
    if(id){
      const report=matchReport(await load(upstream));
      if(String(report.event.id)!==id)throw Error();
      if(url.searchParams.get('clips')==='1'){
        const clips=await hlVideos(env,league,report.event).catch(()=>[]);
        return Response.json({clips},{headers:{'Cache-Control':'public, max-age=300'}});
      }
      if(url.searchParams.get('lineups')==='1')await additionalPeople(report,env,league).catch(()=>{});
      if(url.searchParams.get('lineups')==='1')await supplementLineups(report,base,load,leagueMap[league][3]);
      return Response.json(report,{headers:{'Cache-Control':'public, max-age=60'}});
    }
    const days=[shift(-1),shift(0),shift(1)];
    const responses=await Promise.allSettled(days.map(day=>load(base+'scoreboard?dates='+day+(leagueMap[league][3]==='soccer'?'&limit=1000':''))));
    const events=new Map();let missing=false,saved=false,loaded=false;
    responses.forEach((res,index)=>{
      if(res.status==='fulfilled' && Array.isArray(res.value.events)){
        loaded=true;
        for(const event of res.value.events.map(fixture).filter(Boolean)){
          event.leagueLogo=res.value.leagues?.[0]?.logos?.[0]?.href;
          events.set(event.id,event);
        }
      }else if(sportsSnapshot.coverage?.[league]?.includes(days[index])){
        saved=true;loaded=true;for(const event of sportsSnapshot.scores[league])if(!events.has(event.id))events.set(event.id,event);
      }else missing=true;
    });
    if(!loaded)throw Error();
    return Response.json({events:[...events.values()],partial:missing,saved},{headers:{'Cache-Control':'public, max-age=45'}});
  }catch{
    if(id && league==='eng.1' && id==='740928' && archivedReport)return Response.json({...archivedReport,saved:true});
    if(!id && day>=sportsSnapshot.from && day<=sportsSnapshot.to && sportsSnapshot.coverage?.[league]?.includes(shift(0)))return Response.json({events:sportsSnapshot.scores[league],saved:true});
    return Response.json({error:'League data temporarily unavailable'},{status:503});
  }
}
// Provider IDs are independent of ESPN. Only use a unique pair at the same kickoff.
const hlPending=new Map();
async function hlGet(env,path,ttl){
  const db=env.DB;
  if(!env.HIGHLIGHTLY_API_KEY||!db)return null;
  if(hlPending.has(path))return hlPending.get(path);
  const pending=(async()=>{
    const now=Date.now();
    await db.prepare('CREATE TABLE IF NOT EXISTS sports_cache (k TEXT PRIMARY KEY, value TEXT, expires INTEGER)').run();
    const cached=await db.prepare('SELECT value FROM sports_cache WHERE k=? AND expires>?').bind(path,now).first();
    if(cached)return JSON.parse(cached.value);
    const day=new Date(now).toISOString().slice(0,10);
    const slot=await db.prepare("INSERT INTO sports_cache(k,value,expires) VALUES (?,1,?) ON CONFLICT(k) DO UPDATE SET value=CAST(value AS INTEGER)+1 WHERE CAST(value AS INTEGER)<80 RETURNING value").bind('budget:'+day,now+172800000).first();
    if(!slot)return null;
    const res=await fetch('https://sports.highlightly.net/'+path,{headers:{'x-rapidapi-key':env.HIGHLIGHTLY_API_KEY},redirect:'error',signal:AbortSignal.timeout(6500)});
    if(!res.ok)return null;
    const raw=await res.json(),data=raw.data??raw;
    const rows=Array.isArray(data)?data:[data];
    const result=path.includes('/matches?')?rows.map(({id,date,homeTeam,awayTeam})=>({id,date,homeTeam,awayTeam})):
      path.includes('/highlights?')?rows.map(({type,embedUrl,title,match,category})=>({type,embedUrl,title,matchId:match?.id,category})):
      rows.map(({id,referee,officials,coaches,injuries,suspensions,homeTeam,awayTeam})=>({id,referee,officials,coaches,injuries,suspensions,homeTeam,awayTeam}));
    await db.prepare('DELETE FROM sports_cache WHERE expires<=?').bind(now).run();
    await db.prepare('INSERT OR REPLACE INTO sports_cache(k,value,expires) VALUES (?,?,?)').bind(path,JSON.stringify(result),now+(rows.length?ttl:900)*1000).run();
    return result;
  })().catch(()=>null).finally(()=>hlPending.delete(path));
  hlPending.set(path,pending);
  return pending;
}
function hlName(value){
  const clean=String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\b(tsg|fc|cf|afc|1899|ac|sc|sv|vfb|fsv)\b/g,'').replace(/[^a-z0-9]/g,'');
  return ({bayernmunchen:'bayernmunich',manutd:'manchesterunited',manchesterutd:'manchesterunited',psg:'parissaintgermain',intermilan:'inter',athleticclub:'athleticbilbao',brightonhovealbion:'brighton',tottenhamhotspur:'tottenham',newcastleunited:'newcastle',wolverhamptonwanderers:'wolves'})[clean]||clean;
}
async function hlFixture(env,league,event,clips){
  const sport=leagueMap[league][3];
  let prefix={soccer:'football',basketball:'nba',football:'american-football',baseball:'baseball',hockey:'nhl'}[sport];
  if(league==='wnba'||(clips&&sport==='basketball'&&league!=='nba'))prefix='basketball';
  if(!prefix||!event.date)return null;
  const date=new Date(event.date).toISOString().slice(0,10);
  const filter=sport==='soccer'?'&leagueName='+encodeURIComponent(leagueMap[league][1]):'';
  const matches=await hlGet(env,prefix+'/matches?date='+date+filter,21600);
  const ordered=['home','away'].map((side,i)=>event.teams.find(t=>t.homeAway===side)||event.teams[i]);
  const rows=matches?.filter(m=>/^\d+$/.test(m.id)&&Math.abs(Date.parse(m.date)-Date.parse(event.date))<3*3600000&&
    [m.homeTeam,m.awayTeam].every((t,i)=>t&&[t.name,t.displayName].some(n=>n&&hlName(n)===hlName(ordered[i].name))));
  return rows?.length===1?{prefix,id:rows[0].id,ordered}:null;
}
async function hlVideos(env,league,event){
  const match=await hlFixture(env,league,event,true);
  if(!match)return [];
  const videos=await hlGet(env,match.prefix+'/highlights?matchId='+match.id,7200);
  return (videos||[]).filter(v=>v.type==='VERIFIED'&&String(v.matchId)===String(match.id))
    .sort((a,b)=>Number(b.category==='match-highlights')-Number(a.category==='match-highlights'))
    .flatMap(v=>{
      const id=/^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([a-zA-Z0-9_-]{11})(?:[?#]|$)/.exec(v.embedUrl)?.[1];
      return id?[{id,title:v.title||'Match highlights'}]:[];
    }).slice(0,5);
}
function mergePeople(report,extra){
  if(!report.people.officials.length)report.people.officials=extra.officials;
  report.people.sides.forEach((side,i)=>{
    for(const key of ['coaches','absences']){
      for(const p of extra.sides[i][key])if(!side[key].some(q=>q.name===p.name))side[key].push(p);
    }
  });
  report.officials=report.people.officials.map(p=>p.name);
}
// Editorial records are keyed by competition and fixture, never by current team alone.
// https://www.bundesliga.com/de/bundesliga/news/voraussichtliche-aufstellungen-13-spieltag-ausfalle-verletzungen-sperren-40358
// https://app.fcbayern.com/en/news/matchpreviews/2026/12/preview-hoffenheim-bayern-bundesliga-matchday-13
const matchNotes={'ger.1/401884707':{
  officials:[{name:'Felix Zwayer',country:'Germany'}],
  rosters:[
    {team:{id:'7911'},coach:'Christian Ilzer',injuries:[['Bernardo','Muscle injury'],['De Cat','Meniscus surgery'],['Gendrey','Fibula fracture'],['Hajdari','Meniscus surgery']],suspensions:['Kabak']},
    {team:{id:'132'},coach:'Vincent Kompany',injuries:[['Konrad Laimer','Ankle injury'],['Harry Kane','Ankle injury'],['Ismael Saibari','Ankle injury'],['Manuel Neuer','Foot injury'],['Jamal Musiala','Hamstring injury']],suspensions:['Joshua Kimmich']}
  ]
}};
async function additionalPeople(report,env,league){
  const teams=report.event.teams;
  const notes=matchNotes[league+'/'+report.event.id];
  if(notes){
    mergePeople(report,matchPeople({officials:notes.officials,rosters:notes.rosters.map(r=>({...r,injuries:r.injuries.map(([name,reason])=>({athlete:{name},reason})),suspensions:r.suspensions.map(name=>({athlete:{name}}))}))},teams));
    report.teamNews=true;
  }
  if(report.people.officials.length&&report.people.sides.every(s=>s.coaches.length&&s.absences.length))return;
  const match=await hlFixture(env,league,report.event,false);
  if(!match)return;
  const info=(await hlGet(env,match.prefix+'/matches/'+match.id,report.event.state==='post'?86400:1800))?.[0];
  if(!info||String(info.id)!==String(match.id))return;
  const officials=info.referee?[info.referee]:info.officials;
  const rosters=['homeTeam','awayTeam'].map((key,i)=>{
    const t=info[key]||{},team=match.ordered[i];
    const pick=field=>t[field]??info[field]?.[key]??info[field]?.[i?'away':'home']??(Array.isArray(info[field])?info[field].filter(r=>t.id!=null&&String(r.team?.id??r.teamId)===String(t.id)):[]);
    return {team,coaches:t.coach||t.manager||pick('coaches'),injuries:pick('injuries'),suspensions:pick('suspensions')};
  });
  mergePeople(report,matchPeople({officials,rosters},teams));
}
