function matchPeople(data,teams){
  const list=value=>Array.isArray(value)?value:value?[value]:[];
  const text=value=>typeof value==='string'?value:value?.displayName||value?.name||value?.text||'';
  function person(entry){
    const p=entry.athlete||entry.coach||entry.official||entry;
    const name=text(p)||p.fullName||[p.firstName,p.lastName].filter(Boolean).join(' ');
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
function matchReport(data){
  const box=data.boxscore||{};
  const event=fixture({...data.header,date:data.header.competitions[0].date,status:data.header.competitions[0].status});
  let squads=(data.rosters||[]).map(r=>({id:r.team?.id,name:r.team?.displayName,formation:r.formation,players:(r.roster||[]).map(p=>({name:p.athlete?.displayName,short:p.athlete?.shortName,number:p.jersey,position:p.position?.abbreviation,starter:p.starter}))}));
  if(!squads.some(t=>t.players.length)){
    squads=(box.players||[]).map(t=>{const seen=new Set(),players=[];for(const group of t.statistics||[])for(const p of group.athletes||[]){if(!p.athlete?.id||seen.has(p.athlete.id))continue;seen.add(p.athlete.id);players.push({name:p.athlete.displayName,number:p.athlete.jersey,box:Object.fromEntries((group.labels||[]).map((k,i)=>[k,p.stats?.[i]]).filter(([k])=>["MIN","PTS","REB","AST"].includes(k))),position:p.athlete.position?.abbreviation,starter:p.starter})}return {id:t.team?.id,name:t.team?.displayName,players}});
  }
  const stats=(box.teams||[]).map(t=>({name:t.team?.shortDisplayName||t.team?.displayName,values:(t.statistics||[]).map(s=>({key:s.name,label:s.label||s.displayName||s.name,value:s.displayValue??s.value}))}));
  const plays=(data.keyEvents||data.scoringPlays||[]).map(p=>({
    time:p.clock?.displayValue||p.period?.displayValue,text:p.text||p.type?.text,
    type:p.type?.type,team:p.team?.id,goal:p.scoringPlay,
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
  return {event,squads,stats,plays,commentary,table,meetings,people,highlight,replay,attendance:data.gameInfo?.attendance,officials:people.officials.map(o=>o.name),venue:data.gameInfo?.venue?.fullName||event.venue};
}
async function fixturesApi(url){
  const league=url.searchParams.get('league'),day=url.searchParams.get('date'),id=url.searchParams.get('id');
  if(!Object.hasOwn(leagueMap,league)||!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day))||(id!==null&&!/^\d{1,16}$/.test(id)))return new Response(null,{status:400});
  const base='https://site.api.espn.com/apis/site/v2/sports/'+leagueMap[league][3]+'/'+league+'/';
  const shift=n=>new Date(Date.parse(day)+86400000*n).toISOString().slice(0,10).replaceAll('-','');
  const upstream=id?base+'summary?event='+id:base+'scoreboard?dates='+shift(0);
  try{
    async function load(address,timeout=8500){
      const response=await fetch(address,{signal:AbortSignal.timeout(timeout),cf:{cacheEverything:true,cacheTtl:60}});
      if(!response.ok)throw Error();
      return response.json();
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
      if(url.searchParams.get('lineups')==='1')await supplementLineups(report,base,load,leagueMap[league][3]);
      return Response.json(report,{headers:{'Cache-Control':'public, max-age=60'}});
    }
    const days=[shift(-1),shift(0),shift(1)];
    const responses=await Promise.allSettled(days.map(day=>load(base+'scoreboard?dates='+day)));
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
