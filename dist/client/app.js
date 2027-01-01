const blockSize=1024*1024;
let opening;
function database(){
  if(!opening)opening=new Promise((resolve,reject)=>{
    const req=indexedDB.open('setal-media',1);
    req.onupgradeneeded=()=>{
      req.result.createObjectStore('jobs',{keyPath:'id'});
      req.result.createObjectStore('blocks');
    };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>{opening=null;reject(req.error)};
  });
  return opening;
}
async function readRow(store,key){
  const db=await database();
  return new Promise((resolve,reject)=>{
    const r=db.transaction(store).objectStore(store).get(key);
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
}
async function saveJob(job,block){
  const db=await database();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(['jobs','blocks'],'readwrite');
    if(block)tx.objectStore('blocks').put(block,[job.id,job.bytes-block.byteLength]);
    tx.objectStore('jobs').put(job);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
  });
}
const running=new Map();
const deleting=new Set();
const transferChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('setal-downloads'):null;
function stopDownload(id){
  running.get(id)?.abort();
  transferChannel?.postMessage({action:'stop',id});
}
if(transferChannel)transferChannel.onmessage=({data})=>{
  if(data.action==='stop')running.get(data.id)?.abort();
  if(data.action==='deleted')reportTransfer(data.job);
};
async function deleteDownload(job){
  if(deleting.has(job.id))return;
  deleting.add(job.id);
  try{
    stopDownload(job.id);
    // Wait for the transfer's last write, then remove the metadata and blocks together.
    await navigator.locks.request('setal-transfer-'+job.id,async()=>{
      const db=await database();
      await new Promise((resolve,reject)=>{
        const tx=db.transaction(['jobs','blocks'],'readwrite');
        tx.objectStore('jobs').delete(job.id);
        tx.objectStore('blocks').delete(IDBKeyRange.bound([job.id,0],[job.id,Number.MAX_SAFE_INTEGER]));
        tx.oncomplete=resolve;
        tx.onabort=()=>reject(tx.error);
      });
      const removed={id:job.id,scope:job.scope,deleted:true};
      reportTransfer(removed);
      transferChannel?.postMessage({action:'deleted',job:removed});
    });
  }finally{deleting.delete(job.id)}
}
const changedFile='This copy has changed. Your progress is saved. Delete this download to start a new copy.';
async function transfer(job,signal,report){
  // A resumed file may end partway through an IndexedDB block.
  let base=job.bytes-job.bytes%blockSize;
  let filled=job.bytes-base;
  const buffer=new Uint8Array(blockSize);
  if(filled){
    const tail=await readRow('blocks',[job.id,base]);
    if(tail?.length!==filled)throw Error('Saved data is incomplete. Delete this download and try again.');
    buffer.set(tail);
  }
  async function commit(final=false){
    const size=base+filled;
    if(size===job.bytes&&!final)return;
    const next={...job,bytes:size,done:final};
    if(final)next.total=size;
    await saveJob(next,filled?buffer.slice(0,filled):null);
    Object.assign(job,next);
    if(filled===blockSize){base=size;filled=0}
    report();
  }
  let fullRequest=false,continuing=false;
  while(!job.done){
    signal.throwIfAborted();
    const start=job.bytes;
    // Compare an overlap even when the provider rotates signed URLs or omits ETags.
    const offset=fullRequest?0:continuing?start:Math.max(0,start-32768);
    const headers=offset?{Range:'bytes='+offset+'-'}:{};
    const response=await fetch(job.url,{headers,signal});
    const range=/^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range')||'');
    const partial=response.status===206;
    const validator=response.headers.get('ETag')||response.headers.get('Last-Modified');
    const invalidRange=partial&&(!range||Number(range[1])!==offset||Number(range[2])<offset||Number(range[2])>=Number(range[3]));
    const changedTag=job.validator?.startsWith('"')&&validator?.startsWith('"')&&validator!==job.validator;
    if(offset&&([400,412,416].includes(response.status)||invalidRange||partial&&changedTag)){
      await response.body?.cancel();
      fullRequest=true;
      continue;
    }
    if(!response.ok){
      const message=response.headers.get('Content-Type')?.startsWith('text/plain')?await response.text():'';
      if(!message)await response.body?.cancel();
      throw Error(message.slice(0,180)||'Download unavailable. Try again later.');
    }
    const total=partial?Number(range?.[3]):Number(response.headers.get('Content-Length'))||0;
    if(invalidRange||![200,206].includes(response.status)||!response.body||start&&job.total&&total&&job.total!==total){
      await response.body?.cancel();
      throw Error(invalidRange?'The server returned an invalid file range. Try again later.':changedFile);
    }
    let position=partial?offset:0;
    const limit=partial?Number(range[2])+1:total||job.total;
    const reader=response.body.getReader();
    let previous,previousBase=-1;
    if(start&&position===0)report('Checking saved data');
    try{
      for(;;){
        const {done,value}=await reader.read();
        signal.throwIfAborted();
        if(done)break;
        if(limit&&position+value.length>limit)throw Error(changedFile);
        let at=0;
        // Some hosts ignore Range and send HTTP 200. Verify their prefix without storing it twice.
        while(position<start&&at<value.length){
          const key=position-position%blockSize;
          if(previousBase!==key){
            previous=await readRow('blocks',[job.id,key]);previousBase=key;
          }
          const count=Math.min(value.length-at,start-position,blockSize-position%blockSize);
          for(let i=0;i<count;i++)if(previous?.[position-key+i]!==value[at+i])throw Error(changedFile);
          position+=count;at+=count;
        }
        if(position<start)continue;
        job.total=total||job.total;
        job.validator=validator;
        while(at<value.length){
          const count=Math.min(blockSize-filled,value.length-at);
          buffer.set(value.subarray(at,at+count),filled);
          filled+=count;at+=count;position+=count;
          if(filled===blockSize)await commit();
          signal.throwIfAborted();
        }
      }
      if(!position||position<start||limit&&position!==limit)throw Error('Connection interrupted. Resume to continue.');
      if(partial&&position<=start&&position<total)throw Error('The source returned no new data. Try again later.');
      await commit(!partial||position===total);
      fullRequest=false;continuing=true;
    }finally{
      await reader.cancel().catch(()=>{});
      if(signal.aborted&&base+filled>job.bytes)await commit();
    }
  }
}
const transferScope=()=>viewer?viewer.accountId+'/'+viewer.active.id:'guest';
async function transferId(scope,url){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(scope+' '+url));
  return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
function transferToast(message){
  let toast=document.querySelector('.transfer-toast');
  if(!toast){toast=document.createElement('aside');toast.className='transfer-toast';toast.setAttribute('role','status');document.body.append(toast)}
  toast.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg><span>'+esc(message)+'</span><a href="#downloads">Open Downloads</a>';
  clearTimeout(toast.timer);toast.timer=setTimeout(()=>toast.remove(),6500);
}
function reportTransfer(job){window.dispatchEvent(new CustomEvent('setal-transfer',{detail:job}))}
async function beginTransfer(job,notify){
  await navigator.locks.request('setal-transfer-'+job.id,{ifAvailable:true},async lock=>{
    if(!lock){transferToast('Download is already active');return}
    const existing=await readRow('jobs',job.id);
    if(deleting.has(job.id)||(!notify&&!existing))return;
    job={...job,...existing};
    if(job.done){if(notify)transferToast('Ready to watch');return}
    job.error='';await saveJob(job);
    const controller=new AbortController();running.set(job.id,controller);
    reportTransfer(job);if(notify)transferToast('Download started · Track it here');
    try{await transfer(job,controller.signal,phase=>reportTransfer({...job,phase}))}
    catch(error){if(!controller.signal.aborted)job.error=error.name==='QuotaExceededError'?'Device storage is full.':error.message}
    finally{
      running.delete(job.id);
      const persisted=await readRow('jobs',job.id);
      if(persisted)job={...persisted,error:job.error};
      await saveJob(job);reportTransfer(job);
    }
  });
}
function managedDownloads(el,x){
  const links=[...el.querySelectorAll('a[data-dl]')];if(!links.length)return;
  const label=document.createElement('label'),select=document.createElement('select');
  label.className='download-quality';label.append('Quality ',select);
  const main=links[0],choices=links.map(a=>({url:a.getAttribute('href'),label:a.textContent.replace(/^Download · /,'')}));
  choices.forEach((c,i)=>select.add(new Option(c.label,i)));
  select.selectedIndex=startingQuality(choices.map(c=>({label:c.label.split(' · ')[0]})));
  const update=()=>main.href=choices[select.selectedIndex].url;
  main.before(label);links.slice(1).forEach(a=>a.remove());main.innerHTML=icon('downloads')+'Download';main.className='btn primary';select.onchange=update;update();
  if(!navigator.locks||!window.indexedDB||!('serviceWorker' in navigator)){
    main.addEventListener('click',()=>{el.querySelector('[data-download-status]').textContent='Check your browser’s Downloads for progress.'});
    return;
  }
  el.transferEvents?.abort();
  el.transferEvents=new AbortController();
  el.addEventListener('click',async event=>{
    const a=event.target.closest('a[href]');if(!a)return;
    const u=new URL(a.href);if(u.origin!==location.origin||u.pathname!=='/api/cinebase/download')return;
    event.preventDefault();
    try{
      const scope=transferScope(),url=u.pathname+u.search;
      const job={id:await transferId(scope,url),scope,url:url+'&attempt='+crypto.randomUUID(),title:x.title,titleId:id(x),art:landscapeArt(x),created:Date.now(),bytes:0,total:0,done:false};
      await beginTransfer(job,true);
    }catch{transferToast('Could not start download')}
  },{signal:el.transferEvents.signal});
}
function downloadSize(bytes){
  if(bytes<1024)return bytes+' B';
  if(bytes<1048576)return (bytes/1024).toFixed(1)+' KB';
  return fileSize(bytes/1048576);
}
function episodeLabel(season,episode){
  const pad=n=>String(n).padStart(2,'0');
  return Number(episode)?'S'+pad(season)+' E'+pad(episode):'';
}
function downloadsPage(){
  const suggestions=dailyPicks().filter(x=>pic(x)).slice(0,12);
  app.innerHTML=`<section class="page download-library">
    <div class="dl-header"><a href="#home" aria-label="Back to home">‹</a><h1>Downloads</h1>
      <button data-history aria-expanded="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 4v6h6M3 10a9 9 0 1 1 1 7M12 6v6l4 2"/></svg> History</button>
    </div>
    <div class="dl-history" hidden>${history.map(y=>'<a href="'+detailLink(y,'downloads')+(y.season?'/'+Number(y.season)+'/'+Number(y.episode):'')+'"><strong>'+esc(y.title)+'</strong><small>'+esc([y.label,episodeLabel(y.season,y.episode)].filter(Boolean).join(' · '))+' ›</small></a>').join('')||'<p>No download history for this profile yet.</p>'}</div>
    <div data-device>
      <div data-queue></div>
      <div class="dl-heading"><h2>Downloaded</h2><small data-space></small></div>
      <div class="dl-filters">${['All','Movies','Series'].map((label,i)=>'<button data-kind="'+i+'" aria-pressed="'+(i===0)+'">'+label+'</button>').join('')}</div>
      <div data-complete></div><p data-empty>Loading downloads…</p>
    </div>
    ${suggestions.length?'<h2>For You</h2><div class="dl-picks">'+suggestions.map(x=>'<a href="'+detailLink(x)+'"><img loading="lazy" decoding="async" data-poster-src="'+esc(pic(x))+'" alt="'+esc(x.title)+'"><span>'+esc(x.title)+'</span></a>').join('')+'</div>':''}
  </section>`;
  const root=app.querySelector('[data-device]'),panel=app.querySelector('.dl-history');
  app.querySelector('[data-history]').onclick=event=>{
    panel.hidden=!panel.hidden;
    event.currentTarget.setAttribute('aria-expanded',String(!panel.hidden));
  };
  updateSpace(root);
  deviceDownloads(root).catch(()=>{root.querySelector('[data-empty]').textContent='Device storage is unavailable.'});
}
function updateSpace(root){
  navigator.storage?.estimate?.().then(({quota,usage})=>{
    if(Number.isFinite(quota-usage))root.querySelector('[data-space]').textContent='SCinema is using '+downloadSize(usage||0);
  }).catch(()=>{});
}
async function deviceDownloads(root){
  const scope=transferScope(),queue=root.querySelector('[data-queue]'),complete=root.querySelector('[data-complete]');
  const empty=root.querySelector('[data-empty]'),filters=root.querySelectorAll('[data-kind]');
  const rows=new Map(),samples=new Map();
  let kind='0';
  function filter(){
    let count=0;
    for(const row of complete.children){
      row.hidden=kind!=='0'&&row.dataset.type!==kind;
      if(!row.hidden)count++;
    }
    filters.forEach(button=>button.setAttribute('aria-pressed',String(kind===button.dataset.kind)));
    empty.hidden=!!count;
    empty.textContent=kind==='0'?'Finished downloads will appear here.':'No downloaded '+(kind==='1'?'movies':'series')+' yet.';
  }
  filters.forEach(button=>button.onclick=()=>{kind=button.dataset.kind;filter()});
  if(!window.indexedDB){empty.textContent='Open your browser’s Downloads to view saved files.';return}
  const db=await database();
  const jobs=await new Promise((resolve,reject)=>{const r=db.transaction('jobs').objectStore('jobs').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});
  function render(job){
    if(!root.isConnected||scope!==transferScope()||job.scope!==scope)return;
    if(job.deleted){
      const old=rows.get(job.id);
      old?.querySelector('video')?.pause();
      old?.remove();rows.delete(job.id);samples.delete(job.id);filter();
      updateSpace(root);return;
    }
    const q=new URL(job.url,location.origin).searchParams;
    if(kidsMode()&&!kidsCatalog().some(x=>id(x)===job.titleId||x.subjectId&&String(x.subjectId)===q.get('subjectId')))return;
    let row=rows.get(job.id);
    if(!row){
      row=document.createElement('article');row.className='dl-row';
      const x=records.get(job.titleId)||history.find(h=>id(h)===job.titleId)||records.get(q.get('subjectId'));
      const title=job.title||x?.title||q.get('detailPath')||'Video';
      const art=job.art||(x&&landscapeArt(x));
      const episode=episodeLabel(q.get('season'),q.get('episode'));
      const label=[q.get('quality'),episode].filter(Boolean).join(' · ');
      row.dataset.type=episode?'2':'1';
      row.innerHTML=`<button class="dl-thumb" data-watch aria-label="Watch ${esc(title)}">${art?'<img alt="" src="'+esc(art)+'">':''}${icon('play')}</button>
        <div class="dl-info"><h3>${esc(title)}</h3><small>${esc(label)}</small>
        <progress aria-label="Download progress"></progress><div class="dl-meta"><span></span><span role="status"></span></div></div>
        <div class="dl-controls"><details><summary aria-label="Options for ${esc(title)}">•••</summary><div>
          ${x?'<a href="'+detailLink(x)+'">Title details</a>':''}
          <a data-export>Save file</a><button data-toggle>Watch</button><button data-delete>Delete download</button></div></details>
          <button data-transfer></button></div><p class="dl-error" hidden></p>`;
      const image=row.querySelector('img');
      if(image)image.onerror=()=>{image.onerror=null;if(x&&pic(x)&&pic(x)!==art)image.src=pic(x);else image.remove()};
      const menu=row.querySelector('details');
      menu.ontoggle=()=>{if(menu.open)for(const other of root.querySelectorAll('details[open]'))if(other!==menu)other.open=false};
      row.querySelector('[data-delete]').onclick=async()=>{
        menu.open=false;
        if(!confirm('Delete “'+title+'” '+label+' from this device? This removes the saved video and download progress.'))return;
        row.setAttribute('aria-busy','true');
        const video=row.querySelector('video');
        if(video){video.pause();video.removeAttribute('src');video.load();video.remove()}
        try{await deleteDownload(job)}
        catch{row.removeAttribute('aria-busy');transferToast('Could not delete this download')}
      };
      const watch=row.querySelector('[data-watch]');
      watch.onclick=()=>{
        menu.open=false;
        let video=row.querySelector('video');
        if(!video){
          video=document.createElement('video');video.controls=true;video.playsInline=true;
          video.src=navigator.serviceWorker?.controller?'/local-video/'+job.id:job.url.replace('/download?','/stream?');
          row.append(video);
        }
        for(const other of root.querySelectorAll('video'))if(other!==video)other.pause();
        video.play().catch(()=>{const note=row.querySelector('p');note.hidden=false;note.textContent='Try playing again after more of the video has downloaded.'});
      };
      row.querySelector('[data-toggle]').onclick=watch.onclick;
      const save=row.querySelector('[data-export]');
      save.href='/local-video/'+job.id;save.download=[title,episode,q.get('quality')].filter(Boolean).join(' ')+'.mp4';
      rows.set(job.id,row);
    }
    const target=job.done?complete:queue;
    if(row.parentElement!==target){target.prepend(row);filter()}
    const active=running.has(job.id),btn=row.querySelector('[data-transfer]'),progress=row.querySelector('progress');
    const state=job.done?'Ready':job.error?'Retry':active?'Downloading':'Paused';
    row.dataset.state=state;
    progress.hidden=job.done;
    if(job.total){progress.max=job.total;progress.value=job.bytes}else progress.removeAttribute('value');
    row.querySelector('.dl-meta span').textContent=downloadSize(job.bytes)+(job.total&&!job.done?' / '+downloadSize(job.total):'');
    let caption=state;
    if(active&&!job.done&&job.total){
      const now=performance.now(),sample=samples.get(job.id);
      if(!sample)samples.set(job.id,{at:now,bytes:job.bytes});
      else if(now-sample.at>=2000&&job.bytes>sample.bytes){
        const seconds=Math.ceil((job.total-job.bytes)*(now-sample.at)/(job.bytes-sample.bytes)/1000);
        if(seconds>0)caption=seconds<60?seconds+'s left':seconds<3600?Math.ceil(seconds/60)+'m left':Math.floor(seconds/3600)+'h '+Math.floor(seconds%3600/60)+'m left';
      }
    }else samples.delete(job.id);
    row.querySelector('[role=status]').textContent=job.phase||caption;
    const note=row.querySelector('p');
    if(job.error){note.textContent=job.error;note.hidden=false}
    else if(note.dataset.transferError)note.hidden=true;
    note.dataset.transferError=job.error?'yes':'';
    const watch=row.querySelector('[data-watch]');
    watch.disabled=row.querySelector('[data-toggle]').disabled=!job.bytes;
    row.querySelector('[data-export]').hidden=!job.done||!navigator.serviceWorker?.controller;
    btn.disabled=active&&running.get(job.id).signal.aborted;
    btn.setAttribute('aria-label',job.done?'Play':active?'Pause':'Resume');
    btn.innerHTML=job.done?'Play':active?'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>':icon('downloads');
    btn.onclick=()=>{row.querySelector('details').open=false;if(job.done)watch.click();else if(active){btn.disabled=true;stopDownload(job.id)}else beginTransfer(job,false).catch(()=>transferToast('Could not resume download'))};
  }
  for(const j of jobs.sort((a,b)=>(a.created||0)-(b.created||0))){
    if(!j.scope && j.id===await transferId(scope,j.url)){j.scope=scope;j.titleId=new URL(j.url,location.origin).searchParams.get('subjectId')}
    render(j);
  }
  filter();
  if(!root.isConnected)return;
  const onUpdate=e=>render(e.detail);
  window.addEventListener('setal-transfer',onUpdate);
  window.addEventListener('hashchange',()=>window.removeEventListener('setal-transfer',onUpdate),{once:true});
}
import {setTeamScope,fixturesPage,leaveFixtures,switchMatchTab} from '/sports.js?v=114';
const app=document.querySelector('#app'), nav=document.querySelector('#nav');
const icons={downloads:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',search:'<circle cx="10" cy="10" r="7"/><path d="m15.5 15.5 5 5"/>',play:'<path fill="currentColor" stroke="none" d="m6 3 15 9-15 9z"/>',plus:'<path d="M12 4v16M4 12h16"/>',check:'<path d="m4 12 5 5L20 6"/>'};
Object.assign(icons,{
  home:'<path d="m3 10 9-7 9 7v11h-6v-7H9v7H3z"/>',
  movies:'<rect x="3" y="5" width="18" height="15" rx="3"/><path d="M3 10h18M6 5l3 5m3-5 3 5"/>',
  'new-releases':'<rect x="2" y="4" width="20" height="15" rx="3"/><path d="m10 8 5 3.5-5 3.5z"/>',
  series:'<rect x="2" y="4" width="20" height="14" rx="3"/><path d="M8 21h8"/>',
  sports:'<path d="M8 3h8v5c0 5-2 7-4 7s-4-2-4-7zM8 5H4v2c0 3 2 5 5 5m7-7h4v2c0 3-2 5-5 5m-3 3v5m-4 1h8"/>',
  watchlist:'<path d="M5 4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17l-7-4-7 4z"/>'
});
const icon=k=>'<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">'+icons[k]+'</svg>';

const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const safe=v=>{try{const u=new URL(v);return /^https?:$/.test(u.protocol)?u.href:''}catch{return ''}};
function read(k,d){try{return JSON.parse(localStorage.getItem(k))??d}catch{return d}}
const cached=await fetch('/catalog.json').then(r=>r.json()), records=new Map(), library=[], history=[];
let home=cached.home,feature=0,genre='All',epoch=0,timer,results=[],lastQuery='',searchState='',lookup=0;
const remember=x=>{const recordKey=x?.catalogKey||x?.subjectId;if(!recordKey)return;let old=records.get(String(recordKey))||{};records.set(String(recordKey),{...old,...x,detailPath:x.detailPath||old.detailPath})};
[...(cached.recent||[]),...(cached.kidsClassics||[]),...cached.worldCinema,...cached.nollywood,...cached.bollywood,...cached.africa,...cached.asia,...cached.search,...home].forEach(remember);
let featured=[];
const synopses={'Kingdom of the Planet of the Apes':'Generations after Caesar, a young ape sets out on a journey that will reshape the future of apes and humans alike.','Wednesday':'At Nevermore Academy, Wednesday Addams follows a trail of strange murders while learning to master her psychic gifts.','Stranger Things':'In Hawkins, Indiana, a missing boy leads his friends into a mystery that reaches far beyond their quiet town.','The Lord of the Rings: The Rings of Power':'Across Middle-earth, an ancient evil begins to stir as unlikely allies face a rising darkness.'};
Object.assign(synopses,{
  'Zootopia 2':'Judy Hopps and Nick Wilde follow a mysterious reptile into unfamiliar corners of Zootopia.',
  'GOAT':'A young goat earns a shot at playing roarball alongside some of the fiercest animals in the sport.',
  'Wolf King':'A shepherd discovers he can transform into a wolf and gets drawn into a struggle for the throne.',
  'Super Cube':'An ordinary student gains extraordinary abilities after a mysterious cube enters his life.',
  'The Demon Hunter':'Meng Chuan trains to protect the people he loves in a world threatened by demons.',
  'Predator: Killer of Killers':'Three warriors from different eras face a hunter whose weapons outmatch their own.',
  "Ron's Gone Wrong":"A boy befriends a malfunctioning robot that has to learn what being a friend really means.",
  'A Working Man':'A construction worker draws on his military past when his employer’s daughter disappears.',
  'The Old Guard 2':'Andy and her fellow immortal warriors face a threat that forces them to reckon with their past.',
  'Thunderbolts*':'A group of outsiders caught in a deadly trap must decide whether they can trust one another.',
  'Mission: Impossible - The Final Reckoning':'Ethan Hunt and his team race to stop an artificial intelligence capable of turning nations against each other.'
});
const gateway=new URL('/api/movie/',location.origin);
async function request(action,params={},version='MovieBox-pro'){let u=new URL(version,gateway);u.search=new URLSearchParams({action,...params});let r=await fetch(u,{signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('Provider unavailable');let j=await r.json();if(j.success===false||Number(j.statusCode)>=400)throw Error('Provider unavailable');return j}
function nodes(j){return [j,j?.data,j?.data?.data,j?.data?.data?.data].filter(Boolean)}
function arr(j,keys){for(let n of nodes(j))for(let k of keys)if(Array.isArray(n[k]))return n[k];return []}
const id=x=>String(x.catalogKey||x.subjectId),key=x=>encodeURIComponent(id(x)),kind=x=>x.subjectType===2?'Series':x.subjectType===1?'Movie':'Video',year=x=>(x.releaseDate||x.year||'').slice(0,4),tags=x=>(x.genre||'').split(',').filter(Boolean),pic=x=>x.poster||safe(x.cover?.url)||safe(x.thumbnail);
const localCredits={
  "3055995938545224392": {
    "cast": [
      "Kim Woo-bin",
      "Eun-Su Seo",
      "Seo Hyun-woo"
    ],
    "seasons": 1,
    "episodes": 4
  },
  "4907587839141506760": {
    "cast": [
      "Xing Zhaolin",
      "Zhang Wanying",
      "Zhang Xin"
    ],
    "seasons": 1,
    "episodes": 24
  },
  "2138283292792080304": {
    "cast": [
      "Jean Michel Basquiat",
      "Lisane Basquiat",
      "Jeanine Heriveaux"
    ],
    "duration": 5700
  },
  "7061431749590901408": {
    "cast": [
      "Mainak Banerjee",
      "Virendra Saxena",
      "Pramod Pathak"
    ],
    "duration": 6060
  },
  "4618193101650384576": {
    "cast": [
      "Shraddha Kapoor",
      "Akshara Singh",
      "Randeep Hooda"
    ],
    "duration": 10140
  },
  "4143555874927302280": {
    "cast": [
      "John Tartaglia",
      "Karen Prell",
      "Donna Kimball"
    ],
    "duration": 10800
  }
};
const studioArt=x=>String(x.subjectId)==='7560929242381797904';
// Local title treatments remain visible while optional studio logos load.
const titleEditions={
  '4618193101650384576':'jewel','7061431749590901408':'woodland',
  '1587957493794228944':'cabaret','2138283292792080304':'canvas',
  '4143555874927302280':'puppet','3055995938545224392':'stadium',
  '4907587839141506760':'silk'
};
function titleStyle(x){
  if(titleEditions[x.subjectId])return titleEditions[x.subjectId];
  for(const [test,style] of [[/animation|anime|cartoon/i,'toon'],[/horror/i,'horror'],[/sci-fi|science fiction/i,'space'],[/fantasy/i,'myth'],[/romance/i,'love'],[/history|biography/i,'heritage'],[/thriller|crime|mystery/i,'noir'],[/action|adventure|war/i,'action'],[/sport/i,'stadium'],[/comedy|family/i,'pop'],[/documentary/i,'print']]){
    if(test.test(x.genre||''))return style;
  }
  return ['drama','heritage','classic','silk'][titleSeed(x)%4];
}
function titleSeed(x){
  let v=0;for(const c of String(x.subjectId||x.title))v=(v*31+c.charCodeAt(0))>>>0;
  return v;
}
function customLettering(style){
  const text=(x,y,w,size,family,label,extra='')=>'<text x="'+x+'" y="'+y+'" textLength="'+w+'" lengthAdjust="spacingAndGlyphs" font-size="'+size+'" font-family="'+family+'" font-weight="400" '+extra+'>'+label+'</text>';
  const svg=(h,art)=>'<svg class="title-illustration" aria-hidden="true" viewBox="0 0 600 '+h+'" fill="currentColor">'+art+'</svg>';
  if(style==='jewel')return svg(204,
    '<defs><linearGradient id="eetha-gold" x2="0" y2="1"><stop stop-color="#ffb43d"/><stop offset=".35" stop-color="#fff6b4"/><stop offset=".57" stop-color="#ea852a"/><stop offset=".84" stop-color="#ffd36b"/><stop offset="1" stop-color="#b84808"/></linearGradient></defs>'+
    '<g fill="none" stroke="#ffcf68" stroke-width="2"><path d="M25 41Q107 10 255 31Q287 36 300 6Q313 36 345 31Q493 10 575 41M34 155Q112 181 246 161Q278 157 300 191Q322 157 354 161Q488 181 566 155"/><path d="M181 177Q273 156 279 187Q280 202 263 191M419 177Q327 156 321 187Q320 202 337 191"/><path fill="#b52614" d="M300 16l10 13-10 10-10-10zM300 156l10 10-10 14-10-14z"/></g>'+
    text(17,145,566,137,'sc-cinzel,serif','EETHA','fill="url(#eetha-gold)" stroke="#84230a" stroke-width="9" paint-order="stroke"'));
  if(style==='woodland')return svg(218,
    '<g fill="#eff2d9" transform="rotate(-3 300 109)">'+text(45,158,249,156,'sc-anton,Impact,sans-serif','PED')+text(313,99,240,73,'sc-anton,Impact,sans-serif','CHALTA')+text(316,164,140,66,'sc-anton,Impact,sans-serif','HAI')+
    '<path d="M508 165l5-57 7 25 18-17-17 25 3 24zm-6-3-31 13 39-6 30 17-18-17 39 1-38-9zM44 170l244 1-212 7z"/><path d="M513 133q-26 1-32-23 24 2 32 23m9 10q12-19 35-16-8 21-35 16" fill="#c6db71"/></g>');
  if(style==='cabaret')return svg(188,'<g transform="rotate(-5 300 95)" fill="#ffe6ae">'+
    text(18,134,555,149,'sc-dancingscript,cursive','Tantara','stroke="#72370f" stroke-width="7" paint-order="stroke"')+
    '<path d="M42 167Q237 115 568 151Q292 139 42 167M460 23l4 15 14 4-14 4-4 15-4-15-14-4 14-4z"/></g>');
  if(style==='canvas')return svg(190,'<g transform="rotate(-3 300 95)">'+text(22,55,276,43,'sc-anton,sans-serif','JEAN-MICHEL')+text(16,159,556,117,'sc-bangers,Impact,sans-serif','BASQUIAT')+'<path fill="none" stroke="#ffcd25" stroke-width="7" d="M394 54l-7-31 34 17 16-28 16 29 33-12-8 28zM59 172l419-3"/></g>');
  if(style==='puppet')return svg(212,'<g transform="rotate(-3 300 100)">'+text(22,134,555,128,'sc-bangers,Impact,sans-serif','FRAGGLE ROCK','fill="#ffcf34" stroke="#94251e" stroke-width="12" paint-order="stroke"')+text(104,193,392,62,'sc-dancingscript,cursive','A Holiday Gift')+'</g>');
  return '';
}
function wordmark(x){
  const style=titleStyle(x),vector=customLettering(style);
  const size=x.title.length>36?' long-name':x.title.length>20?' mid-name':'';
  return '<span class="film-name '+style+' ink-'+(titleSeed(x)%5)+size+(vector?' illustrated':'')+'"><span>'+esc(x.title)+'</span>'+vector+'</span>';
}
// Disney's Zootopia 2 artwork from https://movies.disney.com/zootopia-2
function featurePhoto(x,cls){
  let attrs=' class="'+cls+'" fetchpriority="high" alt=""'+artworkFallback(x);
  if(studioArt(x)){
    const src=dataSaver()?'/art/compact':'/art/city';
    return '<picture class="studio-scene"><source type="image/avif" srcset="'+src+'.avif"><img'+attrs+' src="'+src+'.webp"></picture>';
  }
  // Landscape key art from netflix.com/ng/title/82037587
  if(cls==='title-backdrop'&&x.subjectId==='1180032457555560968'&&!dataSaver())
    return '<img data-focus="couple"'+attrs+' src="/art/dynamite.jpg">';
  const url=landscapeArt(x);
  if(cls==='title-backdrop'&&url){
    const original=!dataSaver()&&safe(x.cover?.url);
    if(original&&original!==url)attrs=attrs.replace(artworkFallback(x),()=>' data-art-fallback="'+esc(url)+'"');
    return '<img data-poster-scene'+attrs+' src="'+esc(original||url)+'">';
  }
  return url?'<img class="scene-wash" alt="" aria-hidden="true" src="'+esc(url)+'"><img data-poster-scene'+attrs+' src="'+esc(url)+'">':'';
}
const artTasks=new Map();
let noService=false;
function fetchDesign(x){
  if(studioArt(x))return Promise.resolve({logo:'/art/wordmark.webp'});
  if(noService||!/^\d+$/.test(x.subjectId))return Promise.resolve({});
  const key=id(x);
  if(artTasks.get(key)?.until>Date.now())return artTasks.get(key).task;
  const task=fetch('/api/artwork?id='+key,{signal:AbortSignal.timeout(10500)})
    .then(r=>{if(!r.ok)throw Error();return r.json()})
    .then(data=>{if(data.disabled)noService=true;return data})
    .catch(()=>{artTasks.delete(key);return {}});
  artTasks.set(key,{until:Date.now()+432000000,task});
  return task;
}
function artUrl(data,frame){
  if(!data.path)return '';
  const size=Math.max(innerWidth,(frame?.offsetHeight||0)*(data.width/data.height||16/9))*Math.min(devicePixelRatio||1,innerWidth<701?2:3);
  const variant=size>780?'w1280':'w780';
  return 'https://image.tmdb.org/t/p/'+variant+data.path;
}
function paintDesign(root,x){
  if(!root||!x)return;
  const img=root.querySelector('.stage-image,.phone-art,.title-backdrop');
  const name=root.querySelector('.film-name');
  if(!name)return;
  const color=x.cover?.avgHueDark;
  if(/^#[0-9a-f]{6}$/i.test(color))root.style.setProperty('--film-tint',color);
  if(!studioArt(x)&&(document.hidden||dataSaver()))return;
  fetchDesign(x).then(data=>{
    if(!root.isConnected)return;
    const facts=root.querySelector('.film-facts'),badges=root.querySelector('.marquee-badges');
    if(facts)facts.innerHTML=filmFacts(x,data);
    if(badges)badges.innerHTML=filmBadges(x,data);
    if(data.logo){
      const logo=new Image();
      logo.alt=''; logo.className='film-logo';
      logo.onload=()=>{
        if(!root.isConnected)return;
        name.append(logo);name.classList.add('branded');
      };
      logo.src=data.logo;
    }
    const url=img?.dataset.focus?'':artUrl(data,root);
    if(url&&!dataSaver()&&!document.hidden){
      const hi=new Image();hi.decoding='async';hi.src=url;
      hi.decode().then(()=>{
        if(!root.isConnected||dataSaver())return;
        if(img){root.querySelector('.scene-wash')?.remove();img.removeAttribute('data-poster-scene');img.hidden=false;img.src=url}
        else{hi.alt='';hi.className='title-backdrop';root.prepend(hi)}
        const ambient=app.querySelector('.home-ambient');
        if(ambient)ambient.src=url;
      }).catch(()=>{});
    }
    if(url||data.logo?.startsWith('https:')){
      const credit=app.querySelector('.art-credit');
      if(credit)credit.hidden=false;
    }
  });
}
function landscapeArt(x){
  if(studioArt(x))return dataSaver()?'/art/compact.webp':'/art/city.webp';
  if(titleEditions[x.subjectId])return '/art/'+x.subjectId+'.webp';
  return (dataSaver()&&pic(x))||safe(x.cover?.url)||pic(x)||'';
}
function artworkFallback(x){
  return ' data-art-fallback="'+esc(safe(x.cover?.url)||pic(x)||'')+'"';
}
app.addEventListener('error',event=>{
  const img=event.target;
  if(!(img instanceof HTMLImageElement)||!img.dataset.artFallback)return;
  const fallback=img.dataset.artFallback;
  delete img.dataset.artFallback;
  if(img.parentElement?.matches('picture.studio-scene'))img.parentElement.querySelector('source')?.remove();
  if(img.getAttribute('src')!==fallback)img.src=fallback;else img.hidden=true;
},true);
function detailLink(x,t='overview'){return '#title/'+key(x)+'/'+t}
// Native lazy loading can look several screens ahead, including along horizontal rows.
const posterSelector='img[data-poster-src]';
// Sharp posters without the memory cost: ask for the size on screen, and let go of ones far away.
const blank='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
let covers;
const releaser=new IntersectionObserver(entries=>{for(const {target:img,isIntersecting} of entries){
  if(!img.isConnected){releaser.unobserve(img);continue}
  const want=isIntersecting?img.dataset.sharp:blank;
  if(img.getAttribute('src')!==want)img.src=want;
}},{rootMargin:'600px'});
function sharpen(img,src){
  if(!covers||!covers.has(src))covers=new Map([...records.values()].map(x=>[x.poster,x.cover?.url]));
  const full=safe(covers.get(src))||src;
  let want=src;
  if(!dataSaver()&&/^https:\/\/[\w-]+\.aoneroom\.com\/[^?]+$/.test(full))
    want=full+'?x-oss-process=image/resize,w_'+Math.min(720,Math.max(240,Math.ceil(img.clientWidth*Math.min(devicePixelRatio,2)/80)*80));
  img.dataset.sharp=want;
  img.onerror=()=>{if(img.dataset.sharp!==src){img.dataset.sharp=src;img.src=src}};
  img.src=want;releaser.observe(img);
}
function loadPoster(img){
  if(!img.isConnected||!img.dataset.posterSrc)return;
  const src=img.dataset.posterSrc;
  if(/^\/?img\/[\w-]+\.webp$/.test(src)&&(dataSaver()||img.clientWidth*devicePixelRatio<=140)){
    img.dataset.artFallback=src;
    img.src='/art/small/'+src.split('/').pop();
  }else sharpen(img,src);
  delete img.dataset.posterSrc;
}
const posterObserver=typeof IntersectionObserver==='undefined'?null:new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries){
    if(!isIntersecting||document.hidden)continue;
    posterObserver.unobserve(target);
    loadPoster(target);
  }
},{rootMargin:'70px 0px'});
function watchPosters(node,added){
  if(node.nodeType!==1)return;
  const update=img=>{
    if(!added)posterObserver?.unobserve(img);
    else if(posterObserver)posterObserver.observe(img);
    else loadPoster(img);
  };
  if(node.matches(posterSelector))update(node);
  node.querySelectorAll(posterSelector).forEach(update);
}
new MutationObserver(records=>{
  for(const r of records){
    r.removedNodes.forEach(n=>watchPosters(n,false));
    r.addedNodes.forEach(n=>watchPosters(n,true));
  }
}).observe(app,{childList:true,subtree:true});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&posterObserver){
    posterObserver.disconnect();watchPosters(app,true);
  }
});
function card(x){if(x.catalogKey?.startsWith('kids-')&&!pic(x))return '<div class="poster-item"><a class="card classic-title" href="'+detailLink(x)+'"><strong>'+esc(x.title)+'</strong><small>'+esc(year(x))+'</small></a>'+watchBtn(x,true)+'</div>';return '<div class="poster-item"><a class="card" data-title-id="'+esc(id(x))+'" href="'+detailLink(x)+'"><div class="frame"><img loading="lazy" decoding="async" data-art-fallback="'+esc(x.fallback||safe(x.cover?.url)||x.poster||'')+'" data-poster-src="'+esc(pic(x))+'" alt=""><span class="rate"><b>★</b> '+esc(+x.imdbRatingValue?x.imdbRatingValue:'—')+'</span></div><h3>'+esc(x.title)+'</h3><p>'+esc([year(x),tags(x)[0]].filter(Boolean).join(' · '))+'</p></a>'+watchBtn(x,true)+'</div>'}
const preview=document.createElement('a');
preview.className='title-preview';
preview.tabIndex=-1;
preview.hidden=true;
document.body.append(preview);
let previewCard,previewTimer;
const homeCard=target=>target?.closest?.('.discover-shelves .card');
function dismissPreview(){
  clearTimeout(previewTimer);
  previewCard?.removeAttribute('aria-describedby');
  previewCard=null;
  preview.hidden=true;
}
function showPreview(card){
  if(!card.isConnected)return;
  const x=records.get(card.dataset.titleId);
  if(!x)return;
  previewCard=card;
  const genres=tags(x).map(t=>t.trim()).slice(0,3);
  const runtime=Math.round(Number(x.duration)/60);
  const about=x.description?.trim()||synopses[x.title]||[genres.join(', '),kind(x).toLowerCase()].filter(Boolean).join(' ')+(x.countryName?' from '+x.countryName:'')+'.';
  const facts=[kind(x),year(x),runtime>0?runtime+' min':'',+x.imdbRatingValue?'★ '+x.imdbRatingValue:''].filter(Boolean);
  preview.href=card.href;
  preview.innerHTML='<img alt="" src="'+esc(pic(x))+'"><div><strong>'+esc(x.title)+'</strong><small>'+esc(facts.join(' · '))+'</small></div><p id="preview-about">'+esc(about)+'</p>';
  card.setAttribute('aria-describedby','preview-about');
  preview.hidden=false;
  const rect=card.getBoundingClientRect(),margin=8;
  preview.style.left=Math.max(margin,Math.min(rect.left,innerWidth-preview.offsetWidth-margin))+'px';
  preview.style.top=Math.max(margin,Math.min(rect.top+rect.height/2-preview.offsetHeight/2,innerHeight-preview.offsetHeight-margin))+'px';
}
function queuePreview(card,delay){
  dismissPreview();
  previewTimer=setTimeout(()=>showPreview(card),delay);
}
app.addEventListener('pointerover',e=>{
  const card=homeCard(e.target);
  if(e.pointerType==='mouse'&&card&&!card.contains(e.relatedTarget)&&e.relatedTarget!==preview&&!preview.contains(e.relatedTarget))queuePreview(card,280);
});
app.addEventListener('pointerout',e=>{
  const card=homeCard(e.target);
  if(card&&!card.contains(e.relatedTarget)&&!preview.contains(e.relatedTarget))dismissPreview();
});
preview.addEventListener('pointerleave',e=>{if(!previewCard?.contains(e.relatedTarget))dismissPreview()});
app.addEventListener('focusin',e=>{const card=homeCard(e.target);if(card&&card.matches(':focus-visible'))queuePreview(card,0)});
app.addEventListener('focusout',e=>{if(homeCard(e.target))dismissPreview()});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){dismissPreview();return}
  const card=homeCard(e.target);
  if(card&&['ArrowRight','ArrowLeft'].includes(e.key)){
    const item=card.closest('.poster-item');
    const next=(e.key==='ArrowRight'?item.nextElementSibling:item.previousElementSibling)?.querySelector('.card');
    if(next?.matches('.card')){e.preventDefault();next.focus()}
  }
});
window.addEventListener('resize',dismissPreview);
document.addEventListener('scroll',()=>{if(previewCard===document.activeElement&&previewCard?.matches(':focus-visible'))showPreview(previewCard);else dismissPreview()},true);
function grid(a,msg='No titles match this filter.'){return a.length?'<div class="grid">'+a.map(card).join('')+'</div>':'<p class="empty">'+esc(msg)+'</p>'}
const footer=`<footer class="home-footer">
  <div class="footer-browse"><h2>SCinema</h2><h3>Quick links</h3>
    <nav aria-label="Footer quick links">
      <a href="#trending">Trending now</a><a href="#movies">Movies</a><a href="#series">TV series</a><a href="#cartoons">Cartoons</a>
      <a href="#made-in-africa">Made in Africa</a><a href="#made-in-asia">Made in Asia</a><a href="#k-dramas">K-Dramas</a>
      <a href="#sports">Sports</a><a href="#watchlist">My List</a>
    </nav>
  </div>
  <section class="studio-cta"><h2>SETAL Studio</h2><p>Need a website for your business?</p>
    <a class="btn primary" href="https://setalstudio.pages.dev/">Get a website designed</a>
  </section>
  <small class="art-credit" hidden><a href="https://www.themoviedb.org/"><img width="76" alt="TMDB" loading="lazy" src="https://www.themoviedb.org/assets/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg"></a> This product uses the TMDB API but is not endorsed or certified by TMDB.</small>
</footer>`;
function chips(){return '<div class="filters">'+['All','Action','Drama','Thriller','Comedy','Adventure'].map(g=>'<button class="chip '+(genre===g?'active':'')+'" data-genre="'+g+'">'+g+'</button>').join('')+'</div>'}
const match=x=>genre==='All'||tags(x).includes(genre);
function shelf(name,list,link,filters=false){return '<section class="shelf"><div class="sectionHead"><h2>'+name+'</h2>'+(link?'<div class="shelf-tools"><button data-scroll="-1" aria-label="Scroll '+name+' left">‹</button><button data-scroll="1" aria-label="Scroll '+name+' right">›</button><a href="#'+link+'">View all</a></div>':'')+'</div>'+(filters?chips():'')+grid(list)+'</section>'}
function watchBtn(x,compact=false){
  const saved=library.some(item=>id(item)===id(x));
  const label=(saved?'Remove from My List':'Add to My List')+' · '+x.title;
  return '<button type="button" class="'+(compact?'poster-save':'btn')+'" data-save="'+esc(id(x))+'" aria-label="'+esc(label)+'" title="'+esc(label)+'" aria-pressed="'+saved+'">'+icon(saved?'check':'watchlist')+(compact?'':saved?'In My List':'Add to My List')+'</button>';
}
function meta(x){let m=Math.floor(Number(x.duration)/60);return '<div class="meta"><span class="star">★ '+esc(x.imdbRatingValue||'—')+'</span> · '+esc([year(x),m?Math.floor(m/60)+'h '+m%60+'m':'',tags(x).slice(0,2).join(', ')].filter(Boolean).join('　·　'))+' <span class="type">'+kind(x)+'</span></div>'}
const spotlightCast={
  '7560929242381797904':'Ginnifer Goodwin, Jason Bateman and Ke Huy Quan',
  '9028867555875774472':'Jenna Ortega, Emma Myers and Catherine Zeta-Jones',
  '4956801153355891744':'Winona Ryder, David Harbour and Millie Bobby Brown',
  '5074096615720375064':'Morfydd Clark, Charlie Vickers and Robert Aramayo',
  '8453577590182397008':'Owen Teague, Freya Allan and Kevin Durand'
};
function rotationIcon(){
  const path=spotlightPaused?'M7 4L20 12L7 20Z':'M5 4H10V20H5ZM14 4H19V20H14Z';
  return '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="'+path+'"/></svg>';
}
function filmLabel(x){
  return '<div class="marquee-kind"><strong>SC</strong> '+(Number(x.subjectType)===2?'SERIES':'FILM')+'</div>';
}
function filmFacts(x,data={}){
  const info={...x,...localCredits[x.subjectId],...data};
  const mins=Math.round(Number(info.duration)/60);
  const length=Number(x.subjectType)===2
    ? info.episodes?info.episodes+(info.episodes===1?' episode':' episodes'):info.seasons?info.seasons+(info.seasons===1?' season':' seasons'):''
    : mins>0?[mins>=60?Math.floor(mins/60)+'h':'',mins%60?mins%60+'m':''].filter(Boolean).join(' '):'';
  return [tags(x).slice(0,2).join(' & '),year(x),length,+x.imdbRatingValue?'★ '+x.imdbRatingValue:''].filter(Boolean).map(v=>'<span>'+esc(v)+'</span>').join('');
}
function filmBadges(x,data={}){
  const series=Number(x.subjectType)===2;
  const chart=series?discovery.shows:trendingMovies();
  const rank=chart.findIndex(t=>id(t)===id(x))+1;
  const names=data.cast?.length?data.cast:localCredits[x.subjectId]?.cast||x.cast;
  const cast=spotlightCast[x.subjectId]||(Array.isArray(names)?names.slice(0,3).map(p=>typeof p==='string'?p:p?.name).filter(Boolean).join(', '):'');
  const rankBadge=rank&&rank<=10?'<span><b class="chart-mark">TOP<br>10</b> #'+rank+(series?' in local TV shows':' in Trending Movies')+'</span>':'';
  const castBadge=cast?'<span class="film-cast">Starring '+esc(cast)+'</span>':'';
  return rankBadge+castBadge;
}
function burgundySpotlight(x){
  return '<section class="hero glass-feature marquee"><div class="feature-stage">'+featurePhoto(x,'stage-image')+'</div><div class="dots glass-transport"><button class="rotation" data-rotation aria-label="'+(spotlightPaused?'Resume':'Pause')+' spotlight">'+rotationIcon()+'</button>'+featured.map((f,i)=>'<button data-feature="'+i+'" class="'+(i===feature?'sel':'')+'" aria-label="Feature '+esc(f.title)+'" aria-pressed="'+(i===feature)+'"></button>').join('')+'</div><div class="marquee-footer"><div class="marquee-title">'+filmLabel(x)+'<h1><a href="'+detailLink(x)+'">'+wordmark(x)+'</a></h1><p class="film-facts">'+filmFacts(x)+'</p></div><div class="marquee-badges">'+filmBadges(x)+'</div></div></section>';
}
function glassSpotlight(x){
  const still=landscapeArt(x);
  if(document.documentElement.dataset.theme==='burgundy')return burgundySpotlight(x,still);
  const next=featured[(feature+1)%featured.length];
  const copy=x.description||synopses[x.title]||'';
  return '<section class="hero glass-feature"><div class="feature-stage">'+featurePhoto(x,'stage-image')+'<div class="stage-label"><span></span>Spotlight</div><div class="dots glass-transport"><button class="rotation" data-rotation aria-label="'+(spotlightPaused?'Resume spotlight':'Pause spotlight')+'">'+rotationIcon()+'</button>'+featured.map((f,i)=>'<button data-feature="'+i+'" class="'+(i===feature?'sel':'')+'" aria-label="Feature '+esc(f.title)+'" aria-pressed="'+(i===feature)+'"></button>').join('')+'</div></div><div class="feature-panel"><div class="feature-tags">'+esc([kind(x),year(x),tags(x)[0]].filter(Boolean).join('  ·  '))+'<span>★ '+esc(x.imdbRatingValue)+'</span></div><h1>'+esc(x.title)+'</h1><p>'+esc(copy)+'</p><div class="actions"><a class="btn primary" href="'+detailLink(x)+'">Explore title</a>'+watchBtn(x)+'</div><button class="up-next" data-feature="'+((feature+1)%featured.length)+'"><img alt="" src="'+esc(pic(next))+'"><span><small>Up next</small>'+esc(next.title)+'</span><b aria-hidden="true">›</b></button></div></section>';
}
window.addEventListener('setal-theme-change',()=>{if(!location.hash||location.hash==='#home')landing()});
const phoneHome=matchMedia('(max-width:700px)');
phoneHome.addEventListener('change',()=>{if(app.querySelector('.discover-shelves'))landing()});
function mobileListButton(x){
  const saved=library.some(item=>id(item)===id(x));
  return '<button class="btn mobile-list" data-save="'+esc(id(x))+'" aria-label="'+esc((saved?'Remove from My List: ':'Add to My List: ')+x.title)+'" aria-pressed="'+saved+'">'+icon(saved?'check':'plus')+' My List</button>';
}
function mobileSpotlight(x){
  const position=featured.indexOf(x);
  const chips=featured.map((f,i)=>'<button type="button" data-feature="'+i+'" aria-label="Feature '+esc(f.title)+'" aria-pressed="'+(i===position)+'"></button>').join('');
  return '<section class="hero phone-poster">'+featurePhoto(x,'phone-art')+'<div class="phone-stamp">'+filmLabel(x)+'</div><div class="dots phone-dots"><button class="rotation" data-rotation aria-label="'+(spotlightPaused?'Resume':'Pause')+' spotlight">'+rotationIcon()+'</button>'+chips+'</div><div class="phone-caption"><h1><a href="'+detailLink(x)+'">'+wordmark(x)+'</a></h1><p class="film-facts">'+filmFacts(x)+'</p><div class="marquee-badges">'+filmBadges(x)+'</div><div class="phone-actions"><a class="btn primary" data-start-playback href="'+detailLink(x,'watch')+'">'+icon('play')+' Play</a>'+mobileListButton(x)+'</div></div></section>';
}
const phoneCategories='<nav class="phone-categories" aria-label="Browse categories">'+
  [['new-releases','New Releases'],['made-for-you','Made Just for You'],['upcoming','Coming soon'],['series','Shows'],['movies','Movies'],['trending','Trending'],['cartoons','Cartoons'],
   ['k-dramas','K-Dramas'],['anime','Anime'],['made-in-africa','Made in Africa'],['made-in-asia','Made in Asia']]
    .map(([page,label])=>'<a href="#'+page+'">'+label+'</a>').join('')+
  '<a class="studio-link" href="https://setalstudio.pages.dev/">Design a website <span aria-hidden="true">↗</span></a></nav>';
function hero(x,spot){if(spot&&phoneHome.matches)return mobileSpotlight(x);if(spot && document.documentElement.dataset.theme!=="classic")return glassSpotlight(x);let bg=landscapeArt(x);let title=esc(x.title);return '<section class="hero"><img class="heroPic" src="'+esc(bg)+'" alt=""><div class="heroContent"><div class="eyebrow">'+(spot?'In the spotlight':kind(x)+' details')+'</div><h1>'+title+'</h1>'+meta(x)+'<p class="summary">'+esc(x.description||synopses[x.title]||[x.countryName,tags(x).join(' · ')].filter(Boolean).join('　|　'))+'</p><div class="actions"><a class="btn primary" href="'+detailLink(x,spot?'overview':'watch')+'">'+icon('play')+(spot?'Explore title':'Play Now')+'</a>'+watchBtn(x)+'</div></div>'+(spot?'<div class="dots"><button class="rotation" data-rotation aria-label="'+(spotlightPaused?'Resume spotlight':'Pause spotlight')+'">'+rotationIcon()+'</button>'+featured.map((f,i)=>'<button data-feature="'+i+'" class="'+(i===feature?'sel':'')+'" aria-label="Feature '+esc(f.title)+'" aria-pressed="'+(i===feature)+'"><img alt="" src="'+esc(f.back||pic(f))+'"></button>').join('')+'</div>':'')+'</section>'}
const collectionNames={'made-in-africa':'Made in Africa','made-in-asia':'Made in Asia','k-dramas':'K-Dramas'};
const productionCountries={
  'made-in-africa':'Algeria|Angola|Benin|Botswana|Burkina Faso|Burundi|Cabo Verde|Cameroon|Central African Republic|Chad|Comoros|Democratic Republic of the Congo|Republic of the Congo|Côte d’Ivoire|Djibouti|Egypt|Equatorial Guinea|Eritrea|Eswatini|Ethiopia|Gabon|Gambia|Ghana|Guinea|Guinea-Bissau|Kenya|Lesotho|Liberia|Libya|Madagascar|Malawi|Mali|Mauritania|Mauritius|Morocco|Mozambique|Namibia|Niger|Nigeria|Rwanda|São Tomé and Príncipe|Senegal|Seychelles|Sierra Leone|Somalia|South Africa|South Sudan|Sudan|Tanzania|Togo|Tunisia|Uganda|Zambia|Zimbabwe|Western Sahara'.split('|'),
  'made-in-asia':'Afghanistan|Armenia|Azerbaijan|Bahrain|Bangladesh|Bhutan|Brunei|Cambodia|China|Cyprus|Georgia|Hong Kong|India|Indonesia|Iran|Iraq|Israel|Japan|Jordan|Kazakhstan|Kuwait|Kyrgyzstan|Laos|Lebanon|Macao|Malaysia|Maldives|Mongolia|Myanmar|Nepal|North Korea|Oman|Pakistan|Palestine|Philippines|Qatar|Saudi Arabia|Singapore|South Korea|Sri Lanka|Syria|Taiwan|Tajikistan|Thailand|Timor-Leste|Turkey|Turkmenistan|United Arab Emirates|Uzbekistan|Vietnam|Yemen'.split('|')
};
const productionCountry=x=>x.countryName==='Korea'?'South Korea':x.countryName;
function industryOf(x){
  const specific={'Sangaya':'Kannywood · Hausa cinema','Aníkúlápó':'Yoruba cinema','Azonto Ghost':'Kumawood','Who Killed Captain Alex?':'Wakaliwood'}[x.title];
  if(specific)return specific;
  if(cached.bollywood.some(t=>id(t)===id(x)))return 'Bollywood · Hindi cinema';
  const language={RRR:'Telugu cinema',Vikram:'Tamil cinema',Drishyam:'Malayalam cinema',Kantara:'Kannada cinema'}[x.title];
  if(productionCountry(x)==='India')return language||'Indian cinema';
  return ({Nigeria:'Nollywood',China:'Mainland Chinese cinema','Hong Kong':'Hong Kong cinema',Taiwan:'Taiwanese cinema',Ghana:'Ghanaian cinema',Egypt:'Egyptian cinema','South Africa':'South African cinema'})[productionCountry(x)]||('Cinema of '+productionCountry(x));
}
function collectionTitles(key){
  if(key==='anime')return animeTitles();
  if(key==='k-dramas')return [...new Map([...records.values()].filter(x=>!adultMovie(x)&&Number(x.subjectType)===2 && /^(South )?Korea$/i.test(x.countryName)).map(x=>[id(x),x])).values()];
  const pools=new Map(),seen=new Set();
  for(const x of [...cached.nollywood,...cached.bollywood,...cached.worldCinema,...records.values()]){
    const country=productionCountry(x),identity=x.title.toLowerCase()+'|'+year(x);
    if(adultMovie(x)||!productionCountries[key].includes(country)||Number(x.subjectType)!==1||seen.has(identity))continue;
    seen.add(identity);
    if(!pools.has(country))pools.set(country,[]);
    pools.get(country).push(x);
  }
  const all=[];
  for(let rank=0;all.length<seen.size;rank++)for(const films of pools.values())if(films[rank])all.push(films[rank]);
  return all;
}
const browseNames={...collectionNames,'made-for-you':'Made Just for You',anime:'Anime',cartoons:'Cartoons',movies:'Movies',series:'TV series',trending:'Trending now','new-releases':'New Releases · '+new Date().getUTCFullYear()};
function newestTitles(items,classic=false,now=new Date()){
  const today=now.toISOString().slice(0,10),cut=new Date(now);
  cut.setUTCFullYear(cut.getUTCFullYear()-2);
  const since=cut.toISOString().slice(0,10),unique=new Map();
  for(const x of items){
    if(!x?.title||adultMovie(x))continue;
    const date=String(x.releaseDate||x.year||'').slice(0,10);
    if(date>today||(!classic&&(!/^\d{4}-\d\d-\d\d$/.test(date)||date<since||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)))continue;
    const name=x.title.replace(/\s*\[(English|Hindi|French|Arabic|Dubbed)\]$/i,'').trim().toLowerCase();
    const identity=name+'|'+date.slice(0,4)+'|'+x.subjectType;
    const prior=unique.get(identity);
    if(!prior||prior.title.length>x.title.length)unique.set(identity,x);
  }
  return [...unique.values()].sort((a,b)=>String(b.releaseDate||b.year||'').localeCompare(String(a.releaseDate||a.year||''))||a.title.localeCompare(b.title));
}
// Provider subject IDs mapped to verified Netflix title IDs. Avoid matching
// by name alone (e.g. "180" has several unrelated namesakes).
const netflixAfrica=new Map([
  ['180600906801639952','81645163'], // Seriously Single Too
  ['5099538905154603808','81684455'], // 180
  ['6806496145675111864','81718240'], // Yoh! Bestie
  ['6362380029225487048','81907059'], // Jagun Jagun 2
  ['6998664604679571240','82192371'] // The Herd
]);
const africanTitle=x=>productionCountries['made-in-africa'].includes(productionCountry(x));
function featuredAfricanTitle(x){
  if(netflixAfrica.has(String(x.subjectId)))return true;
  if(!(Number(x.imdbRatingValue)>=7))return false;
  // Some provider entries are promotional uploads with a movie rating.
  return !/investment guide|grand prize|latest (?:20\d\d )?nigerian movie|copyright disclaimer/i.test(x.title+' '+(x.description||''));
}
function curatedShelf(titles){
  const opening=[],rest=[],africa=[];
  for(const x of titles){
    if(africanTitle(x)){
      if(featuredAfricanTitle(x))africa.push(x);
    }else if(opening.length<9&&x.countryName&&+x.imdbRatingValue>=7&&
      (Number(x.subjectType)===2||x.duration>=3600))opening.push(x);
    else rest.push(x);
  }
  // Preserve newest-first order within each selection and space out regional picks.
  const mixed=opening.concat(rest);
  for(let i=0;i<africa.length;i++)mixed.splice(9+i*10,0,africa[i]);
  return mixed;
}
function browseTitles(key,filter=()=>true){
  if(key==='made-for-you')return personalMovies().filter(filter);
  if(key==='new-releases')return curatedShelf(newestTitles(currentReleases([...records.values()])).filter(filter));
  if(key==='movies')return curatedShelf(newestTitles(catalogByType(1)).filter(filter));
  if(key==='cartoons')return newestTitles(cartoons(),true).filter(filter);
  if(key==='trending')return newestTitles(trendingMovies()).filter(filter);
  if(key==='series')return newestTitles(catalogByType(2)).filter(filter);
  const titles=newestTitles(collectionTitles(key)).filter(filter);
  if(key==='made-in-africa')return titles.sort((a,b)=>Number(featuredAfricanTitle(b))-Number(featuredAfricanTitle(a)));
  return titles;
}
const requestsByFeed=new Map();
function updateFeed(key,page){
  const token=key+'-'+page;
  const previous=requestsByFeed.get(token);
  if(previous&&Date.now()-previous.time<900000)return previous.task;
  const task=fetch('/api/catalog?category='+key+'&page='+page,{signal:AbortSignal.timeout(12000)}).then(async r=>{
    if(!r.ok)throw Error();
    const data=await r.json();
    if(data.unavailable)throw Error("Live catalog unavailable");
    for(const x of data.items)if(!adultMovie(x)&&(!records.has(id(x))||x.trending))remember(x);
    return data.end;
  }).catch(e=>{requestsByFeed.delete(token);throw e});
  requestsByFeed.set(token,{time:Date.now(),task});
  return task;
}
function collectionPage(key,params=''){
  const q=new URLSearchParams(params),countries=productionCountries[key],rev=epoch;
  const country=countries?.includes(q.get('country'))?q.get('country'):'',industry=countries?q.get('industry')||'':'';
  const genres=['All','Action','Drama','Thriller','Comedy','Adventure'];
  const selected=genres.includes(q.get('genre'))?q.get('genre'):'All';
  const films=()=>browseTitles(key,x=>(!country||productionCountry(x)===country)&&(!industry||industryOf(x)===industry)&&(selected==='All'||tags(x).some(g=>g.trim().toLowerCase()===selected.toLowerCase())));
  const opts=(values,value)=>values.map(v=>'<option '+(v===value?'selected':'')+' value="'+esc(v)+'">'+esc(v)+'</option>').join('');
  function href(c,i,g){const q=new URLSearchParams();if(c)q.set('country',c);if(i)q.set('industry',i);if(g!=='All')q.set('genre',g);return '#'+key+(q.size?'/'+q:'')}
  const filters=['cartoons','new-releases'].includes(key)?'':'<div class="filters">'+genres.map(g=>'<a class="chip '+(g===selected?'active':'')+'" '+(g===selected?'aria-current="true"':'')+' href="'+esc(href(country,industry,g))+'">'+g+'</a>').join('')+'</div>';
  app.innerHTML='<section class="page"><h1>'+browseNames[key]+'</h1><div data-category-feature></div>'+filters+(countries?'<div class="sport-filters"><label>Country or market<select id="market"><option value="">All countries and markets</option>'+opts(countries,country)+'</select></label><label>Film industry<select id="industry"></select></label></div>':'')+'<div id="market-grid"></div><button class="btn collection-more">LOAD MORE</button><p class="hint" role="status"></p></section>';
  if(countries){
    app.querySelector('#market').onchange=e=>location.hash=href(e.target.value,'',selected);
    app.querySelector('#industry').onchange=e=>location.hash=href(country,e.target.value,selected);
  }
  const button=app.querySelector('.collection-more'),status=button.nextElementSibling;
  const feeds=(key==='made-for-you'?[]:key==='new-releases'?['movies','series']:[key]).map(category=>({category,page:1}));
  let limit=40,shown=0;
  function render(){
    const titles=films(),batch=titles.slice(0,limit);
    shown=batch.length;
    app.querySelector('[data-category-feature]').innerHTML=categoryFeature(key+'|'+params,batch.slice(0,1));
    const personal=key==='made-for-you'&&selected==='All';
    app.querySelector('#market-grid').innerHTML=grid(batch,personal?
      viewer?'Watch three different titles with a favorite genre in common to unlock your picks.':'Sign in and watch a few movies to build your own collection.':
      'No matching titles found.');
    if(personal&&!viewer)app.querySelector('#market-grid').insertAdjacentHTML('beforeend','<a class="btn" href="#profile">Sign in</a>');
    if(countries){
      const industries=browseTitles(key).filter(x=>!country||productionCountry(x)===country).map(industryOf);
      app.querySelector('#industry').innerHTML='<option value="">All industries</option>'+opts([...new Set(industries)].sort(),industry);
    }
    button.hidden=shown===titles.length&&!feeds.length;
  }
  // Refresh in the background without blocking taps on the local catalog.
  let pending,unavailable=false;
  function checkFeed(){
    if(pending)return pending;
    const feed=feeds[0];
    pending=updateFeed(feed.category,feed.page).then(end=>{
      feeds.shift();
      if(!end)feeds.push({...feed,page:feed.page+1});
    }).catch(()=>{
      unavailable=true;
      feeds.shift();
    }).finally(()=>{pending=null});
    return pending;
  }
  async function fill(initial){
    if(button.disabled)return;
    if(!initial)limit=Math.max(limit,shown+10);
    render();
    status.textContent='';
    if(shown<limit&&feeds.length){
      button.disabled=true;
      status.textContent='Checking for more titles…';
      for(let i=0;i<3&&feeds.length&&shown<limit;i++){
        await checkFeed();
        if(epoch!==rev)return;
        render();
      }
      button.disabled=false;
    }
    if(!dataSaver()&&feeds.length&&(initial||shown+10>=films().length)){
      await checkFeed();
      if(epoch!==rev||button.disabled)return;
      if(window.scrollY<100||shown>=films().length)render();
    }
    if(!shown&&key==='made-for-you')return;
    status.textContent=button.hidden?(unavailable?'All saved catalog titles shown. Live updates are temporarily unavailable.':'All available matches shown.'):shown<limit?'More catalog pages available.':'';
  }
  button.onclick=()=>fill(false);
  fill(true);
}
async function resolveCollectionMovie(x){
  if(x.subjectId)return;
  const result=await request('search',{keyword:x.title,page:1,perPage:40});
  const clean=t=>String(t||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]/g,'');
  const hit=arr(result,['items','subjectList','results']).find(t=>t.subjectId && Number(t.subjectType)===Number(x.subjectType||1) && clean(t.title)===clean(x.title) && year(t)===year(x) && (!x.countryName || !t.countryName || t.countryName===x.countryName));
  if(!hit)throw Error('The provider has no matching copy of this film.');
  Object.assign(x,{subjectId:String(hit.subjectId),detailPath:hit.detailPath||'',trailer:hit.trailer||x.trailer});
  remember(x);
}
function adultMovie(movie){
  const flagged=[movie.isPornographic,movie.isAdult,movie.adult].some(value=>/^(true|1)$/i.test(String(value)));
  return flagged || /(?:^|[,;/|])\s*(?:adult|erotica|erotic|pornography|pornographic|xxx)\s*(?:$|[,;/|])/i.test(movie.genre||'');
}
function catalogByType(type){
  const titles=new Map();
  for(const item of [...home,...records.values()]){
    const movie=records.get(id(item))||item;
    if(Number(movie.subjectType)===type && (type!==1 || !adultMovie(movie)))titles.set(id(movie),movie);
  }
  const items=[...titles.values()];
  if(type!==1)return items;
  const today=new Date().toISOString().slice(0,10);
  const date=x=>String(x.releaseDate||x.year||'').slice(0,10);
  return items.filter(x=>!date(x)||date(x)<=today).sort((a,b)=>date(b).localeCompare(date(a)));

}
function animeTitles(){
  return [...catalogByType(1),...catalogByType(2)].filter(x=>{
    if(adultMovie(x))return false;
    const genres=tags(x).map(tag=>tag.trim().toLowerCase());
    return genres.includes('anime')||(genres.includes('animation')&&productionCountry(x)==='Japan');
  });
}
function cartoons(){
  return [...catalogByType(1),...catalogByType(2)].filter(x=>tags(x).some(tag=>/^(animation|animated|anime|cartoons?|donghua)$/i.test(tag.trim())));
}
function trendingMovies(){
  const byCountry=new Map();
  const seen=new Set();
  for(const movie of [...home,...cached.africa,...cached.asia,...[...records.values()].filter(x=>x.trending)]){
    if(adultMovie(movie) || Number(movie.subjectType)!==1 || !(Number(movie.imdbRatingValue)>=6.5) || seen.has(id(movie)))continue;
    seen.add(id(movie));
    const country=movie.countryName||'Unknown';
    if(!byCountry.has(country))byCountry.set(country,[]);
    byCountry.get(country).push(movie);
  }
  const movies=[];
  for(let rank=0;movies.length<seen.size;rank++){
    for(const titles of byCountry.values()){
      if(titles[rank])movies.push(titles[rank]);
    }
  }
  return movies;
}
let spotlightTimer;
let spotlightPaused=false;
function dataSaver(){
  const network=navigator.connection;
  const conservative=network?.saveData||['cellular','unknown'].includes(network?.type)||/^(slow-2g|2g|3g)$/.test(network?.effectiveType)||matchMedia('(pointer: coarse)').matches;
  return read('sc-data-saver',conservative)===true;
}
function saverWelcome(){
  return '<article class="panel" role="status"><h2>Welcome to SCinema!</h2><p>Big screen energy. Less data. '+(dataSaver()?'Data Saver is already on for this device. You can change it in Settings.':'Turn on Data Saver in Settings for lighter browsing and lower video quality.')+'</p><a class="chip" href="#settings">Open Settings</a></article>';
}
function saverSetting(){
  return '<label class="panel saver-setting"><span><strong>Data Saver</strong><small>Use lighter artwork, skip background previews and start at the lowest video quality.</small></span><input type="checkbox" aria-label="Data Saver" role="switch" data-saver '+(dataSaver()?'checked':'')+'></label>';
}
function accountIdButton(value){
  return '<button type="button" class="copy-account" aria-label="Copy account ID" data-copy-id><span>Account ID<code>'+esc(value)+'</code></span><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2"/></svg><small aria-live="polite">Copy</small></button>';
}
app.addEventListener('click',async event=>{
  const button=event.target.closest('[data-copy-id]');
  if(!button)return;
  const code=button.querySelector('code'),label=button.querySelector('small');
  try{await navigator.clipboard.writeText(code.textContent);label.textContent='Copied!'}
  catch{
    const range=document.createRange(),selection=window.getSelection();
    range.selectNodeContents(code);selection.removeAllRanges();selection.addRange(range);
    if(document.execCommand?.('copy')){selection.removeAllRanges();label.textContent='Copied!'}
    else label.textContent='Select and copy';
  }
  setTimeout(()=>label.textContent='Copy',2400);
});
document.addEventListener('change',e=>{if(e.target.matches('[data-saver]'))localStorage.setItem('sc-data-saver',JSON.stringify(e.target.checked))});
function scheduleSpotlight(){
  clearTimeout(spotlightTimer);
  // Data Saver skips prefetching and large artwork, but still plays slides.
  if(document.hidden||spotlightPaused||featured.length<2||!app.querySelector('.hero .dots'))return;
  spotlightTimer=setTimeout(()=>{
    const banner=app.querySelector('.hero');
    if(document.hidden||spotlightPaused||!banner?.querySelector('.dots')||featured.length<2)return;
    if(banner.getBoundingClientRect){
      const bounds=banner.getBoundingClientRect();
      if(bounds.bottom<=0||bounds.top>=innerHeight){scheduleSpotlight();return}
    }
    const active=document.activeElement;
    // Keep a keyboard user's title link stable until they move away.
    if(banner.contains(active)&&!active.closest('.dots')&&active.matches(':focus-visible')){
      scheduleSpotlight();
      return;
    }
    showFeature((feature+1)%featured.length);
  },12000);
}
function tintHomeArtwork(){
  const art=app.querySelector('.hero .stage-image, .hero .phone-art');
  const ambient=app.querySelector('.home-ambient');
  if(!art||!ambient)return;
  paintDesign(art.closest('.hero'),featured[feature]);
  const sync=()=>{
    if(art.isConnected)ambient.src=art.currentSrc||art.src;
  };
  if(art.complete&&art.naturalWidth){sync()}
  else art.addEventListener('load',()=>{sync()},{once:true});
}
function showFeature(index){
  const banner=app.querySelector('.hero');
  if(!banner||!featured[index])return;
  const focused=banner.contains(document.activeElement)?document.activeElement:null;
  const restore=focused?.matches(':focus-visible');
  feature=index;
  banner.outerHTML=hero(featured[feature],true);
  scheduleSpotlight();
  if(focused?.matches(':is([data-feature],[data-rotation])')&&restore){
    const selector=focused.hasAttribute('data-rotation')?'[data-rotation]':'[data-feature="'+focused.dataset.feature+'"]';
    app.querySelector('.hero '+selector)?.focus({preventScroll:true});
  }
  tintHomeArtwork();
}
document.addEventListener('visibilitychange',scheduleSpotlight);
window.addEventListener('pageshow',scheduleSpotlight);
let discovery={market:'',shows:[]};
// A profile needs at least three distinct watches before inferring a taste.
function taste(rows){
  const seen=new Set(), counts=new Map();
  for(const {item} of rows){
    if(!item?.title||seen.has(titleIdentity(item)))continue;
    if(item.progress&&!item.finished&&item.progress.time<60)continue;
    seen.add(titleIdentity(item));
    for(const genre of new Set(tags(records.get(id(item))||item).map(g=>g.trim()).filter(Boolean)))
      counts.set(genre,(counts.get(genre)||0)+1);
    if(seen.size===30)break;
  }
  const favorites=[...counts].filter(([,n])=>seen.size>=3&&n>seen.size/2).sort((a,b)=>b[1]-a[1]);
  for(const {item} of rows)if(item?.title)seen.add(titleIdentity(item));
  return {seen,favorites,score:x=>tags(x).reduce((n,g)=>n+(favorites.find(([name])=>name===g.trim())?.[1]||0),0)};
}
function personalMovies(){
  const all=matchingMovies(),period=Math.floor(Date.now()/3456e5);
  const where='sc-foryou:'+(viewer?.active.id||'guest'),sign=String(viewer?.preferred||'');
  let saved={};try{saved=JSON.parse(localStorage.getItem(where))||{}}catch{}
  if(saved.period!==period||saved.sign!==sign){
    const past=(saved.past||[]).concat(saved.ids||[]).slice(-160),old=new Set(past);
    const mix=x=>{let h=2166136261;for(const c of period+id(x))h=Math.imul(h^c.charCodeAt(0),16777619);return h>>>0};
    const fresh=all.filter(x=>!old.has(id(x))).slice(0,120).sort((a,b)=>mix(a)-mix(b));
    const ids=[...fresh,...all.filter(x=>old.has(id(x)))].slice(0,40).map(id);
    saved={period,sign,ids,past};
    if(ids.length)try{localStorage.setItem(where,JSON.stringify(saved))}catch{}
  }
  const byId=new Map(all.map(x=>[id(x),x]));
  return saved.ids.map(i=>byId.get(i)).filter(Boolean);
}
function matchingMovies(){
  const {seen,favorites,score:learned}=taste(watched);
  const recent=new Map();
  for(const [i,{item}] of watched.slice(0,15).entries()){
    if(!item.finished&&(!item.progress||item.progress.time<60))continue;
    for(const genre of tags(item))recent.set(genre,(recent.get(genre)||0)+(15-i)*(item.finished?2:1));
  }
  const affinity=x=>tags(x).reduce((n,g)=>n+(recent.get(g)||0),0);
  const choices=viewer?.preferred||[];
  if(!favorites.length&&!choices.length)return [];
  const score=x=>choices.length?tags(x).some(g=>choices.includes(g.trim()))?100+learned(x):0:learned(x);
  const pool=kidsMode()?kidsCatalog():newestTitles([...records.values()]);
  return pool.filter(x=>Number(x.subjectType)===1&&pic(x)&&score(x)&&!seen.has(titleIdentity(x))&&!adultMovie(x))
    .sort((a,b)=>score(b)-score(a)||affinity(b)-affinity(a));
}
function madeForYou(){
  const matches=personalMovies().slice(0,40);
  return matches.length?shelf('Made Just for You',matches,'made-for-you'):'';
}
function releases(){
  if(!viewer||kidsMode())return [];
  return (viewer.picks||[]).flatMap(({film,slot,resume})=>{
    const item=records.get(film);
    const row=watched.find(r=>id(r.item)===film);
    if(resume?(!row||row.item.finished||row.item.resumeHidden||row!==watched.find(r=>+r.item.subjectType===1)):row)return [];
    if(!resume&&viewer.preferred?.length&&!tags(item||{}).some(g=>viewer.preferred.includes(g.trim())))return [];
    return item?[{...item,scBatch:slot,resume}]:[];
  });
}
const releaseKey=()=>JSON.stringify(['sc-releases',viewer?.accountId||'guest',viewer?.active.id||'guest']);
const lastRead=()=>Math.max(viewer?.releaseSeen||0,read(releaseKey(),0));
function releaseCard(x){
  const art=landscapeArt(x),description=plotText(x)||synopses[x.title]||'';
  const label=x.resume?'Ready for the next scene?':'Made Just for You';
  return '<a class="release-card" href="'+(x.resume?detailLink(x,"watch"):detailLink(x))+'">'+
    '<img loading="lazy" alt="" data-poster-src="'+esc(art)+'"'+artworkFallback(x)+'>'+
    '<div><small>'+label+'</small><h2>'+wordmark(x)+'</h2><p class="film-facts">'+filmFacts(x)+'</p>'+
    '<p class="release-copy">'+esc(x.resume?'We saved your spot. Grab a snack and jump back in!':description||'Your next movie night starts here.')+'</p><b>'+(x.resume?'Continue watching':'Explore film')+' →</b></div></a>';
}
function releaseInbox(){
  const films=releases(),latest=films[0]?.scBatch||0;
  const container=app.querySelector('[data-releases]');
  if(films.length){
    if(films.some(x=>!x.resume))container.insertAdjacentHTML('beforebegin','<a class="personal-link" href="#made-for-you">Made Just for You <span>See all →</span></a>');
    container.innerHTML=films.map(releaseCard).join('');
  }else if(!kidsMode()){
    container.textContent=!viewer?'Sign in for picks based on your watch history.':taste(watched).favorites.length?'Your next matching pick will appear here.':'Watch a few more titles to get personalized picks.';
  }
  if(latest>lastRead()){
    try{localStorage.setItem(releaseKey(),JSON.stringify(latest))}catch{}
    if(viewer){
      viewer.releaseSeen=latest;
      featureRequest('release-seen',{latest}).catch(()=>{});
    }
    paintAccount();
  }
  document.querySelector('.release-toast')?.remove();
}
function announceReleases(){
  const movies=releases(),batch=movies[0]?.scBatch||Number(!!movies.length);
  const token=releaseKey()+'-announced';
  if(window.Notification?.permission==='granted'||!batch||Date.now()-batch>=7200000||document.hidden||batch<=lastRead()||read(token,0)>=batch||!app.querySelector('.discover-shelves'))return;
  const x=movies[0];
  try{localStorage.setItem(token,JSON.stringify(batch))}catch{}
  document.querySelector('.release-toast')?.remove();
  const box=document.createElement('aside');box.className='release-toast';box.setAttribute('role','status');
  box.innerHTML='<a href="#notifications"><img alt="" src="'+esc(landscapeArt(x))+'"><span><small>'+
    (x.resume?'We saved your spot!':'Made Just for You')+'</small><strong>'+esc(x.title)+'</strong>'+
    esc(tags(x)[0]||'Movie')+' · View details</span></a><button aria-label="Dismiss notification">×</button>';
  box.querySelector('button').onclick=()=>box.remove();
  document.body.append(box);setTimeout(()=>box.remove(),6000);
}
function moviePreferences(){
  if(!viewer||kidsMode())return '';
  const all=['Action','Adventure','Animation','Comedy','Crime','Documentary','Drama','Family','Fantasy','Horror','Mystery','Romance','Sci-Fi','Sport','Thriller','War'];
  return '<details class="panel"><summary>Movie preferences</summary><form data-taste><p>Choose genres for '+esc(viewer.active.name)+'. Leave them unchecked to use watch history alone.</p><div style="display:flex;flex-wrap:wrap;gap:12px;margin:18px 0">'+all.map(g=>'<label><input style="width:auto;accent-color:#ff3344" type="checkbox" name="genre" value="'+g+'" '+(viewer.preferred?.includes(g)?'checked':'')+'> '+g+'</label>').join('')+'</div><button class="btn">Save preferences</button> <span role="status"></span></form></details>';
}
app.addEventListener('submit',async event=>{
  const form=event.target;
  if(!form.matches('[data-taste]'))return;
  event.preventDefault();
  const current=viewer,button=form.querySelector('button'),status=form.querySelector('[role=status]');
  button.disabled=true;
  try{
    const result=await featureRequest('taste',{genres:new FormData(form).getAll('genre')});
    if(current!==viewer)return;
    Object.assign(viewer,result);paintAccount();status.textContent='Preferences saved';
  }catch{status.textContent='Couldn’t save. Try again.'}
  finally{button.disabled=false}
});
function pushControl(){
  if(kidsMode()||!viewer||!('PushManager' in window)||!('Notification' in window)||!navigator.serviceWorker)return '';
  return '<div class="release-opt"><button class="btn" data-release-push>Manage device alerts</button><small role="status">Two picks every four days at noon and 8 PM WAT when available. One reminder for an unfinished movie.</small></div>';
}
app.addEventListener('click',async event=>{
  const btn=event.target.closest('[data-release-push]');
  if(!btn||!viewer||kidsMode())return;
  const status=btn.nextElementSibling;
  btn.disabled=true;
  try{
    if(Notification.permission!=='granted'&&await Notification.requestPermission()!=='granted'){
      status.textContent='Device alerts are off. You’ll still get messages here.';return;
    }
    const sw=await navigator.serviceWorker.ready;
    const prior=await sw.pushManager.getSubscription();
    if(prior){
      await featureRequest('release-unsubscribe',{endpoint:prior.endpoint}).catch(()=>{});
      await prior.unsubscribe();
      btn.textContent='Turn on device alerts';status.textContent='Device alerts off';return;
    }
    const {publicKey}=await featureRequest('release-key');
    const key=Uint8Array.from(atob(publicKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
    const sub=await sw.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
    try{await featureRequest('release-subscribe',{endpoint:sub.endpoint})}
    catch(e){await sub.unsubscribe();throw e}
    syncDevicePrivacy();
    btn.textContent='Turn off device alerts';status.textContent='Device alerts on';
  }catch{status.textContent='Couldn’t change device alerts. Your inbox is still active.'}
  finally{btn.disabled=false}
});
function updatePushButton(){
  const button=app.querySelector('[data-release-push]');
  if(button)navigator.serviceWorker.ready.then(sw=>sw.pushManager.getSubscription()).then(sub=>{
    button.textContent=sub?'Turn off device alerts':'Turn on device alerts';
  }).catch(()=>{});
}

function dailyPicks(){
  if(kidsMode())return kidsCatalog();
  const preferences=new Map(),seen=new Set();
  for(const x of [...library,...watched.map(row=>row.item)]){
    seen.add(id(x));
    for(const tag of tags(records.get(id(x))||x))preferences.set(tag,(preferences.get(tag)||0)+1);
  }
  const today=new Date().toLocaleDateString('en-CA');
  function score(x){
    let hash=2166136261;
    for(const ch of today+id(x))hash=Math.imul(hash^ch.charCodeAt(0),16777619);
    return tags(x).reduce((n,t)=>n+Math.min(2,preferences.get(t)||0),0)+(hash>>>0)/4294967296*3+(Number(x.imdbRatingValue)||0)/10;
  }
  return [...records.values()].filter(x=>pic(x)&&!adultMovie(x)&&!seen.has(id(x))).sort((a,b)=>score(b)-score(a)).slice(0,12);
}
function homeRail(title,tiles,note=''){
  return '<section class="shelf cinema-rail"><div class="sectionHead"><h2>'+esc(title)+'</h2><div class="shelf-tools"><button data-scroll="-1" aria-label="Scroll left">‹</button><button data-scroll="1" aria-label="Scroll right">›</button></div></div>'+(note?'<p class="hint">'+esc(note)+'</p>':'')+'<div class="grid">'+tiles.join('')+'</div></section>';
}
function picksRail(exclude){
  const picks=dailyPicks().filter(x=>!exclude||id(x)!==id(exclude));
  return homeRail('Today’s Picks for You',picks.map(x=>card({...x,poster:landscapeArt(x),fallback:safe(x.cover?.url)||pic(x)})));
}
const categoryFeatures=new Map();
let currentFeatureField='';
function titleIdentity(x){
  return x.title.replace(/\s*\[(english|hindi|arabic|dubbed|french)\]$/i,'').trim().toLowerCase()+'|'+year(x)+'|'+Number(x.subjectType);
}
function categoryFeature(field,eligible){
  const choices=[...new Map(eligible.filter(x=>x?.title&&!adultMovie(x)).map(x=>[titleIdentity(x),x])).values()];
  if(!choices.length){currentFeatureField=field;return ''}
  const last=categoryFeatures.get(field);
  let selected=currentFeatureField===field&&choices.find(x=>titleIdentity(x)===last);
  if(!selected){
    const alternatives=choices.filter(x=>titleIdentity(x)!==last);
    const pool=alternatives.length?alternatives:choices;
    selected=pool[Math.floor(Math.random()*pool.length)];
  }
  categoryFeatures.set(field,titleIdentity(selected));currentFeatureField=field;
  const art=landscapeArt(selected);
  return '<article class="category-feature">'+(art?featurePhoto(selected,'category-photo'):'')+'<div><p>'+esc([kind(selected),year(selected),tags(selected).slice(0,2).join(' · ')].filter(Boolean).join(' · '))+'</p><h2><a href="'+detailLink(selected)+'">'+wordmark(selected)+'</a></h2><div class="actions"><a class="btn primary" data-start-playback href="'+detailLink(selected,'watch')+'">'+icon('play')+' Play</a><a class="btn" href="'+detailLink(selected)+'">View details</a></div></div></article>';
}
function relatedTitles(source){
  if(kidsMode())return kidsCatalog().filter(x=>id(x)!==id(source));
  const cleanTags=x=>new Set(tags(x).map(t=>t.trim().toLowerCase()).filter(Boolean));
  const medium=(x,g)=>g.has('anime')||(g.has('animation')&&productionCountry(x)==='Japan')?'anime':[...g].some(t=>/^(animation|animated|cartoons?|donghua)$/.test(t))?'animation':'live';
  const original=cleanTags(source),format=medium(source,original),sourceKey=titleIdentity(source);
  const counts=new Map(),candidates=new Map();
  for(const item of catalogByType(Number(source.subjectType))){
    const identity=titleIdentity(item);
    if(identity===sourceKey||id(item)===id(source)||adultMovie(item)||candidates.has(identity))continue;
    const genres=cleanTags(item);
    if(medium(item,genres)!==format)continue;
    candidates.set(identity,{item,genres});
    for(const g of genres)counts.set(g,(counts.get(g)||0)+1);
  }
  const weight=g=>1+Math.log((1+candidates.size)/(1+(counts.get(g)||0)));
  const ranked=[];
  for(const {item,genres} of candidates.values()){
    const shared=[...original].filter(g=>genres.has(g));
    if(!shared.length)continue;
    const total=[...new Set([...original,...genres])].reduce((n,g)=>n+weight(g),0);
    const overlap=shared.reduce((n,g)=>n+weight(g),0);
    const country=productionCountry(source);
    const local=country&&country===productionCountry(item)?1:0;
    const distance=Math.abs(Number(year(source))-Number(year(item)));
    const score=3*overlap/total+0.45*overlap+0.65*local+0.15/(1+distance);
    ranked.push({item,score});
  }
  return ranked.sort((a,b)=>b.score-a.score||Number(b.item.imdbRatingValue||0)-Number(a.item.imdbRatingValue||0)).slice(0,10).map(row=>row.item);
}
function titleRails(x, includePicks=true){
  const related=relatedTitles(x);
  return '<div class="title-rails">'+(includePicks?picksRail(x):'')+'<div data-title-resume>'+resumeRail()+'</div>'+(related.length?shelf('More like this',related,''):'')+'</div>';
}
function resumeRail(){
  const seen=new Set(),tiles=[];
  for(const row of watched){
    const x=records.get(id(row.item))||row.item;
    if(seen.has(id(x)))continue;
    seen.add(id(x));if(row.item.finished||row.item.resumeHidden)continue;
    const p=row.item.progress||{}, pct=p.duration?Math.min(100,100*p.time/p.duration):0;
    const label=row.season?'Season '+row.season+' · Episode '+row.episode:'Movie';
    tiles.push('<div class="resume-entry"><a class="resume-tile" href="'+detailLink(x,'watch')+'/'+row.season+'/'+row.episode+'"><img loading="lazy" decoding="async" data-poster-src="'+esc(landscapeArt(x))+'" alt=""><div><small>'+label+'</small><strong>'+esc(x.title)+'</strong></div><progress aria-label="Playback progress" max="100" value="'+pct+'"></progress></a><button type="button" class="resume-remove" data-hide-resume="'+esc(id(x))+'" aria-label="Remove '+esc(x.title)+' from Continue Watching" title="Remove from Continue Watching">×</button></div>');
  }
  if(tiles.length)return homeRail('Continue Watching',tiles);
  return '<section class="resume-empty"><h2>Continue Watching</h2><p>'+(viewer?'Your next watch will appear here.':'<a href="#profile">Sign in</a> to pick up where you left off.')+'</p></section>';
}
function rankedRail(){
  let region='';
  try{if(discovery.market)region=new Intl.DisplayNames(undefined,{type:'region'}).of(discovery.market)}catch{}
  const local=discovery.shows.filter(x=>!adultMovie(x));
  const marketShows=(discovery.historical||[]).filter(x=>!adultMovie(x));
  const rated=catalogByType(2).filter(x=>!adultMovie(x)).sort((a,b)=>Number(b.imdbRatingValue||0)-Number(a.imdbRatingValue||0));
  const unique=new Map();
  for(const x of [...local,...marketShows,...rated])if(!unique.has(titleIdentity(x)))unique.set(titleIdentity(x),x);
  const shows=[...unique.values()].slice(0,10);
  const title=local.length>=10?'Top 10 TV Shows in '+region+' Today':(local.length||marketShows.length)?'Top 10 TV Shows for '+region:'Top 10 TV Shows by Catalog Rating';
  const note=local.length<10&&(local.length||marketShows.length)?'Ranked first by today’s local viewing, then local viewing history. Any remaining places use catalog ratings.':'';
  return homeRail(title,shows.map((x,i)=>'<div class="rank-tile"><b aria-hidden="true">'+(i+1)+'</b>'+card(x)+'</div>'),note);
}
function currentReleases(items, today=new Date().toISOString().slice(0,10)){
  return items.filter(x=>{
    const date=String(x.releaseDate||'').slice(0,10);
    return [1,2].includes(Number(x.subjectType)) && !adultMovie(x) &&
      date.slice(0,4)===today.slice(0,4) && /^\d{4}-\d{2}-\d{2}$/.test(date) && date<=today;
  }).sort((a,b)=>String(b.releaseDate).localeCompare(String(a.releaseDate)));
}
// A fresh order on each visit, leaning towards this profile's genres and history.
const visitSeed=Math.random().toString(36).slice(2);
const savedTitles=new Set();
database().then(db=>{const req=db.transaction('jobs').objectStore('jobs').getAll();req.onsuccess=()=>{for(const j of req.result)if(j.done)savedTitles.add(j.titleId)}}).catch(()=>{});
function unseen(list){
  const done=new Set((viewer?.entries||[]).filter(e=>e.item?.finished).map(e=>id(e.item)));
  return list.filter(x=>!done.has(id(x))&&!savedTitles.has(id(x)));
}
const classicTitles=['Titanic','Avatar','The Dark Knight','Gladiator','Inception','Jurassic Park','Avengers: Endgame','The Matrix','Forrest Gump','Interstellar','The Lion King','Joker','The Godfather','Terminator 2: Judgment Day','The Shawshank Redemption','Braveheart','Top Gun','Home Alone','Bad Boys','Rush Hour'];
const classics=new Set();let classicsTask;
// The home catalogue holds mostly new films, so look the famous ones up by name.
function loadClassics(){
  return classicsTask||=(async()=>{
    const clean=t=>String(t||'').toLowerCase().replace(/[^a-z0-9]/g,'');
    for(let i=0;i<classicTitles.length;i+=4)await Promise.all(classicTitles.slice(i,i+4).map(async title=>{
      try{
        const result=await request('search',{keyword:title,page:1,perPage:10});
        const hit=arr(result,['items','subjectList','results']).filter(t=>t.subjectId&&Number(t.subjectType)===1&&clean(t.title)===clean(title)&&!adultMovie(t))
          .sort((a,b)=>(Number(b.imdbRatingCount)||0)-(Number(a.imdbRatingCount)||0))[0];
        if(hit){remember({...hit,subjectId:String(hit.subjectId)});classics.add(String(hit.subjectId))}
      }catch{}
    }));
    if(!classics.size)classicsTask=null;
    else if((location.hash.slice(1)||'home')==='home'){const y=scrollY;route();window.scrollTo(0,y)}
  })();
}
// Category picker, so nobody has to scroll to find a section.
function openCategories(){
  const box=document.createElement('dialog');box.className='cats';
  box.innerHTML='<h2>Categories</h2><div>'+[['movies','Movies'],['series','Shows'],['new-releases','New Releases'],['cartoons','Cartoons'],['made-in-africa','Made in Africa'],['made-in-asia','Made in Asia'],['k-dramas','K-Dramas'],['anime','Anime']].map(([k,n])=>'<a class="btn" href="#'+k+'">'+n+'</a>').join('')+'<button type="button" class="btn" data-gold>Old Is Gold</button></div><button type="button" class="btn" data-close>Close</button>';
  const shut=()=>{box.close();box.remove()};
  box.oncancel=()=>box.remove();
  box.onclick=e=>{
    if(e.target===box||e.target.closest('[data-close],a'))return shut();
    if(!e.target.closest('[data-gold]'))return;
    shut();if((location.hash.slice(1)||'home')!=='home'){location.hash='#home'}
    setTimeout(()=>[...app.querySelectorAll('h2')].find(h=>h.textContent==='Old Is Gold')?.closest('section')?.scrollIntoView({behavior:'smooth'}),300);
  };
  document.body.append(box);box.showModal();box.querySelector('a').focus();
}
addEventListener('click',e=>{if(e.target.closest('[data-categories]'))openCategories()});
const catButton=document.createElement('button');
catButton.type='button';catButton.className='cat-nav';catButton.dataset.categories='';catButton.textContent='Categories';
document.querySelector('body>header .home-links')?.append(catButton);
function oldGold(){
  loadClassics();
  return unseen([...records.values()].filter(x=>Number(x.subjectType)===1&&pic(x)&&(classics.has(String(x.subjectId))||(Number(x.imdbRatingValue)>=7&&Number(x.imdbRatingCount)>=10000))))
    .sort((a,b)=>b.imdbRatingCount-a.imdbRatingCount);
}
function forYou(list){
  list=unseen(list);
  const likes=new Set(viewer?.preferred||[]);
  for(const e of viewer?.entries||[])for(const g of String((e.item||records.get(e.subjectId))?.genre||'').split(','))if(g)likes.add(g.trim());
  const score=x=>{let h=2166136261;for(const c of visitSeed+viewer?.active.id+id(x))h=Math.imul(h^c.charCodeAt(0),16777619);
    return (h>>>0)/4294967296+Math.min(2,String(x.genre||'').split(',').filter(g=>likes.has(g.trim())).length)*.35};
  return list.map(x=>[x,score(x)]).sort((a,b)=>b[1]-a[1]).map(p=>p[0]);
}
let heroPick=null;
function homeSpotlight(){
  const previous=featured[feature];
  const who=viewer?.active.id||'guest';
  if(heroPick?.who!==who){
    const pool=[...new Map(browseTitles('new-releases',x=>Number(x.subjectType)===1&&pic(x)).map(x=>[titleIdentity(x),x])).values()];
    // Fall back to the whole catalogue so the banner is never empty.
    if(pool.length<2)pool.push(...[...records.values()].filter(x=>Number(x.subjectType)===1&&pic(x)&&!pool.some(p=>titleIdentity(p)===titleIdentity(x))));
    let seen=[];try{seen=JSON.parse(localStorage.getItem('sc-hero-last'))||[]}catch{}
    const fresh=pool.filter(x=>!seen.includes(id(x)));
    const films=forYou(fresh.length>=2?fresh:pool).slice(0,2);
    if(films.length===2){heroPick={who,films};try{localStorage.setItem('sc-hero-last',JSON.stringify(films.map(id)))}catch{}}
    featured=films;
  }else featured=heroPick.films;
  feature=Math.max(0,featured.findIndex(x=>previous&&id(x)===id(previous)));
  return featured.length?hero(featured[feature],true):'';
}
function kidsMode(){
  return viewer?Boolean(viewer.active.isKids):tabRead('sc-kids-mode')==='yes';
}
function kidsCatalog(){
  const allowed=new Set(viewer?.kidsTitles||[]);
  const titles=new Map();
  for(const group of Object.values(cached)){
    for(const x of group)if(allowed.has(id(x)))titles.set(id(x),records.get(id(x))||x);
  }
  return newestTitles([...titles.values()],true);
}
function kidsHome(){
  const titles=kidsCatalog();
  const groups=[
    ['Before 1990', x=>year(x) && +year(x)<1990],
    ['1990s', x=>+year(x)>=1990 && +year(x)<2000],
    ['2000s', x=>+year(x)>=2000 && +year(x)<2010],
    ['2010 onwards', x=>+year(x)>=2010]
  ];
  const eras=groups.map(([label,test])=>[label,titles.filter(test)]).filter(([,items])=>items.length);
  const tabs=['All',...eras.map(([label])=>label)];
  app.innerHTML='<section class="page kids-library"><h1>Kids</h1>'+madeForYou()+'<div class="filters" aria-label="Cartoons by release year">'+
    tabs.map((label,i)=>'<button class="chip" data-era="'+i+'">'+label+'</button>').join('')+'</div>'+
    '<div data-cartoons></div>'+resumeRail()+'<small>Series metadata and artwork from <a href="https://www.tvmaze.com/">TVmaze</a>.</small></section>';
  const buttons=app.querySelectorAll('[data-era]');
  function choose(index){
    buttons.forEach((button,i)=>{
      button.classList.toggle('active',i===index);
      button.setAttribute('aria-pressed',String(i===index));
    });
    app.querySelector('[data-cartoons]').innerHTML=index?grid(eras[index-1][1]):
      grid(titles.filter(x=>!x.catalogKey),'Sign in to open the Kids catalog.')+
      eras.map(([label,items])=>{
        const series=items.filter(x=>x.catalogKey);
        return series.length?'<h2>'+label+'</h2>'+grid(series):'';
      }).join('');
  }
  buttons.forEach((button,i)=>button.onclick=()=>choose(i));
  choose(0);announceReleases();
}
function kidsRoute(page,arg,tab,rev){
  const titles=kidsCatalog();
  if(page==='made-for-you')return collectionPage(page,'');
  if(page==='title'){
    const x=titles.find(t=>id(t)===arg);
    if(x)detail(x,tab,rev);
    else app.innerHTML='<section class="page"><h1>This title is outside Kids</h1><a class="btn" href="#home">Browse Kids</a></section>';
  }else if(page==='search'){
    app.innerHTML='<section class="page"><h1>Search Kids</h1><input type="search" aria-label="Search Kids" placeholder="Search Kids"><div data-kids-results></div></section>';
    const input=app.querySelector('input'),results=app.querySelector('[data-kids-results]');
    const normalize=t=>t.toLowerCase().replace(/&/g,'and').replace(/[^a-z0-9]/g,'');
    const update=()=>{results.innerHTML=grid(titles.filter(x=>normalize(x.title).includes(normalize(input.value))),'No matching Kids titles.')};
    update();input.oninput=update;input.focus();
  }else if(['profile','watchlist','watched','downloads','notifications','settings'].includes(page))accountPage(page);
  else if(page==='movies'||page==='series'){
    app.innerHTML='<section class="page"><h1>'+ (page==='movies'?'Kids movies':'Kids shows')+'</h1>'+grid(titles.filter(x=>Number(x.subjectType)===(page==='movies'?1:2)))+'</section>';
  }else kidsHome();
}
function landing(){
  if(kidsMode()){kidsHome();return}
  app.innerHTML='<div class="home-light" aria-hidden="true"><img class="home-ambient" alt=""></div>'+phoneCategories+homeSpotlight()+'<div class="body discover-shelves">'+
    '<button type="button" class="btn cat-phone" data-categories>Categories</button>'+shelf('New Releases',forYou(browseTitles('new-releases')).slice(0,40),'new-releases')+
    madeForYou()+shelf('Trending now',forYou(browseTitles('trending').filter(match)).slice(0,40),'trending',true)+
    resumeRail()+picksRail()+rankedRail()+'<a class="chip" href="#upcoming">Coming soon · Set release reminders →</a>'+
    ['movies','series','cartoons','made-in-africa','made-in-asia','k-dramas','anime'].map(k=>shelf(browseNames[k],forYou(browseTitles(k)).slice(0,40),k)+(k==='made-in-asia'?shelf('Old Is Gold',forYou(oldGold()).slice(0,40),'old-is-gold').replace(/<a[^>]*href="#old-is-gold"[^>]*>[^<]*<\/a>/,''):'')).join('')+footer+'</div>';
  scheduleSpotlight();
  tintHomeArtwork();announceReleases();
}
function searchPage(){app.innerHTML='<section class="page"><h1>Search</h1><input id="query" type="search" aria-label="Search movies and series" placeholder="Search movies and series…" value="'+esc(lastQuery)+'"><div id="results"></div></section>';paintResults();let q=document.querySelector('#query');q.focus();q.oninput=()=>{lastQuery=q.value;runSearch()}}
const explicit=/\b(porn\w*|xxx|erotic\w*|nude\w*|hentai)\b/i;
function paintResults(){results=results.filter(x=>!adultMovie(x)&&!explicit.test(x.title||''));let el=document.querySelector('#results');if(el)el.innerHTML=(searchState?'<p class="hint" style="margin-bottom:16px">'+esc(searchState)+'</p>':'')+grid(results,'No matching titles. Try another name.')}
function runSearch(){clearTimeout(timer);let ticket=++lookup,q=lastQuery.trim().toLowerCase();
if(/^(19|20)\d\d$/.test(q)){
  // A year shows well-known titles from that year, not every file with the number in its name.
  const popular=[...records.values()].filter(x=>Number(x.imdbRatingCount)>=500).sort((a,b)=>b.imdbRatingCount-a.imdbRatingCount);
  const ofYear=popular.filter(x=>year(x)===q);
  results=(ofYear.length?ofYear:popular).slice(0,60);searchState=ofYear.length?'Popular in '+q:'Nothing popular from '+q+' yet. Popular now:';paintResults();return;
}
results=[...records.values()].filter(x=>!q||x.title.toLowerCase().includes(q)).slice(0,q?80:12);searchState=q?'Searching…':'Browse titles';paintResults();if(!q)return;timer=setTimeout(async()=>{try{let j=await request('search',{keyword:lastQuery.trim(),page:1,perPage:40});if(ticket!==lookup)return;let found=arr(j,['items','results','subjectList']);found.forEach(remember);results=[...new Map([...found,...results].map(x=>[id(x),records.get(id(x))])).values()];searchState=results.length+' results'}catch{if(ticket!==lookup)return;searchState='Live search is unavailable. Showing matches from the saved catalog.'}paintResults()},300)}
function mediaOptions(response,watch){
  const options=new Map();
  let preferred='';
  function add(item,kind){
    if(!item || item.vipLocked)return;
    const label=item.quality||item.resolution||item.name||'Default';
    const url=watch
      ? safe(item.streamUrl||(kind==='stream' && item.url)||item.proxyUrl)
      : safe(item.downloadUrl||(kind==='download' && item.url));
    if(url && !options.has(label))options.set(label,{label,url,relay:!!item.directUrl});
  }
  for(const node of nodes(response)){
    for(const item of node.qualities||[])add(item,'quality');
    for(const item of node.availableStreams||[])add(item,'stream');
    for(const item of node.downloads||[])add(item,'download');
    if(node.bestQuality && !node.bestQuality.vipLocked){
      add(node.bestQuality,'quality');
      preferred=node.bestQuality.quality||node.bestQuality.resolution;
    }
    if(watch && !options.size && !node.bestQuality?.vipLocked && safe(node.bestQualityUrl)){
      options.set('Default',{label:'Default',url:safe(node.bestQualityUrl)});
    }
  }
  const all=[...options.values()];
  if(watch && preferred)return all.sort((a,b)=>Number(b.label===preferred)-Number(a.label===preferred));
  return all;
}
function overview(x){
  const facts=[['Release date',x.releaseDate||year(x)],['Country',x.countryName],['Genre',tags(x).join(', ')]].filter(([,value])=>value);
  const description=plotText(x)||synopses[x.title];
  const trailer=safe(x.trailer?.videoAddress?.url);
  const artwork=landscapeArt(x);
  const details=facts.map(([label,value])=>'<div><dt>'+esc(label)+'</dt><dd>'+esc(value)+'</dd></div>').join('');
  return '<section class="title-feature">'+(artwork?featurePhoto(x,'title-backdrop'):'')+
    '<div class="title-copy">'+filmLabel(x)+'<h1>'+wordmark(x)+'</h1><p class="film-facts">'+filmFacts(x)+'</p><div class="marquee-badges">'+filmBadges(x)+'</div>'+'<section aria-label="About"><p class="title-description" data-plot>'+esc(description||'Loading synopsis…')+'</p></section>'+
    '<dl class="title-facts">'+details+'</dl><div class="actions"><a class="btn primary" href="'+detailLink(x,'watch')+'">'+icon('play')+'Play Now</a>'+
    watchBtn(x)+'<a class="btn" href="'+detailLink(x,'downloads')+'">Download options</a>'+
    (trailer?'<button class="btn" data-trailer>'+icon('play')+'Play trailer</button>':'')+'</div></div><div class="title-rails artwork-picks">'+picksRail(x)+'</div></section>';
}
function plotText(record){
  return [record?.description,record?.synopsis,record?.overview,record?.plot]
    .find(value=>typeof value==='string' && value.trim() && value.trim().toLowerCase()!==record?.title?.trim().toLowerCase())?.trim() || '';
}
const pendingPlots=new Map();
async function fetchPlot(x){
  if(!x.subjectId)await resolveCollectionMovie(x);
  const response=await request('detail',{subjectId:String(x.subjectId)});
  for(const node of nodes(response)){
    for(const record of [node.subject,node.detail?.subject,node.detail,node]){
      if(record?.subjectId && String(record.subjectId)!==String(x.subjectId))continue;
      const plot=plotText({...record,title:x.title});
      if(plot)return plot;
    }
  }
  return '';
}
function showMissingPlot(x,element){
  if(plotText(x)||synopses[x.title])return;
  const cacheKey=id(x);
  if(!pendingPlots.has(cacheKey)){
    pendingPlots.set(cacheKey,fetchPlot(x).catch(()=> '').finally(()=>pendingPlots.delete(cacheKey)));
  }
  pendingPlots.get(cacheKey).then(plot=>{
    if(plot){
      x.description=plot;
      const stored=records.get(cacheKey);
      if(stored)stored.description=plot;
    }
    element.textContent=plot; element.hidden=!plot;
  });
}
function titleOverview(x){
  app.innerHTML=overview(x)+'<section class="body"><div data-preview></div>'+titleRails(x,false)+'</section>';
  paintDesign(app.querySelector('.title-feature'),x);
  showMissingPlot(x,app.querySelector('[data-plot]'));
  const button=app.querySelector('[data-trailer]');
  if(button)button.onclick=()=>{
    const preview=app.querySelector('[data-preview]');
    preview.innerHTML='<video class="trailer-player" controls playsinline autoplay src="'+esc(safe(x.trailer.videoAddress.url))+'"></video><p role="status"></p>';
    expandPlayer(preview.querySelector('video'));
    preview.querySelector('video').onerror=()=>{preview.querySelector('p').textContent='The trailer could not be loaded.'};
    preview.scrollIntoView({block:'nearest'});
  };
}
function mediaHeading(x){
  return '<section class="media-heading"><a href="'+detailLink(x)+'">‹ Title details</a><div class="eyebrow">'+kind(x)+'</div><h1>'+esc(x.title)+'</h1>'+meta(x)+'</section>';
}
let sleepTimer,sleepUntil=0;
function nextEpisode(seasons,season,episode){
  const current=seasons.find(row=>row.season===season);
  if(!current)return null;
  if(episode<current.episodes)return [season,episode+1];
  const next=seasons.find(row=>row.season>season);
  return next?[next.season,1]:null;
}
function viewingControls(video,title,seasons,season,episode){
  const wrap=video.closest('.cinema-player'),panel=document.createElement('details');
  panel.className='viewing-controls';
  panel.innerHTML='<summary>Playback controls</summary><div class="viewing-options"></div>';
  wrap.append(panel);
  const options=panel.lastElementChild;
  const qualities=wrap.parentElement.querySelectorAll('[data-quality]');
  options.append(...qualities);
  if(qualities.length){
    const apply=document.createElement('button');
    apply.type='button';apply.className='btn';apply.dataset.applyQuality='';apply.textContent='Apply quality';apply.disabled=true;
    options.append(apply);
  }
  function button(label,act){
    const b=document.createElement('button');b.type='button';b.className='btn';b.textContent=label;b.onclick=act;options.append(b);
  }
  function select(label,choices,value,change){
    const field=document.createElement('label'),input=document.createElement('select');
    field.append(label+' ',input);options.append(field);
    for(const [key,text] of choices)input.add(new Option(text,key));
    input.value=value;input.onchange=()=>change(input.value);return input;
  }
  function seek(seconds){
    if(Number.isFinite(video.duration))video.currentTime=Math.max(0,Math.min(video.duration,video.currentTime+seconds));
  }
  button('↶ 10 sec',()=>seek(-10));button('10 sec ↷',()=>seek(10));
  button('Play from start',()=>{video.currentTime=0;video.play().catch(()=>{})});
  const rates=[0.5,0.75,1,1.25,1.5,2],rate=Number(read('sc-speed',1));
  function speed(n){video.defaultPlaybackRate=n;video.playbackRate=n}
  speed(rates.includes(rate)?rate:1);
  select('Speed',rates.map(n=>[n,n+'×']),video.playbackRate,v=>{speed(Number(v));localStorage.setItem('sc-speed',JSON.stringify(Number(v)))});
  const sizes={small:'0.9rem',medium:'1.2rem',large:'1.65rem'};
  function captionSize(k){wrap.style.setProperty('--caption-size',sizes[k]||sizes.medium)}
  const size=read('sc-caption-size','medium');captionSize(size);
  select('Caption size',Object.keys(sizes).map(k=>[k,k]),size,v=>{captionSize(v);localStorage.setItem('sc-caption-size',JSON.stringify(v))});
  const next=nextEpisode(seasons,season,episode);
  if(next){
    const advance=()=>{location.hash=detailLink(title,'watch')+'/'+next.join('/')};
    button('Next episode',()=>{nextPlaybackHash=detailLink(title,'watch')+'/'+next.join('/');advance()});
    const field=document.createElement('label'),toggle=document.createElement('input');toggle.type='checkbox';toggle.checked=read('sc-auto-next',false);
    toggle.onchange=()=>localStorage.setItem('sc-auto-next',JSON.stringify(toggle.checked));field.append(toggle,' Autoplay next episode');options.append(field);
    video.addEventListener('ended',()=>{if(toggle.checked&&video.isConnected&&!document.hidden){nextPlaybackHash=detailLink(title,'watch')+'/'+next.join('/');advance()}});
  }
  const timerOptions=[[0,'Off'],[15,'15 min'],[30,'30 min'],[60,'60 min']];
  if(sleepUntil>Date.now())timerOptions.push([-1,'Active']);
  const timerSelect=select('Sleep timer',timerOptions,sleepUntil>Date.now()?-1:0,v=>{
    if(v==='-1')return;
    clearTimeout(sleepTimer);sleepUntil=Number(v)?Date.now()+Number(v)*60000:0;
    if(sleepUntil)sleepTimer=setTimeout(()=>{sleepUntil=0;document.querySelector('#sources video')?.pause();const current=document.querySelector('[data-sleep]');if(current)current.value=0},Number(v)*60000);
  });
  timerSelect.dataset.sleep='';
  if(document.pictureInPictureEnabled&&video.requestPictureInPicture){
    button('Picture in picture',async()=>{try{if(document.pictureInPictureElement===video)await document.exitPictureInPicture();else await video.requestPictureInPicture()}catch{announce('Picture in picture is unavailable for this video.')}});
  }
  wrap.tabIndex=0;wrap.setAttribute('aria-label','Player. Space to play or pause, left and right arrows to seek, M to mute.');
  wrap.addEventListener('keydown',e=>{
    if(![wrap,video].includes(e.target)||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.key==='ArrowLeft')seek(-10);else if(e.key==='ArrowRight')seek(10);else if(e.key===' '){if(video.paused)video.play().catch(()=>{});else video.pause()}else if(e.key.toLowerCase()==='m')video.muted=!video.muted;else return;
    e.preventDefault();
  });
}
function announce(message,undo){
  document.querySelector('.cinema-notice')?.remove();
  const box=document.createElement('div');box.className='cinema-notice';box.setAttribute('role','status');box.textContent=message;
  if(undo){const b=document.createElement('button');b.type='button';b.textContent='Undo';b.onclick=async()=>{b.disabled=true;await undo()};box.append(b)}
  document.body.append(box);setTimeout(()=>box.remove(),12000);
}
async function changeResume(key,hide){
  const x=records.get(key);if(!x||!viewer)return;
  try{
    await writeEntry('resumeVisibility',x,hide);
    for(const row of watched)if(id(row.item)===key)row.item.resumeHidden=hide;
    if(!location.hash||location.hash==='#home')landing();
    const section=app.querySelector('[data-title-resume]');if(section)section.innerHTML=resumeRail();
    announce(hide?'Removed from Continue Watching.':'Restored to Continue Watching.',hide?()=>changeResume(key,false):null);
  }catch{announce('Could not update Continue Watching. Try again.')}
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('[data-hide-resume]');if(!b)return;
  b.disabled=true;await changeResume(b.dataset.hideResume,true);b.disabled=false;
});
function artworkPlaceholder(x){
  const src=landscapeArt(x);
  return '<div class="screen-wait" role="status">'+(src?'<img alt="" src="'+esc(src)+'">':'')+'<strong>Getting your movie ready…</strong></div>';
}
function introRange(data){
  const a=Number(data.intro?.start??data.intro_start),b=Number(data.intro?.end??data.intro_end);
  return a>=0&&Number.isFinite(b)&&b>a&&b-a<=600?[a,b]:null;
}
function playbackTools(video,data){
  const wrap=video.parentElement;
  const meter=document.createElement('small');
  meter.className='connection-meter';
  wrap.querySelector('.viewing-options').prepend(meter);
  const feedback=document.createElement('output');
  feedback.className='seek-feedback';feedback.hidden=true;wrap.append(feedback);
  let timeout,tap,delayed;
  const update=()=>{
    let ahead=0;
    for(let i=0;i<video.buffered.length;i++)if(video.buffered.start(i)<=video.currentTime&&video.buffered.end(i)>=video.currentTime)ahead=video.buffered.end(i)-video.currentTime;
    const connection=navigator.connection?.effectiveType;
    meter.textContent=!navigator.onLine?'Offline':(connection?connection.toUpperCase()+' · ':'')+
      (video.readyState<2?'Waiting for video':ahead<2?'Low buffer':ahead<8?'Buffering ahead':'Stable')+' · '+Math.floor(ahead)+'s buffered';
  };
  function seek(t){
    if(!Number.isFinite(video.duration))return;
    video.currentTime=Math.max(0,Math.min(video.duration,video.currentTime+t));
    feedback.textContent=(t>0?'+':'−')+'10 s';feedback.hidden=false;
    clearTimeout(timeout);timeout=setTimeout(()=>feedback.hidden=true,700);
  }
  wrap.addEventListener('pointerup',e=>{
    if(e.pointerType!=='touch'||!e.isPrimary||!e.target.matches('video,.wake-player'))return;
    const r=video.getBoundingClientRect(),x=(e.clientX-r.left)/r.width;
    if(e.clientY>r.bottom-48||e.clientY<r.top+40||x>.4&&x<.6){tap=null;return}
    const side=x<.5?-1:1;
    if(tap?.side===side&&e.timeStamp-tap.time<350){seek(side*10);tap=null}
    else tap={side,time:e.timeStamp};
  },true);
  for(const event of ['timeupdate','progress','loadedmetadata','play','pause'])video.addEventListener(event,update);
  const stop=()=>{clearTimeout(delayed);wrap.classList.remove('buffering')};
  for(const event of ['waiting','play','seeking'])video.addEventListener(event,()=>{
    stop();delayed=setTimeout(()=>{if(!video.paused&&video.readyState<3&&!video.error)wrap.classList.add('buffering')},400);
  });
  for(const event of ['playing','pause','error','ended','emptied','canplay'])video.addEventListener(event,stop);
  const range=introRange(data);
  if(range){
    const skip=document.createElement('button');skip.type='button';skip.className='btn skip-intro';skip.hidden=true;skip.textContent='Skip intro';
    skip.onclick=()=>{video.currentTime=range[1]};wrap.append(skip);
    video.addEventListener('timeupdate',()=>skip.hidden=!(video.currentTime>=range[0]&&video.currentTime<range[1]&&range[1]<video.duration));
  }
  update();
}
const recoveryState=new WeakMap();
function prepareRecovery(video){
  const state={time:0,attempts:0,playing:false};
  recoveryState.set(video,state);
  video.addEventListener('play',()=>state.playing=true);
  video.addEventListener('pause',()=>{if(!video.error)state.playing=false});
  video.addEventListener('timeupdate',()=>{if(!video.error&&video.currentTime>0)state.time=video.currentTime});
  video.addEventListener('seeked',()=>{if(!video.error)state.time=video.currentTime});
}
function restartStream(video,status,source){
  const position=recoveryState.get(video)?.time||video.currentTime;
  status.replaceChildren();
  if(position>0)video.onloadedmetadata=()=>{
    if(Number.isFinite(video.duration))video.currentTime=Math.min(position,video.duration);
    video.onloadedmetadata=null;
  };
  video.src=playbackUrl(source);
  startPlayer(video,status);
}
function expandPlayer(video){
  const wrap=document.createElement('div');
  wrap.className='cinema-player';
  video.replaceWith(wrap);wrap.append(video);
  const button=document.createElement('button');
  button.className='btn expand-player';button.textContent='Fullscreen';wrap.append(button);
  const wake=document.createElement('button');
  wake.type='button';wake.className='wake-player';wake.setAttribute('aria-label','Show playback controls');wake.hidden=true;wrap.append(wake);
  let idle;
  function show(){
    clearTimeout(idle);wrap.classList.remove('player-idle');wake.hidden=true;video.controls=true;
    idle=setTimeout(()=>{
      if(!wrap.isConnected||wrap.querySelector(':focus-visible:not(video):not(.wake-player)'))return;
      for(const panel of wrap.querySelectorAll('details[open]'))panel.open=false;
      wrap.classList.add('player-idle');wake.hidden=false;video.controls=false;
    },4000);
  }
  wake.onclick=show;
  wrap.addEventListener('pointermove',e=>{if(e.pointerType!=='touch')show()});
  for(const event of ['click','keydown','focusin','focusout'])wrap.addEventListener(event,show);
  show();
  const exit=()=>{wrap.classList.remove('expanded');button.textContent='Fullscreen'};
  wrap.onfullscreenchange=()=>{button.textContent=document.fullscreenElement===wrap?'Exit fullscreen':'Fullscreen'};
  wrap.onkeydown=e=>{if(e.key==='Escape')exit()};
  button.onclick=async()=>{
    if(wrap.classList.contains('expanded')){exit();return}
    if(document.fullscreenElement===wrap){await document.exitFullscreen();return}
    if(wrap.requestFullscreen)try{await wrap.requestFullscreen();return}catch{}
    if(video.webkitEnterFullscreen)try{video.webkitEnterFullscreen();return}catch{}
    wrap.classList.add('expanded');button.textContent='Exit expanded view';button.focus();
  };
}
function subtitlePicker(options,onChange){
  const root=document.createElement('details'),summary=document.createElement('summary'),group=document.createElement('fieldset');
  root.className='subtitle-picker';
  const legend=document.createElement('legend');
  legend.textContent='Subtitle language';group.append(legend);
  root.append(summary,group);
  function sync(value){
    for(const button of group.querySelectorAll('button'))button.setAttribute('aria-pressed',String(button.value===value));
    const selected=options.find(o=>o.value===value)||options[0];
    summary.textContent='Subtitles · '+selected.label;
  }
  for(const option of options){
    const button=document.createElement('button');
    button.type='button';button.value=option.value;button.textContent=option.label;button.dir='auto';
    group.append(button);
    button.onclick=()=>{
      sync(option.value);root.open=false;summary.focus();onChange(option.value);
    };
  }
  root.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();root.open=false;summary.focus()}
  };
  sync(options[0].value);
  return {root,sync};
}

function parseCaptionCues(text){
  const cues=[];
  const timestamp=value=>value.replace(',','.').split(':').reduce((sum,part)=>sum*60+Number(part),0);
  for(const block of text.replace(/\r\n?/g,'\n').split(/\n[ \t]*\n/)){
    const lines=block.split('\n');
    const index=lines.findIndex(line=>line.includes('-->'));
    if(index<0)continue;
    const times=lines[index].trim().match(/^((?:\d+:)?\d{1,2}:\d{2}[.,]\d+)\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d+)/);
    if(!times)continue;
    const start=timestamp(times[1]),end=timestamp(times[2]);
    const body=lines.slice(index+1).join('\n').replace(/\\N/gi,'\n').trim();
    if(end>start&&body)cues.push({start,end,body});
  }
  return cues;
}
async function captionError(response){
  if(response.headers.get('Content-Type')?.startsWith('text/plain'))return (await response.text()).slice(0,350);
  return 'Subtitle request returned HTTP '+response.status+'.';
}
async function attachCaptions(video,query){
  const wrap=video.closest('.cinema-player');
  const notice=document.createElement('p');notice.className='hint';notice.setAttribute('role','status');
  wrap.after(notice);
  const url='/api/cinebase/subtitles?'+query;
  try{
    const response=await fetch(url);
    if(!response.ok)throw Error(await captionError(response));
    const tracks=await response.json();
    if(!video.isConnected)return;
    if(!tracks.length){notice.textContent='No subtitles available for this title or episode.';return}
    const options=[{value:'',label:'Off'},...tracks.map(t=>({value:t.id,label:t.label||t.language}))];
    const captionLayer=document.createElement('div');
    captionLayer.className='stream-caption';captionLayer.hidden=true;video.after(captionLayer);
    const loaded=new Map();let selected=null,ticket=0;
    let offset=Number(read('sc-caption-offset',0))||0;
    const control=document.createElement('label'),timing=document.createElement('select');
    control.append('Subtitle timing ',timing);wrap.querySelector('.viewing-options').append(control);
    for(let n=-10;n<=10;n++){const seconds=n/2;timing.add(new Option(seconds===0?'In sync':Math.abs(seconds)+'s '+(seconds<0?'earlier':'later'),seconds))}
    timing.value=String(offset);
    function syncTrack(entry){
      if(!entry.track)return;
      entry.track.mode='hidden';
      for(const old of Array.from(entry.track.cues||[]))entry.track.removeCue(old);
      for(const c of entry.cues)if(c.end+offset>0)entry.track.addCue(new VTTCue(Math.max(0,c.start+offset),c.end+offset,c.body));
      entry.track.mode='disabled';
    }
    timing.onchange=()=>{offset=Number(timing.value);localStorage.setItem('sc-caption-offset',JSON.stringify(offset));for(const entry of loaded.values())syncTrack(entry);render()};
    function render(){
      const nativeFullscreen=document.fullscreenElement===video||video.webkitDisplayingFullscreen;
      if(selected?.track)selected.track.mode=nativeFullscreen?'showing':'disabled';
      const text=(selected?.cues||[]).filter(c=>c.start+offset<=video.currentTime && video.currentTime<c.end+offset).map(c=>c.body.replace(/<[^>]*>/g,'')).join('\n');
      captionLayer.textContent=text;captionLayer.hidden=!text||nativeFullscreen;
    }
    for(const event of ['timeupdate','seeked','webkitbeginfullscreen','webkitendfullscreen','fullscreenchange'])video.addEventListener(event,render);
    const picker=subtitlePicker(options,async value=>{
      const current=++ticket;
      if(selected?.track)selected.track.mode='disabled';
      selected=null;render();notice.textContent='';
      if(!value)return;
      try{
        if(!loaded.has(value)){
          notice.textContent='Loading subtitles…';
          const file=await fetch(url+'&track='+encodeURIComponent(value));
          if(!file.ok)throw Error(await captionError(file));
          const cues=parseCaptionCues(await file.text());
          if(current!==ticket||!video.isConnected)return;
          if(!cues.length)throw Error('No timed captions could be read from this track.');
          const meta=tracks.find(t=>t.id===value);
          let track=null;
          try{
            track=video.addTextTrack('subtitles',meta.label,meta.language);
            track.mode='hidden';
            syncTrack({track,cues});
          }catch{track=null}
          loaded.set(value,{cues,track});
        }
        selected=loaded.get(value);notice.textContent='';render();
      }catch(error){
        if(current!==ticket)return;
        picker.sync('');notice.textContent=error.message||'This subtitle track could not be loaded.';
      }
    });
    wrap.querySelector('.viewing-options').prepend(picker.root);
  }catch(error){notice.textContent=error.message||'Subtitle languages could not be loaded.'}
}
function fileSize(mb){
  if(!Number.isFinite(mb))return 'Size unavailable';
  const gb=mb>=1000;
  return (gb?mb/1000:mb).toLocaleString(undefined,{maximumFractionDigits:gb?2:1})+(gb?' GB':' MB');
}
function selectionSize(rows,quality){
  let sum=0,missing=0,pending=0,count=0;
  for(const row of rows){
    if(!row.check.checked||row.check.disabled)continue;
    count++;
    const mb=row.options?.sizesMB?.[quality];
    if(Number.isFinite(mb))sum+=mb;
    else if(row.options===undefined)pending++;
    else missing++;
  }
  const partial=pending+missing>0;
  const amount=partial?(count>pending+missing?fileSize(sum)+' known':''):'Estimated total '+fileSize(sum);
  return [count+' episode'+(count===1?'':'s')+' selected',amount,pending?'Checking '+pending+'…':'',missing?'Size unavailable for '+missing:''].filter(Boolean).join(' · ');
}
async function downloadSubtitles(el,query){
  const field=document.createElement('div');
  field.className='subtitle-download';
  field.innerHTML='<span data-picker>Loading subtitle languages…</span> <a hidden>Download subtitle</a><p class="hint" role="status"></p>';
  el.prepend(field);
  let language='';
  const slot=field.querySelector('[data-picker]'),fallback=field.querySelector('a'),note=field.querySelector('p');
  const subtitleURL=params=>{
    const q=new URLSearchParams(params);
    q.delete('quality');q.set('language',language);
    return '/api/cinebase/subtitles?'+q;
  };
  function update(value){
    language=value;fallback.textContent='Download subtitle';
    fallback.hidden=!language;
    if(language){
      fallback.href=subtitleURL(query);
      note.textContent='Your video and subtitle download as separate files. Allow multiple downloads if your browser asks.';
    }else note.textContent='';
  }

  // Capture both single-quality and season episode links before native navigation.
  el.subtitleListener?.abort();
  el.subtitleListener=new AbortController();
  el.addEventListener('click',event=>{
    if(!field.isConnected)return;
    const link=event.target.closest('a[href]');
    if(!language||!link||['pause','resume','done'].includes(link.dataset.transferAction))return;
    const url=new URL(link.href);
    if(url.origin!==location.origin||url.pathname!=='/api/cinebase/download')return;
    const q=url.searchParams;
    const a=document.createElement('a');
    a.href=subtitleURL(q);a.download='';field.append(a);a.click();a.remove();
    fallback.href=subtitleURL(q);
    fallback.textContent=Number(q.get('episode'))?'Download subtitle · Episode '+q.get('episode'):'Download subtitle';
  },{capture:true,signal:el.subtitleListener.signal});
  try{
    const r=await fetch('/api/cinebase/subtitles?'+query);
    if(!r.ok)throw Error(await captionError(r));
    const tracks=await r.json();
    const options=[{value:'',label:'No subtitles'}];
    const languages=new Set();
    for(const t of tracks){
      if(!t.language||languages.has(t.language))continue;
      languages.add(t.language);options.push({label:t.label||t.language,value:t.language});
    }
    if(languages.size)slot.replaceWith(subtitlePicker(options,update).root);else slot.textContent='Subtitles';
    if(!languages.size)note.textContent='No subtitle tracks are available for this selection.';
  }catch(error){slot.textContent='Subtitles';note.textContent=error.message||'Subtitle languages could not be loaded.'}
}

async function seasonDownloads(el,query,initial){
  const qualities=initial.qualities;
  const box=document.createElement('section');box.className='season-downloads';el.append(box);
  try{
    let count=initial.seasons?.find(row=>row.season===Number(query.get('season')))?.episodes;
    if(!count){
      const r=await fetch('/api/cinebase/season?'+query);
      if(!r.ok)throw Error();
      count=(await r.json()).count;
    }
    if(!box.isConnected)return;
    box.innerHTML='<h3>Download season '+esc(query.get('season'))+'</h3><label>Quality <select></select></label><label><input type="checkbox" data-all checked> All episodes</label><div class="episode-picks"></div><p class="bulk-total" aria-live="polite"></p><button class="btn primary" type="button">Download selected episodes</button><p class="hint">Your browser may ask to allow multiple downloads. You can also use the individual episode links.</p>';
    const select=box.querySelector('select'),all=box.querySelector('[data-all]'),list=box.querySelector('.episode-picks'),button=box.querySelector('button');
    for(const quality of qualities)select.add(new Option(quality,quality));
    const links=[];
    for(let n=1;n<=count;n++){
      const row=document.createElement('div'),check=document.createElement('input'),a=document.createElement('a');
      check.type='checkbox';check.checked=true;check.setAttribute('aria-label','Select episode '+n);
      a.textContent='Episode '+n;row.append(check,a);list.append(row);links.push({n,check,a,options:n===Number(query.get('episode'))?initial:undefined});
    }
    const refresh=()=>{
      for(const {n,a,check,options} of links){
        const params=new URLSearchParams(query);params.set('episode',n);params.set('quality',select.value);
        check.disabled=Boolean(options&&!options.qualities.includes(select.value));
        a.textContent='Episode '+n+' · '+(check.disabled?'Quality unavailable':options===undefined?'Checking…':fileSize(options?.sizesMB?.[select.value]));
        if(check.disabled)a.removeAttribute('href');
        else a.href='/api/cinebase/download?'+params;
        a.download='';
      }
      const eligible=links.filter(x=>!x.check.disabled);
      const chosen=eligible.filter(x=>x.check.checked).length;
      button.disabled=!chosen;all.checked=chosen>0&&chosen===eligible.length;
      all.indeterminate=chosen>0&&chosen<eligible.length;
      box.querySelector('.bulk-total').textContent=selectionSize(links,select.value);
    };
    all.onchange=()=>{for(const {check} of links)check.checked=all.checked;refresh()};
    list.onchange=refresh;select.onchange=refresh;refresh();
    button.onclick=()=>{for(const {check,a} of links)if(check.checked&&!check.disabled)a.click()};
    const waiting=links.filter(row=>!row.options);
    let cursor=0;
    async function loadSizes(){
      while(box.isConnected&&cursor<waiting.length){
        const row=waiting[cursor++],params=new URLSearchParams(query);
        params.set('episode',row.n);
        try{
          const response=await fetch('/api/cinebase/options?'+params);
          if(!response.ok)throw Error();
          row.options=await response.json();
        }catch{row.options=null}
        if(box.isConnected)refresh();
      }
    }
    await Promise.all(Array.from({length:Math.min(3,waiting.length)},loadSizes));
  }catch{box.textContent='The episode list for this season is unavailable.'}
}

function qualityPreferenceKey(){
  return 'sc-quality:'+JSON.stringify([viewer?.accountId||'guest',viewer?.active?.id||'main']);
}
function startingQuality(sources){
  if(dataSaver() && sources.length){
    const heights=sources.map(x=>parseInt(x.label,10)||Infinity);
    return heights.indexOf(Math.min(...heights));
  }
  const preferred=read(qualityPreferenceKey(),null);
  const exact=sources.findIndex(x=>x.label===preferred);
  if(exact>=0)return exact;
  // Prefer 480p, then the closest lower resolution, then the smallest higher one.
  let selected=0,best=Infinity;
  sources.forEach(({label},index)=>{
    const match=/^(\d+)p?$/i.exec(String(label).trim());
    if(!match)return;
    const height=Number(match[1]);
    const rank=height<=480?480-height:480+height;
    if(rank<best){selected=index;best=rank}
  });
  return selected;
}
function playbackUrl(source){
  const url=new URL(source,location.origin);
  url.searchParams.set('attempt',crypto.randomUUID());
  return url.href;
}
async function explainPlaybackFailure(video,status){
  const source=video.currentSrc||video.src;
  const failure=video.error;
  if(!failure||!source)return;
  const entries=performance.getEntriesByName(source,'resource');
  let code=entries.at(-1)?.responseStatus;
  if(!code||code<400){
    try{
      const attempt=new URL(source).searchParams.get('attempt');
      if(attempt){
        const response=await fetch('/api/cinebase/playback-status?attempt='+encodeURIComponent(attempt),{cache:'no-store',signal:AbortSignal.timeout(5000)});
        if(response.ok)code=(await response.json()).status;
      }
    }catch{/* Keep a retry available for network failures. */}
  }
  if(!video.isConnected||video.error!==failure||(video.currentSrc||video.src)!==source)return;
  const messages={
    401:'The video provider denied access to this stream.',
    402:'Streaming is unavailable because the site’s CineBase streaming credit is exhausted.',
    403:'The video provider denied access to this stream.',
    404:'This quality is unavailable. Try another quality.',
    429:'The video provider is receiving too many requests. Try again later.'
  };
  const retry=document.createElement('button');
  retry.type='button';retry.className='btn';retry.textContent='Retry playback';
  retry.onclick=()=>restartStream(video,status,source);
  const state=recoveryState.get(video);
  if(state?.playing&&state.attempts<2&&!document.hidden&&([408,500,502,503,504].includes(code)||(!code&&failure.code===2))){
    const wait=++state.attempts*1500;
    status.textContent='Connection interrupted. Reconnecting…';
    const recover=()=>{
      if(!video.isConnected||video.error!==failure)return;
      if(!document.hidden&&navigator.onLine){restartStream(video,status,source);return}
      status.replaceChildren('Playback paused. ',retry);
    };
    setTimeout(recover,wait);return;
  }

  status.replaceChildren(document.createTextNode((messages[code]||'This stream could not play. Try another quality or retry playback.')+' '),retry);
}
function showPlayHint(video){
  if(!video.isConnected||!video.paused||video.error)return;
  document.querySelector('.playHint')?.remove();
  const hint=document.createElement('div');
  hint.className='playHint';
  hint.setAttribute('role','status');
  hint.textContent='Tap to play';
  const nav=document.getElementById('nav')?.getBoundingClientRect();
  if(nav?.height)hint.style.bottom=Math.max(16,window.innerHeight-nav.top+12)+'px';
  document.body.append(hint);
  const dismiss=()=>{
    hint.remove();
    video.removeEventListener('play',dismiss);
    video.removeEventListener('error',dismiss);
    window.removeEventListener('hashchange',dismiss);
    clearTimeout(timer);
  };
  const timer=setTimeout(dismiss,2000);
  video.addEventListener('play',dismiss);
  video.addEventListener('error',dismiss);
  window.addEventListener('hashchange',dismiss);
}
let nextPlaybackHash=null;
// Only explicit Play/Resume actions carry intent through the hash navigation.
app.addEventListener('click',event=>{
  const link=event.target.closest('a[data-start-playback],a.resume-tile');
  if(!link||event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
  nextPlaybackHash=link.hash;
});
function startPlayer(video,status){
  video.onplaying=()=>{status.textContent=''};
  video.preload='auto';
  video.play().catch(error=>{
    if(error.name==='NotAllowedError'){video.preload='none';showPlayHint(video)}
  });
}
function detail(x,tab,rev){if(tab==='overview'){titleOverview(x);return}const series=x.subjectType===2;app.innerHTML=mediaHeading(x)+'<section class="body"><div class="pageTabs">'+['overview','watch','downloads'].map(t=>'<a href="'+detailLink(x,t)+'" class="'+(tab===t?'on':'')+'">'+t[0].toUpperCase()+t.slice(1)+'</a>').join('')+'</div><div class="'+(tab==='watch'?'watchGlass':'watchGlass downloadGlass')+'">'+(series?'<div id="episode"><p class="hint" data-season-count aria-live="polite">Checking available seasons…</p><label><select aria-label="Season" id="season" disabled><option value="1">Season 1</option></select></label><label><select aria-label="Episode" id="ep" disabled><option value="1">Episode 1</option></select></label></div>':'')+'<div id="sources">Checking availability…</div></div>'+titleRails(x)+'</section>';if(series){
  const parts=location.hash.split('/'),form=app.querySelector('#episode');
  for(const [sel,value] of [['#season',parts[3]],['#ep',parts[4]]]){
    if(/^[1-9]\d{0,3}$/.test(value||''))form.querySelector(sel).replaceChildren(new Option(value,value,true,true));
  }
}
const playRequested=tab==='watch'&&nextPlaybackHash===location.hash;
nextPlaybackHash=null;
let current=0;async function load(){let token=++current,se=series?document.querySelector('#season').value:0,ep=series?document.querySelector('#ep').value:0,el=document.querySelector('#sources');el.innerHTML=tab==='watch'?artworkPlaceholder(x):'<div class="skeleton sk-mini" role="status" aria-label="Loading"><i></i><i></i><i></i></div>';try{if(!x.subjectId)await resolveCollectionMovie(x);if(!x.detailPath){let d=await request('detail',{subjectId:String(x.subjectId)});let rec=nodes(d).flatMap(n=>[n.subject,n.detail,n]).find(y=>y?.detailPath&&(!y.subjectId||String(y.subjectId)===String(x.subjectId)));if(!rec)throw Error('This title’s detail path is unavailable.');x.detailPath=rec.detailPath;remember(x)}const query=new URLSearchParams({subjectId:String(x.subjectId),detailPath:x.detailPath,season:se,episode:ep});
const response=await fetch('/api/cinebase/options?'+query);
if(!response.ok)throw Error('CineBase is unavailable.');
const data=await response.json();
if(epoch!==rev||current!==token)return;
if(series){
  const form=document.querySelector('#episode'),season=form.querySelector('#season'),episode=form.querySelector('#ep');
  const seasons=data.seasons||[];
  if(seasons.length){
    form.querySelector('[data-season-count]').textContent='';
    season.replaceChildren(...seasons.map(row=>new Option('Season '+row.season,row.season)));
    const row=seasons.find(row=>row.season===Number(se))||seasons[0];
    season.value=String(row.season);season.disabled=false;
    function setEpisodes(row,selected){
      episode.replaceChildren(...Array.from({length:row.episodes},(_,i)=>new Option('Episode '+(i+1),i+1)));
      episode.value=String(Math.min(selected,row.episodes));episode.disabled=false;
    }
    setEpisodes(row,Number(ep));
    season.onchange=()=>{setEpisodes(seasons.find(row=>String(row.season)===season.value),1);load()};
    episode.onchange=load;
    if(season.value!==String(se)||episode.value!==String(ep)){load();return}
  }else{
    form.querySelector('[data-season-count]').textContent='Season count unavailable.';
  }
}
const sources=data.qualities.map(label=>({label,url:(tab==='downloads'?'/api/cinebase/download?':'/api/cinebase/stream?')+new URLSearchParams([...query,['quality',label]])}));
if(tab==='downloads'&&viewer){
  el.downloadTracking?.abort();
  el.downloadTracking=new AbortController();
  el.addEventListener('click',event=>{
    const a=event.target.closest('a[href]');if(!a||['pause','resume','done'].includes(a.dataset.transferAction))return;
    const url=new URL(a.href);if(url.pathname!=='/api/cinebase/download')return;
    const q=url.searchParams,season=Number(q.get('season')),episode=Number(q.get('episode')),quality=q.get('quality');
    writeEntry('downloaded',x,false,season,episode,quality).then(()=>{
      const i=history.findIndex(v=>id(v)===id(x)&&v.season===season&&v.episode===episode);
      if(i>=0)history.splice(i,1);history.unshift({...titleSnapshot(x),season,episode,label:quality});
    }).catch(()=>{const msg=el.querySelector('[data-download-status]');if(msg)msg.textContent='Could not save this request to download history.'});
  },{signal:el.downloadTracking.signal});
}
const initialQuality=startingQuality(sources);

el.innerHTML=(sources.length?(tab==='watch'?'<video aria-label="'+esc(x.title)+'" preload="none" controls playsinline src="'+esc(playbackUrl(sources[initialQuality].url))+'">'+'</video>':'')+sources.map((v,i)=>tab==='watch'?'<button class="btn" data-quality="'+i+'" aria-pressed="'+(i===initialQuality)+'">'+esc(v.label)+'</button>':'<a class="btn" href="'+esc(v.url)+'" data-dl="'+i+'">Download · '+esc(v.label)+' · '+esc(fileSize(data.sizesMB?.[v.label]))+'</a>').join(''):'<p>No stream or download links are available for this selection.</p>');el.insertAdjacentHTML('beforeend','<p role="status" data-download-status></p>');const player=el.querySelector('video');if(player){prepareRecovery(player);if(viewer)trackProgress(player,x,Number(se),Number(ep));expandPlayer(player);viewingControls(player,x,data.seasons||[],Number(se),Number(ep));playbackTools(player,data);if(playRequested&&token===1&&!document.hidden)startPlayer(player,el.querySelector("[data-download-status]"));else showPlayHint(player);attachCaptions(player,query)}if(tab==='downloads'){downloadSubtitles(el,query);managedDownloads(el,x)}if(series&&tab==='downloads'&&sources.length){const toggle=document.createElement('button');toggle.className='chip';toggle.textContent='Season downloads';el.append(toggle);toggle.onclick=()=>{toggle.remove();seasonDownloads(el,query,data)}}if(player){player.onerror=()=>explainPlaybackFailure(player,el.querySelector('[data-download-status]'));if(player.error)player.onerror()};
let applied=initialQuality,pending=initialQuality;
el.onclick=e=>{
  if(!player)return;
  const apply=el.querySelector('[data-apply-quality]');
  const choice=e.target.closest('[data-quality]');
  if(choice){
    pending=Number(choice.dataset.quality);
    for(const option of el.querySelectorAll('[data-quality]'))option.setAttribute('aria-pressed',String(option===choice));
    apply.disabled=pending===applied;
    return;
  }
  if(!apply||!apply.contains(e.target)||pending===applied)return;
  const position=player.currentTime;
  const resume=!player.paused||Boolean(player.error);
  applied=pending;apply.disabled=true;
  try{localStorage.setItem(qualityPreferenceKey(),JSON.stringify(sources[applied].label))}catch{}
  player.onloadedmetadata=()=>{if(position>0&&Number.isFinite(player.duration))player.currentTime=Math.min(position,player.duration)};
  player.src=playbackUrl(sources[applied].url);
  el.querySelector('[data-download-status]').replaceChildren();
  if(resume)startPlayer(player,el.querySelector('[data-download-status]'));
};}catch(e){if(epoch!==rev||current!==token)return;if(series && !document.querySelector('#season')?.onchange)document.querySelector('[data-season-count]').textContent='Season list unavailable.';
el.innerHTML='<p>'+esc((e.message.includes('detail path')||e.message.includes('matching copy'))?e.message:'The provider could not return playback or download links.')+'</p><button class="btn" id="retry">Try again</button>';document.querySelector('#retry').onclick=load}}load();}
const watched=[];
const accountButton=document.querySelector('.user');
let viewer=null,accountError=false;
function titleSnapshot(x){
  const item={};
  for(const k of ['catalogKey','subjectId','detailPath','title','subjectType','genre','countryName','releaseDate','duration','imdbRatingValue','poster','back'])if(x[k]!=null)item[k]=x[k];
  if(item.subjectId)item.subjectId=String(item.subjectId);
  if(!item.poster)item.poster=pic(x);
  return item;
}
const regularMasks={crimson:'Crimson',turquoise:'Turquoise',periwinkle:'Periwinkle',gold:'Gold',emerald:'Emerald'};
const maskNames={...regularMasks,kids:'Kids'};
function avatarFace(key){
  const mask=Object.hasOwn(maskNames,key)?key:'crimson';
  return '<img class="cinema-mask" src="/avatars/'+mask+'.webp" alt="">';
}

let profileGrant=null;
const MAX_PROFILES=5;
// Shimmering outline of the home screen while an account loads.
async function withSkeleton(task){
  const cover=document.createElement('div');cover.className='sk-cover';
  cover.innerHTML='<div class="skeleton" role="status" aria-label="Loading"><i class="sk-hero"></i><i class="sk-title"></i><div class="sk-row"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div><i class="sk-title"></i><div class="sk-row"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div></div>';document.body.append(cover);
  try{const [result]=await Promise.all([task(),new Promise(done=>setTimeout(done,600))]);return result}
  finally{cover.remove()}
}
// Opening screen: choose a profile once per browser tab.
function profileGate(){
  if(!(viewer||lockedProfiles)||document.querySelector('.gate')||tabRead('sc-picked')||!navigator.onLine||location.hash.startsWith('#email-signin'))return;
  const source=kidsMode()?kidsCatalog():[...records.values()];
  const score=x=>(Number(x.imdbRatingValue)||0)+(Number(String(x.releaseDate||'').slice(0,4))-2000)/5;
  const films=source.filter(x=>x.cover?.url&&x.cover.height>x.cover.width&&x.cover.width>=700&&Number(x.imdbRatingValue)>=7).sort((a,b)=>score(b)-score(a)).slice(0,6);
  const gate=document.createElement('dialog');
  gate.className='gate';gate.setAttribute('aria-label','Who’s watching?');
  let editing=false,shot=0,paused=matchMedia('(prefers-reduced-motion: reduce)').matches;
  gate.innerHTML='<div class="gate-stage">'+films.map((x,i)=>'<img alt="" src="'+esc(x.cover.url)+'"'+(i?'':' class="on"')+'>').join('')+'</div><div class="gate-body"><div class="gate-film"><h2></h2><p></p><div class="gate-dots">'+films.map((x,i)=>'<button type="button" data-shot="'+i+'" aria-label="Show '+esc(x.title)+'"></button>').join('')+'</div></div><h1></h1><div class="gate-grid"></div></div>';
  const show=i=>{
    if(!films.length)return;shot=i;const x=films[i];
    gate.querySelectorAll('.gate-stage img').forEach((img,n)=>img.classList.toggle('on',n===i));
    gate.querySelectorAll('[data-shot]').forEach((dot,n)=>dot.setAttribute('aria-current',String(n===i)));
    gate.querySelector('h2').textContent=x.title;
    gate.querySelector('.gate-film p').textContent=[Number(x.imdbRatingValue)?'★ '+x.imdbRatingValue:'',String(x.releaseDate||'').slice(0,4),String(x.genre||'').split(',').slice(0,2).join(', ')].filter(Boolean).join('  ');
    gate.style.setProperty('--tint',x.cover.avgHueDark||'#3a1418');
  };
  // Wide screens get widescreen artwork when the art service has it.
  const widen=()=>{if(innerWidth<=innerHeight||dataSaver())return;films.forEach((x,i)=>fetchDesign(x).then(data=>{
    const url=artUrl(data,gate),img=gate.querySelectorAll('.gate-stage img')[i];if(!url||!img)return;
    const next=new Image();next.onload=()=>{img.src=url;img.classList.add('wide')};next.src=url;
  }).catch(()=>{}))};
  const paint=()=>{
    gate.classList.toggle('editing',editing);
    gate.querySelector('h1').textContent=editing?'Edit profiles':'Who’s watching?';
    gate.querySelector('.gate-grid').innerHTML=(viewer?.profiles||lockedProfiles).map(p=>'<button type="button" data-id="'+esc(p.id)+'" aria-label="'+(editing?'Edit ':'Watch as ')+esc(p.name)+'"><span>'+avatarFace(p.avatar)+'</span>'+esc(p.name)+'</button>').join('')+
      (viewer&&viewer.profiles.length<MAX_PROFILES?'<button type="button" data-add><span aria-hidden="true">+</span>Add profile</button>':'')+
      (!viewer?'':'<button type="button" data-edit><span aria-hidden="true">'+(editing?'✓':'✎')+'</span>'+(editing?'Done':'Edit')+'</button>');
  };
  const timer=setInterval(()=>{if(!paused&&!document.hidden&&films.length)show((shot+1)%films.length)},5000);
  // TV remotes send arrow keys; OK presses the focused button.
  const start=()=>{if(!matchMedia('(pointer: coarse) and (max-width: 900px)').matches)gate.querySelector('[data-id]')?.focus()};
  gate.onkeydown=e=>{
    const step={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];if(!step)return;
    e.preventDefault();
    const tiles=[...gate.querySelectorAll('.gate-grid button')],dots=[...gate.querySelectorAll('[data-shot]')];
    const at=tiles.indexOf(document.activeElement),dot=dots.indexOf(document.activeElement),[x,y]=step;
    let next;
    if(dot>=0)next=y>0?tiles[0]:dots[dot+x];
    else if(at<0)next=tiles[0];
    else if(x)next=tiles[at+x];
    else{const cols=tiles.filter(t=>t.offsetTop===tiles[0].offsetTop).length;next=tiles[at+y*cols]||(y<0?dots[shot]:at<cols?tiles[tiles.length-1]:null)}
    next?.focus();next?.scrollIntoView({block:'nearest'});
  };
  async function open(profile,form){
    gate.close();
    if(!await loadViewer(profile,true)){gate.showModal();start();return}
    tabWrite('sc-picked','yes');clearInterval(timer);gate.remove();paintAccount();
    const hash=form?'#profile':'#home';
    if(location.hash!==hash)window.history.replaceState(null,'',location.pathname+hash);
    route();
    if(form)app.querySelector('[data-profile-form="'+form+'"]')?.click();
  }
  gate.oncancel=e=>e.preventDefault();
  gate.onclick=e=>{
    const b=e.target.closest('button');if(!b)return;
    if(b.dataset.shot!==undefined){paused=true;show(Number(b.dataset.shot))}
    else if(b.hasAttribute('data-edit')){editing=!editing;paint();gate.querySelector('[data-edit]').focus()}
    else if(b.hasAttribute('data-add'))open(viewer.active.id,'createProfile');
    else open(b.dataset.id,editing?'editProfile':'');
  };
  document.body.append(gate);paint();show(0);gate.showModal();start();widen();
}
async function featureRequest(action,body={},profile=viewer?.active.id){
  const r=await accountFetch(libraryUrl(profile)+'&action='+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'This change could not be saved.');
  return data;
}
function pinForm(name,mode,locked,submit,alternatives=[]){
  const box=document.createElement('dialog');
  const manage=mode==='manage';
  box.className='panel';
  box.innerHTML='<form><h2></h2><label data-old>Current PIN <input type="password" name="old" inputmode="numeric" maxlength="8"></label><label><span></span><input name="pin" type="password" autocomplete="off" inputmode="numeric" maxlength="8" pattern="[0-9]{4,8}"></label><p role="status"></p><div class="actions"><button class="btn primary">Save</button><button class="btn" type="button">Cancel</button></div></form>';
  const form=box.querySelector('form');
  form.querySelector('h2').textContent=name;
  form.querySelector('span').textContent=manage?(locked?'New PIN (leave blank to remove)':'Choose a 4–8 digit PIN'):'Enter your profile PIN';
  form.querySelector('[data-old]').hidden=!(manage&&locked);
  form.elements.old.disabled=!(manage&&locked);
  form.elements.old.required=manage&&locked;
  form.elements.pin.required=!(manage&&locked);
  if(!manage)form.querySelector('button').textContent='Unlock';
  box.classList.add('pin-box');
  const dots=document.createElement('div'),pad=document.createElement('div');
  dots.className='pin-dots';pad.className='pin-pad';
  pad.innerHTML=[1,2,3,4,5,6,7,8,9,'Clear',0,'⌫'].map(k=>'<button type="button" data-key="'+k+'">'+k+'</button>').join('');
  let field=form.elements.pin;
  const fill=()=>{dots.innerHTML=Array.from({length:Math.max(4,field.value.length)},(_,i)=>'<i'+(i<field.value.length?' class="on"':'')+'></i>').join('')};
  form.addEventListener('focusin',e=>{if(e.target.type==='password'){field=e.target;fill()}});
  form.addEventListener('input',fill);
  pad.onclick=e=>{const k=e.target.dataset.key;if(!k)return;field.value=k==='Clear'?'':k==='⌫'?field.value.slice(0,-1):(field.value+k).slice(0,8);fill()};
  form.querySelector('[role=status]').before(dots,pad);fill();
  document.body.append(box);box.showModal();pad.querySelector('button').focus();
  return new Promise(resolve=>{
    let result=false;
    if(alternatives.length){
      const field=document.createElement('label'),select=document.createElement('select');
      field.append('Switch profile ',select);select.add(new Option('Choose a profile',''));
      for(const p of alternatives)select.add(new Option(p.name,p.id));
      select.onchange=()=>{if(select.value){result={profile:select.value};box.close()}};
      form.append(field);
    }
    box.onclose=()=>{box.remove();resolve(result)};
    form.querySelector('[type=button]').onclick=()=>box.close();
    form.onsubmit=async e=>{
      e.preventDefault();if(form.inert)return;
      form.inert=true;
      try{await submit(form.elements.pin.value,form.elements.old.value);result=true;box.close()}
      catch(err){form.querySelector('[role=status]').textContent=err.message}
      finally{form.inert=false}
    };
  });
}
let checkingEpisodes=false;
async function checkEpisodes(){
  const current=viewer;
  if(!current?.follows?.length||document.hidden||checkingEpisodes)return;
  if(dataSaver()&&Date.now()-(current.lastEpisodeCheck||0)<600000)return;
  current.lastEpisodeCheck=Date.now();
  checkingEpisodes=true;
  try{
    const data=await featureRequest('episodes');
    if(viewer!==current)return;
    current.follows=data.follows;paintAccount();
    if(location.hash==='#notifications')accountPage('notifications');
  }catch{}finally{checkingEpisodes=false}
}
function followButtons(){
  return library.filter(x=>Number(x.subjectType)===2).map(x=>{
    const on=viewer.follows?.some(row=>row.slug===x.detailPath);
    return '<p>'+esc(x.title)+' <button class="chip" data-follow="'+esc(id(x))+'" aria-pressed="'+Boolean(on)+'">'+(on?'Following episodes':'Follow episodes')+'</button></p>';
  }).join('');
}

function libraryUrl(profile=viewer?.active?.id||'main'){return '/api/library?profile='+encodeURIComponent(profile)}
function profileManager(){
  return '<div class="panel profile-manager"><h2>Who’s watching?</h2><div class="profile-choices">'+viewer.profiles.map(p=>'<button type="button" class="profile-choice" data-switch="'+esc(p.id)+'" aria-pressed="'+(viewer.active.id===p.id)+'"><span>'+avatarFace(p.avatar)+'</span>'+esc(p.name)+'</button>').join('')+(viewer.profiles.length<MAX_PROFILES?'<button class="profile-choice add-profile" data-profile-form="createProfile"><span aria-hidden="true">+</span>Add profile</button>':'')+'</div><div class="actions"><button class="btn" data-profile-form="editProfile">Manage profiles</button><button type="button" class="btn" data-pin>Profile PIN</button></div><div data-profile-editor></div><p role="status" data-profile-status></p></div>';
}
function bindProfiles(){
  const panel=app.querySelector('.profile-manager');
  if(!panel)return;
  const editor=panel.querySelector('[data-profile-editor]'),status=panel.querySelector('[data-profile-status]');
  async function change(action){
    panel.inert=true;
    try{
      const profile=await action();
      if(!await loadViewer(profile))throw Error('Could not open this profile.');
      paintAccount();accountPage('profile');
    }catch(error){status.textContent=error.message}
    finally{panel.inert=false}
  }
  async function post(data){
    const res=await accountFetch(libraryUrl(),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    if(!res.ok)throw Error((await res.json().catch(()=>({}))).error||'Could not save this change. Try again.');
    return (await res.json()).id;
  }
  panel.onclick=e=>{
    const button=e.target.closest('button');if(!button)return;
    if(button.hasAttribute('data-pin')){
      const active=viewer.active;
      pinForm(active.name,'manage',active.locked,async(pin,old)=>{
        await featureRequest('pin',{pin,old},active.id);
        if(pin){const data=await featureRequest('unlock',{pin},active.id);profileGrant={id:active.id,key:data.token}}
        else profileGrant=null;
        active.locked=Boolean(pin);status.textContent=pin?'Profile PIN saved.':'Profile PIN removed.';
      });return;
    }
    if(button.dataset.switch){change(()=>button.dataset.switch);return}
    if(!button.dataset.profileForm)return;
    const kind=button.dataset.profileForm,editing=kind==='editProfile',active=viewer.active;
    editor.innerHTML='<form class="profile-editor"><label>Profile name <input name="name" required maxlength="40" value="'+esc(editing?active.name:'')+'"></label><fieldset><legend>Choose an avatar</legend>'+(editing&&active.isKids?['kids']:Object.keys(regularMasks)).map(key=>'<label class="avatar-choice"><input type="radio" name="avatar" value="'+key+'" '+(key===(editing?active.avatar:'crimson')?'checked':'')+'><span aria-hidden="true">'+avatarFace(key)+'</span><small>'+(maskNames[key]||key)+'</small></label>').join('')+'</fieldset><div class="actions"><button class="btn primary">Save profile</button><button type="button" class="btn" data-cancel>Cancel</button>'+(editing&&!active.isKids&&active.id!=='main'?'<button type="button" class="btn" data-delete>Delete profile</button>':'')+'</div></form>';
    const form=editor.querySelector('form');form.elements.name.focus();
    form.onsubmit=event=>{event.preventDefault();change(()=>post({kind,name:form.elements.name.value,avatar:form.elements.avatar.value,useAvatar:true}))};
    editor.querySelector('[data-cancel]').onclick=()=>{editor.replaceChildren();button.focus()};
    const del=editor.querySelector('[data-delete]');
    if(del)del.onclick=()=>{if(confirm('Delete '+active.name+' and its watch history, downloads, and saved titles?'))change(()=>post({kind:'deleteProfile'}))};
  };
}
function tabRead(key){try{return sessionStorage.getItem(key)}catch{return null}}
function tabWrite(key,value){try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key)}catch{}}
let tabSession=tabRead('sc-auth-session')||'';
function accountFetch(path,options={}){
  const headers=new Headers(options.headers);
  if(profileGrant && new URL(path,location.origin).searchParams.get('profile')===profileGrant.id)headers.set('X-Profile-Key',profileGrant.key);
  if(tabSession)headers.set('X-SCinema-Session',tabSession);
  return fetch(path,{...options,headers,credentials:'same-origin',cache:'no-store'});
}
let lockedProfiles=null;
async function loadViewer(profile=tabRead('sc-active-profile')||'main',chosen=false){
  try{
    let r=await accountFetch(libraryUrl(profile),{cache:'no-store'});
    if(r.status===423){
      const info=await r.json();
      if(!chosen&&!tabRead('sc-picked')&&info.profiles?.length){lockedProfiles=info.profiles;return false}
      const unlock=await pinForm(info.name,'unlock',true,async pin=>{
        const data=await featureRequest('unlock',{pin},profile);
        profileGrant={id:profile,key:data.token};
      },chosen?[]:(info.profiles||[]).filter(p=>p.id!==profile));
      if(!unlock)return false;
      if(unlock.profile)return loadViewer(unlock.profile,chosen);
      r=await accountFetch(libraryUrl(profile));
    }
    if(r.status===404&&profile!=='main')return loadViewer('main');
    if(r.status===401){
      if(tabSession){tabSession='';tabWrite('sc-auth-session','');return loadViewer(profile)}
      try{localStorage.removeItem('sc-offline')}catch{}viewer=null;library.length=0;watched.length=0;history.length=0;accountError=false;return false
    }
    if(!r.ok)throw Error();
    const data=await r.json();
    if(profileGrant?.id!==data.active.id)profileGrant=null;
    lockedProfiles=null;
    // Load this profile's own genre choices before anything shows them.
    const taste=await featureRequest('picks',{},data.active.id).catch(()=>null);
    if(taste){data.preferred=taste.preferred;data.picks=taste.picks}
    tabWrite('sc-kids-mode',data.active.isKids?'yes':'');tabWrite('sc-active-profile',data.active.id);viewer=data;accountError=false;try{localStorage.setItem('sc-offline',JSON.stringify({...data,entries:[]}))}catch{}library.length=0;watched.length=0;history.length=0;
    for(const row of data.entries){
      if(data.active.isKids){const allowed=kidsCatalog().find(x=>id(x)===id(row.item));if(!allowed)continue;remember(allowed);row.item={...row.item,...allowed}}else if(!records.has(id(row.item)))remember(row.item);
      if(row.kind==='saved')library.push(records.get(id(row.item)));else if(row.kind==='watched')watched.push(row);else if(row.kind==='downloaded')history.push({...row.item,season:row.season,episode:row.episode,label:row.item.quality});
    }
    return true;
  }catch{
    // No connection: reopen the last profile used on this device so its downloads can play.
    let saved;try{saved=JSON.parse(localStorage.getItem('sc-offline'))}catch{}
    if(saved&&!viewer&&!navigator.onLine){viewer=saved;accountError=false;return true}
    accountError=true;return false}
}
function trackProgress(video,x,season,episode){
  const matches=row=>id(row.item)===id(x)&&row.season===season&&row.episode===episode;
  const profile=viewer.active.id;
  const prior=watched.find(matches)?.item;
  const restore=()=>{if(!prior?.finished&&prior?.progress?.time>0&&prior.progress.time<video.duration)video.currentTime=prior.progress.time};
  if(video.readyState>=1)restore();else video.addEventListener('loadedmetadata',restore,{once:true});
  let last=-1,chain=Promise.resolve();
  function save(){
    if(viewer?.active.id!==profile||!Number.isFinite(video.duration)||!video.currentTime)return;
    const time=Math.floor(video.currentTime);
    if(time===last&&!video.ended)return;
    last=time;
    const extra={progress:{time,duration:Math.round(video.duration)},finished:video.ended};
    const index=watched.findIndex(matches);if(index>=0)watched.splice(index,1);
    watched.unshift({item:{...x,...extra},season,episode});
    chain=chain.then(()=>writeEntry('watched',x,false,season,episode,'',extra,profile)).catch(()=>{});
  }
  video.addEventListener('timeupdate',()=>{if(last<0||Math.abs(video.currentTime-last)>=10)save()});
  for(const event of ['pause','ended','seeked'])video.addEventListener(event,save);
}
async function writeEntry(kind,x,remove=false,season=0,episode=0,quality='',extra={},profile=viewer?.active.id){
  const r=await accountFetch(libraryUrl(profile),{method:'POST',headers:{'Content-Type':'application/json'},keepalive:kind!=='saved',body:JSON.stringify({kind,item:{...titleSnapshot(x),quality,...extra},remove,season:Number(season),episode:Number(episode)})});
  if(!r.ok)throw Error('Your library could not be updated. Please try again.');
}
const profileMenu=document.createElement('div');
profileMenu.className='desktop-profile-menu';profileMenu.hidden=true;
accountButton.parentElement.append(profileMenu);
function closeProfileMenu(){profileMenu.hidden=true;accountButton.setAttribute('aria-expanded','false')}
accountButton.addEventListener('click',e=>{
  if(!viewer||!matchMedia('(min-width:900px)').matches)return;
  e.preventDefault();
  if(!profileMenu.hidden){closeProfileMenu();return}
  profileMenu.innerHTML=viewer.profiles.map(p=>'<button type="button" data-pick="'+esc(p.id)+'">'+avatarFace(p.avatar)+' '+esc(p.name)+'</button>').join('')+'<a href="#profile">Manage profiles</a><a href="#settings">App settings</a>';
  profileMenu.hidden=false;accountButton.setAttribute('aria-expanded','true');
});
profileMenu.onclick=async e=>{
  const choice=e.target.closest('[data-pick]');closeProfileMenu();
  if(choice){if(await loadViewer(choice.dataset.pick)){paintAccount();route()}else location.hash='#profile'}
};
document.addEventListener('click',e=>{if(!profileMenu.hidden&&!accountButton.contains(e.target)&&!profileMenu.contains(e.target))closeProfileMenu()});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!profileMenu.hidden){closeProfileMenu();accountButton.focus()}});
function syncDevicePrivacy(){
  if(!('caches' in window)||window.Notification?.permission!=='granted')return;

  caches.open('sc-alert-settings').then(cache=>cache.put('/alert-genres',Response.json({private:!viewer||kidsMode()}))).catch(()=>{});
}
function paintAccount(){
  setTeamScope(viewer?.accountId,viewer?.active?.id);
  syncDevicePrivacy();
  document.body.classList.toggle('kids-mode',kidsMode());
  reportPresence();
  closeProfileMenu();
  let bell=document.querySelector('[data-inbox]');
  if(!bell){
    bell=document.createElement('a');bell.className='user sc-bell';bell.dataset.inbox='';bell.href='#notifications';
    bell.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 17h16l-2-3v-4a6 6 0 0 0-12 0v4zM10 20a2 2 0 0 0 4 0"/></svg>';
    accountButton.after(bell);
  }
  const unread=dueDates().some(x=>x.date>read(calendarKey()+'-seen',''))||releases().some(x=>(x.scBatch||1)>lastRead())||viewer?.notices?.some(n=>!n.seen)||viewer?.follows?.some(n=>n.unread);
  bell.hidden=!viewer&&kidsMode();bell.classList.toggle('unread',!!unread);bell.setAttribute('aria-label',unread?'Notifications, unread message':'Notifications');
  accountButton.title=viewer?'Manage profiles · '+viewer.active.name:'Sign up or log in';
  accountButton.setAttribute('aria-label',accountButton.title);
  accountButton.replaceChildren();
  if(viewer?.photo&&!viewer.active.isKids){
    const img=new Image();img.alt='';img.src=viewer.photo;accountButton.append(img);
  }else if(viewer)accountButton.innerHTML=avatarFace(viewer.active.avatar);
  else accountButton.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
}
async function uploadPhoto(input){
  const status=app.querySelector('[data-photo-status]'),file=input.files[0];
  if(!file)return;
  input.disabled=true;status.textContent='Saving photo…';
  const url=URL.createObjectURL(file);
  try{
    const img=new Image();img.src=url;await img.decode();
    const canvas=document.createElement('canvas');canvas.width=canvas.height=160;
    const side=Math.min(img.naturalWidth,img.naturalHeight);
    canvas.getContext('2d').drawImage(img,(img.naturalWidth-side)/2,(img.naturalHeight-side)/2,side,side,0,0,160,160);
    const photo=canvas.toDataURL('image/jpeg',0.82);
    const r=await accountFetch(libraryUrl(),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'photo',photo})});
    if(!r.ok)throw Error();
    viewer.photo=photo;paintAccount();status.textContent='Photo saved.';
  }catch{status.textContent='Could not save this photo. Try a JPG, PNG or WebP image.'}
  finally{URL.revokeObjectURL(url);input.disabled=false;input.value=''}
}

function sortedWatchlist(){
  const order=read('sc-list-order','saved');
  const titles=[...library];
  if(order==='name')titles.sort((a,b)=>a.title.localeCompare(b.title));
  if(order==='rating')titles.sort((a,b)=>Number(b.imdbRatingValue||0)-Number(a.imdbRatingValue||0));
  return '<label class="watch-order">Sort by <select id="watch-order">'+[['saved','Recently saved'],['name','Title A–Z'],['rating','Highest rated']].map(([k,label])=>'<option value="'+k+'" '+(k===order?'selected':'')+'>'+label+'</option>').join('')+'</select></label>'+grid(titles,'Select a bookmark to save a title here.')+followButtons();
}
document.addEventListener('change',event=>{
  if(event.target.id==='watch-order'){localStorage.setItem('sc-list-order',JSON.stringify(event.target.value));accountPage('watchlist');document.querySelector('#watch-order')?.focus()}
});
async function signupProof(email,website){
  const r=await accountFetch('/api/auth/signup-check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,website})});
  const {challenge,error}=await r.json();
  if(!r.ok||!challenge)throw Error(error||'Could not check signup. Try again.');
  const encoder=new TextEncoder();
  for(let base=0;base<131072;base+=32){
    const hashes=await Promise.all(Array.from({length:32},(_,i)=>crypto.subtle.digest('SHA-256',encoder.encode(challenge+':'+(base+i)))));
    const offset=hashes.findIndex(hash=>new DataView(hash).getUint16(0)<16);
    if(offset>=0)return {challenge,nonce:base+offset};
  }
  throw Error('Signup check timed out. Please try again.');
}
function signInPanel(page){
  app.innerHTML='<section class="account-page auth-screen"><div class="auth-box"><div class="account-heading"><h1>Sign in</h1></div><div class="access-panel"><details class="legal"><summary>Read the Terms and Privacy Policy</summary><h3>Terms of use</h3><p>You must be at least 13, and under 18s need a parent or guardian’s permission. Keep your password and PINs private. Use SCinema for personal viewing only; do not copy, resell or redistribute content, or try to break or overload the service. We may suspend accounts that break these rules. The service is provided as is, and titles or features may change or be unavailable.</p><h3>Privacy policy</h3><p>We store your name, email, a protected form of your password (or your Google account identifier), profiles, preferences, My List, watch history and alert settings, to run your account and recommend titles. Downloads and some settings are stored on your device. Outside services help run SCinema, including Cloudflare (hosting), Google (sign-in), an email provider and media providers. We do not sell your information. To see, correct or delete your data, contact divineagbonkhina@gmail.com.</p></details><label class="agree"><input type="checkbox" data-agree> I have read and agree to the Terms and Privacy Policy</label><a class="btn google-auth" data-google hidden target="_top" href="/api/auth/google">Continue with Google</a><form data-auth><input type="text" name="website" tabindex="-1" aria-hidden="true" autocomplete="off" disabled style="position:absolute;clip-path:inset(100%);width:1px;height:1px;pointer-events:none"><label data-name>Your name<input name="name" autocomplete="name" maxlength="80"></label><label>Email<input type="email" name="email" autocomplete="username" required maxlength="254"></label><label>Password<input name="password" type="password" required maxlength="256"></label><button class="btn primary" type="submit"></button><p role="status"></p></form><div class="account-tabs"><button type="button" data-mode="login">Sign in</button><button type="button" data-mode="find">Find your account</button><button type="button" data-mode="register">Create account</button></div></div></div></section>';
  const form=app.querySelector('[data-auth]'),notice=form.querySelector('[role=status]'),google=app.querySelector('[data-google]');
  const agree=app.querySelector('[data-agree]');
  // Nothing signs in until the box is ticked.
  const needAgreement=e=>{if(agree.checked)return;e.preventDefault();e.stopImmediatePropagation();notice.textContent='Please agree to the Terms and Privacy Policy first.';agree.focus()};
  google.addEventListener('click',needAgreement,true);
  app.querySelector('.access-panel').addEventListener('submit',needAgreement,true);
  fetch('/api/auth/options').then(r=>r.json()).then(data=>{google.hidden=!data.google}).catch(()=>{});
  let mode;
  function choose(next){
    app.querySelector('.account-heading h1').textContent=next==='register'?'Create an account':next==='find'?'Find your account':'Sign in';
    mode=next;const create=mode==='register',find=mode==='find';
    app.querySelector('[data-google]').textContent=create?'Sign up with Google':'Continue with Google';
    form.elements.website.disabled=!create;
    form.elements.password.closest('label').hidden=find;form.elements.password.disabled=find;
    form.querySelector('[data-name] input').disabled=!create;
    form.querySelector('[data-name]').hidden=!create;form.elements.name.required=create;
    form.elements.password.autocomplete=create?'new-password':'current-password';form.elements.password.minLength=create?12:1;
    form.elements.email.placeholder='you@example.com';
    form.elements.password.placeholder=create?'At least 12 characters':'';
    form.querySelector('button').textContent=create?'Create account':find?'Find your account':'Sign in';
    for(const b of app.querySelectorAll('[data-mode]'))b.hidden=mode===b.dataset.mode;
    notice.textContent='';
  }
  for(const b of app.querySelectorAll('[data-mode]'))b.onclick=()=>choose(b.dataset.mode);
  choose('login');
  if(new URLSearchParams(location.search).has('signedout')){notice.textContent='You’re signed out.';window.history.replaceState(null,'',location.pathname+location.hash)}
  if(new URLSearchParams(location.search).has('signin')){notice.textContent='Google sign-in did not finish. Try again or use email.';window.history.replaceState(null,'',location.pathname+location.hash)}
  form.onsubmit=async e=>{
    e.preventDefault();const submit=form.querySelector('button');if(submit.disabled)return;
    const tabs=app.querySelectorAll('[data-mode]');
    for(const tab of tabs)tab.disabled=true;
    submit.disabled=true;notice.textContent=mode==='register'?'Checking signup…':'Signing in…';
    try{
      const headers={'Content-Type':'application/json'};
      if(mode!=='find')headers['X-SCinema-Client']='tab';
      const body=Object.fromEntries(new FormData(form));
      if(mode==='register'){
        Object.assign(body,await signupProof(body.email,body.website));
        if(!form.isConnected)return;
        notice.textContent='Creating account…';
      }
      const r=await accountFetch('/api/auth/'+mode,{method:'POST',headers,body:JSON.stringify(body)});
      const result=await r.json();if(!r.ok)throw Error(result.error||'Sign-in failed.');
      if(mode==='find'&&result.emailLink){notice.textContent='If this email belongs to an account, look for a sign-in link in your inbox.';return}
      if(mode==='find'&&!result.canContinue){
        choose('login');notice.textContent='Enter your password to continue with this email.';form.elements.password.focus();return;
      }
      if(result.tabSession){tabSession=result.tabSession;tabWrite('sc-auth-session',tabSession)}
      if(!await withSkeleton(()=>loadViewer('main'))){
        if(lockedProfiles){profileGate();return}
        if(accountError){accountPage(page);return}
        throw Error('Your browser could not keep this session. Open SCinema in its own tab and sign in.');
      }
      paintAccount();accountPage(page);
      tabWrite('sc-picked','');
      if(mode!=='register'&&page!=='notifications')profileGate();
      if(mode==='register'&&page!=='notifications'){
        const heading=app.querySelector('h1');
        if(heading)heading.insertAdjacentHTML('afterend',saverWelcome());
        else app.insertAdjacentHTML('afterbegin',saverWelcome());
      }
    }catch(error){notice.textContent=error.message}finally{submit.disabled=false;for(const tab of tabs)tab.disabled=false}
  };
}

function openEmailSignIn(token){
  app.innerHTML='<section class="account-page"><h1>Sign in to SCinema</h1><div class="access-panel"><button type="button" class="btn primary">Continue to my profile</button><p role="status"></p><a href="#profile">Back to sign in</a></div></section>';
  const button=app.querySelector('button'),status=app.querySelector('[role=status]');
  button.onclick=async()=>{
    button.disabled=true;
    try{
      const r=await accountFetch('/api/auth/redeem',{method:'POST',headers:{'Content-Type':'application/json','X-SCinema-Client':'tab'},body:JSON.stringify({token})});
      const result=await r.json();if(!r.ok)throw Error(result.error||'Could not open this link.');
      tabSession=result.tabSession||'';tabWrite('sc-auth-session',tabSession);
      if(!await withSkeleton(()=>loadViewer('main')))throw Error('Your profile could not be loaded.');
      paintAccount();location.replace(location.pathname+'#profile');tabWrite('sc-picked','');profileGate();
    }catch(error){status.textContent=error.message;button.disabled=false}
  };
}
const calendarKey=()=>releaseKey()+'-calendar';
const localDay=()=>new Date(Date.now()+3600000).toISOString().slice(0,10);
function savedDates(){
  const items=read(calendarKey(),[]);
  return Array.isArray(items)?items.filter(x=>x?.title&&/^\d{4}-\d\d-\d\d$/.test(x.date)):[];
}
const dueDates=()=>kidsMode()?[]:savedDates().filter(x=>x.date<=localDay());
function dateNotices(){
  return dueDates().map(x=>'<article class="panel"><small>Release reminder · '+esc(x.date)+'</small><h2>'+esc(x.title)+'</h2><p>The scheduled release date has arrived. Streaming availability may vary.</p><a class="chip" href="#upcoming">Manage reminders</a></article>').join('');
}
async function upcomingPage(){
  app.innerHTML='<section class="page"><h1>Coming soon</h1><p>Get a reminder in your inbox on this device when the release date arrives. Streaming dates may differ.</p><div class="coming-list"></div><p class="hint" role="status">Checking upcoming releases…</p><small>Dates from the catalog, TMDB or <a href="https://en.wikipedia.org/wiki/Lists_of_American_films" target="_blank" rel="noopener">Wikipedia’s US film calendar</a>. Dates may change.</small></section>';
  const box=app.querySelector('.coming-list'),note=box.nextElementSibling;
  let items=[];
  const key=x=>x.title+'|'+x.date;
  function paint(){
    const saved=savedDates(),keys=new Set(saved.map(key));
    const all=[...new Map([...saved,...items].map(x=>[key(x),x])).values()];
    box.innerHTML=all.map((x,i)=>'<article class="panel">'+(safe(x.image)?'<img loading="lazy" data-poster-src="'+esc(safe(x.image))+'" alt="">':'')+'<div><small>'+esc(x.date)+'</small><h2>'+esc(x.title)+'</h2><button class="chip" aria-pressed="'+keys.has(key(x))+'">'+(keys.has(key(x))?'Remove reminder':'Remind me')+'</button></div></article>').join('');
    box.querySelectorAll('button').forEach((b,i)=>b.onclick=()=>{
      const x=all[i],remove=keys.has(key(x));
      try{
        localStorage.setItem(calendarKey(),JSON.stringify(remove?saved.filter(s=>key(s)!==key(x)):[...saved,x]));
        paint();paintAccount();note.textContent=remove?'Reminder removed.':'Reminder saved for '+x.date+'.';
      }catch{note.textContent='This browser could not save the reminder.'}
    });
  }
  paint();
  try{
    const r=await fetch('/api/upcoming');
    if(!r.ok)throw Error();
    const data=await r.json();if(!box.isConnected)return;
    items=data.items;paint();
    note.textContent=data.unavailable?'Some release dates are temporarily unavailable.':items.length?'':'No upcoming dates have been announced in the catalog.';
  }catch{note.textContent='Could not load release dates. Your saved reminders are still here.'}
}
function providerPanel(){
  const panel=document.createElement('details');panel.className='panel';
  panel.innerHTML='<summary>Streaming API health</summary><p>Last sampled response per key. No test streams are used.</p><div></div><button class="chip">Refresh</button>';
  const list=panel.querySelector('div'),button=panel.querySelector('button');
  async function load(){
    button.disabled=true;
    try{
      const r=await accountFetch('/api/manage?health=1');
      if(!r.ok)throw Error();
      const {keys}=await r.json();
      list.innerHTML=keys.map(({name,status,checked})=>{
        const label=!status?'No activity yet':status>=200&&status<300?'Working':({401:'Invalid credentials',402:'Credit exhausted',403:'Access denied',429:'Rate limited'})[status]||'Request failed';
        return '<p><strong>'+esc(name)+'</strong><br>'+label+(checked?' · HTTP '+Number(status)+' · '+esc(new Date(checked).toLocaleString()):'')+'</p>';
      }).join('')||'No keys configured.';
    }catch{list.textContent='Health information is unavailable.'}finally{button.disabled=false}
  }
  button.onclick=load;panel.ontoggle=()=>{if(panel.open)load()};
  return panel;
}
function manageAccounts(){
  app.innerHTML='<section class="page account-page"><a href="#settings">App settings</a><h1>Manage accounts</h1><div class="member-totals" aria-live="polite"></div><form class="panel"><label>Account ID or email <input name="query" type="search" autocapitalize="none" spellcheck="false" placeholder="Paste account ID or email"></label> <button class="btn">Search / refresh</button></form><div data-members aria-live="polite"></div><button class="btn" data-next hidden>Next 25 accounts</button></section>';
  const form=app.querySelector('form'),out=app.querySelector('[data-members]'),next=app.querySelector('[data-next]'),totals=app.querySelector('.member-totals');
  totals.after(providerPanel());
  let cursor='',q='';
  async function list(after){
    form.querySelector('button').disabled=true;next.hidden=true;out.textContent='Loading accounts…';
    try{
      const res=await accountFetch('/api/manage?'+new URLSearchParams({q,after}));
      if(!res.ok)throw Error();
      const {accounts,totals:stats,next:more}=await res.json();
      totals.innerHTML=[[stats.registered,'Registered accounts'],[stats.active,'Active accounts · last 5 min'],[stats.guests,'Guest tabs · last 5 min']].map(([count,label])=>'<div><strong>'+Number(count)+'</strong><span>'+label+'</span></div>').join('');
      cursor=more||'';next.hidden=!cursor;
      out.innerHTML=accounts.length?accounts.map(a=>'<article class="panel"><h2>'+esc(a.name)+'</h2>'+accountIdButton(a.id)+'<p>'+esc(a.email)+' · '+esc(a.method)+' sign-in</p><label>Plan <select><option'+(a.plan==='Free'?' selected':'')+'>Free</option><option'+(a.plan==='Pro'?' selected':'')+'>Pro</option></select></label> <button class="btn" data-member="'+esc(a.id)+'">Save plan</button><div class="access-action"><strong>'+(a.disabled?'Disabled':'Active')+'</strong>'+(a.id===viewer.accountId?' · Your account':'<button class="btn" data-access="'+esc(a.id)+'" data-disabled="'+Number(a.disabled)+'">'+(a.disabled?'Enable account':'Disable account')+'</button>')+'</div><p role="status"></p></article>').join(''):'No matching accounts.';
      for(const b of out.querySelectorAll('[data-member]'))b.onclick=async()=>{
        const box=b.closest('article'),plan=box.querySelector('select').value;b.disabled=true;
        try{const r=await accountFetch('/api/manage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account:b.dataset.member,plan})});if(!r.ok)throw Error();box.querySelector('[role=status]').textContent=plan+' plan saved.'}
        catch{box.querySelector('[role=status]').textContent='Could not save the plan. Try again.'}finally{b.disabled=false}
      };
      for(const button of out.querySelectorAll('[data-access]'))button.onclick=async()=>{
        const box=button.closest('article'),disabled=button.dataset.disabled==='0';
        const message=box.querySelector('[role=status]');
        if(disabled&&!confirm('Disable '+box.querySelector('h2').textContent+' ('+button.dataset.access+')? They will be signed out. Their plan and history will be kept.'))return;
        button.disabled=true;
        try{
          const response=await accountFetch('/api/manage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({account:button.dataset.access,disabled})});
          if(!response.ok)throw Error();
          button.dataset.disabled=String(Number(disabled));
          button.textContent=disabled?'Enable account':'Disable account';
          box.querySelector('.access-action strong').textContent=disabled?'Disabled':'Active';
          message.textContent=disabled?'Account disabled and signed out.':'Account enabled.';
        }catch{message.textContent='Could not update account access. Try again.'}
        finally{button.disabled=false}
      };
    }catch{out.textContent='Account lookup failed. Try again.'}finally{form.querySelector('button').disabled=false}
  }
  form.onsubmit=e=>{e.preventDefault();q=form.elements.query.value.trim();list('')};
  next.onclick=()=>list(cursor);
  list('');
}
function accountPage(page){
  if(page==='downloads')return downloadsPage();
  if(page==='settings'&&!viewer){app.innerHTML='<section class="page"><h1>App settings</h1>'+saverSetting()+'</section>';return}
  const shell='<section class="page account-page"><h1>'+(({profile:'Profiles',settings:'App settings',watchlist:'My List',watched:'Watch history',downloads:'Download history'}[page]||'My library'))+'</h1>';
  if(accountError&&page!=='notifications'){app.innerHTML=shell+'<p>Could not load your account.</p><button class="btn" data-library-retry>Try again</button></section>';return}
  if(!viewer&&page!=='notifications'){signInPanel(page);return}
  if(page==='notifications'){
    try{localStorage.setItem(calendarKey()+'-seen',localDay())}catch{}
    app.innerHTML='<section class="page"><h1>Notifications</h1>'+pushControl()+'<a class="chip" href="#upcoming">Coming soon</a>'+dateNotices()+'<div data-releases></div>'+(viewer?.follows||[]).filter(n=>n.latest&&(n.unread||n.announced)).map(n=>'<article class="panel"><h2>'+esc(n.title)+'</h2><p>Season '+Math.floor(n.latest/100000)+' · Episode '+(n.latest%100000)+' is available.</p></article>').join('')+(viewer?.notices?.length?saverWelcome() :'')+'</section>';
    releaseInbox();updatePushButton();paintAccount();
    if(!viewer)return;
    for(const notice of viewer.follows||[])if(notice.unread)featureRequest('seen',{slug:notice.slug,latest:notice.latest}).then(()=>{notice.unread=0;notice.announced=true;paintAccount()}).catch(()=>{});
    const owner=viewer.accountId;
    if(viewer.notices?.some(n=>!n.seen))accountFetch('/api/notifications',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>{if(r.ok&&viewer?.accountId===owner){viewer.notices.forEach(n=>n.seen=1);paintAccount()}}).catch(()=>{});
    return;
  }
  if(page==='manage'){if(viewer.canManage)manageAccounts();else location.replace('#profile');return}
  const tabs=[['watchlist','My List'],['watched','Watch history'],['downloads','Download history'],['settings','App settings']];

  const legacy=read('setal-list',[]);
  const content=page==='profile'?profileManager():page==='settings'?(viewer.canManage?'<a class="panel settings-manager" href="#manage">Manage accounts <span aria-hidden="true">›</span></a>':'')+accountIdButton(viewer.accountId)+(viewer.active.isKids?'':'<div class="panel"><label>Upload a personal picture <input data-photo type="file" accept="image/jpeg,image/png,image/webp"></label><p data-photo-status role="status"></p></div>'):page==='watchlist'?sortedWatchlist():page==='watched'?(watched.length?'<div class="grid">'+watched.map(row=>'<div>'+card(records.get(id(row.item))||row.item)+(row.season?'<small>Season '+esc(row.season)+' · Episode '+esc(row.episode)+'</small>':'')+'</div>').join('')+'</div>':'<p class="empty">Movies and episodes appear here when playback starts.</p>'):(history.length?history.map(y=>'<p class="panel"><a href="'+detailLink(y,'downloads')+(y.season?'/'+Number(y.season)+'/'+Number(y.episode):'')+'">'+esc(y.title)+'</a>'+(y.episode?' · S'+esc(y.season)+' E'+esc(y.episode):'')+' · '+esc(y.label)+'</p>').join(''):'<p class="empty">Your download requests appear here.</p>');
  const identity='<div class="account-identity"><div><strong>'+esc(viewer.name||viewer.active.name)+'</strong><small>'+esc(viewer.email)+'</small><small>'+esc(viewer.plan||'Free')+' plan</small></div></div>';
  const importButton=!kidsMode()&&page==='watchlist'&&legacy.length?'<button class="btn" data-import-saved>Import bookmarks from this browser</button>':'';
  app.innerHTML=shell+(page==='profile'?content+'<nav class="account-links" aria-label="Account"><a href="#downloads">Downloads</a><a href="#watchlist">My List</a><a href="#settings">App settings</a><details class="account-help"><summary>Help</summary><p>Open My List to view saved titles, watch history and download history for the selected profile.</p></details></nav>':'<a class="account-back" href="#profile">‹ Profiles</a>'+ (page==='settings'?identity+saverSetting()+moviePreferences()+pushControl():'')+(['watchlist','watched','downloads'].includes(page)?'<nav class="history-tabs" aria-label="My List sections">'+tabs.slice(0,3).map(([key,label])=>'<a href="#'+key+'" '+(page===key?'aria-current="page"':'')+'>'+label+'</a>').join('')+'</nav>':'')+importButton+content)+'<button type="button" class="btn account-logout">Sign out</button></section>';
  updatePushButton();
  app.querySelector('.account-logout').onclick=async e=>{
    const button=e.currentTarget;button.disabled=true;
    try{
      const result=await accountFetch('/api/auth/logout',{method:'POST'});if(!result.ok)throw Error();
      profileGrant=null;tabWrite('sc-kids-mode','');tabWrite('sc-active-profile','');tabSession='';tabWrite('sc-auth-session','');tabWrite('sc-picked','');localStorage.removeItem('sc-offline');location.replace(location.pathname+'?signedout=1#profile');
    }catch{button.disabled=false;button.textContent='Retry logout'}
  };
  bindProfiles();
  const photo=app.querySelector('[data-photo]');if(photo)photo.onchange=()=>uploadPhoto(photo);
}

function syncMainNav(page,kids){
  const items=kids?[['home','Kids'],['search','Search'],['watchlist','My List'],['downloads','Downloads']]:
    [['home','Discover'],['search','Search'],['sports','Sports'],['watchlist','My List'],['downloads','Downloads']];
  if(nav.dataset.mode!==(kids?'kids':'adult')){
    nav.dataset.mode=kids?'kids':'adult';
    nav.innerHTML=items.map(([key,label])=>'<a href="#'+key+'">'+icon(key)+'<span>'+label+'</span></a>').join('');
  }
  const previous=nav.querySelector('[aria-current]')?.hash.slice(1);
  let section=page;
  if(page==='title'){
    const origin=window.history.state?.scSection||previous;
    section=['search','watchlist','downloads'].includes(origin)?origin:'home';
    if(!window.history.state?.scSection)window.history.replaceState({...window.history.state,scSection:section},'');
  }else if(page==='watched')section='watchlist';
  else if(['made-for-you','new-releases','movies','series','trending','anime','cartoons',...Object.keys(collectionNames)].includes(page))section='home';
  else if(kids&&!['search','watchlist','downloads','profile','settings','notifications'].includes(page))section='home';
  for(const item of nav.children){
    const current=item.hash==='#'+section;
    item.classList.toggle('on',current);
    if(current)item.setAttribute('aria-current','page');
    else item.removeAttribute('aria-current');
  }
}
nav.addEventListener('click',event=>{
  const item=event.target.closest('a');
  if(!item||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  if(item.hash===(location.hash||'#home')){
    event.preventDefault();
    window.scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
    if(item.hash==='#search')app.querySelector('input[type=search]')?.focus({preventScroll:true});
  }
});
function route(){
  if(nextPlaybackHash!==location.hash)nextPlaybackHash=null;
  // Unmounting a playing video alone can leave the browser downloading it.
  for(const video of app.querySelectorAll('#sources video,.trailer-player')){
    video.pause();video.removeAttribute('src');video.load();
  }
document.querySelector('.release-toast')?.remove();dismissPreview();leaveFixtures();clearTimeout(spotlightTimer);let [page='home',arg,tab='overview']=location.hash.slice(1).split('/');page=page||'home';if(!['new-releases','movies','series','trending','anime','cartoons',...Object.keys(collectionNames)].includes(page))currentFeatureField='';let rev=++epoch;const kids=kidsMode();syncMainNav(page,kids);if(kids){kidsRoute(page,arg,tab,rev);return}if(page==='email-signin')openEmailSignIn(arg);else if(page==='home')landing();else if(page==='upcoming')upcomingPage();else if(Object.hasOwn(browseNames,page))collectionPage(page,arg);else if(page==='sports')fixturesPage(app,arg);else if(['africa','asia','nollywood','bollywood'].includes(page))location.replace(({africa:'#made-in-africa',asia:'#made-in-asia',nollywood:'#made-in-africa/country=Nigeria',bollywood:'#made-in-asia/country=India&industry=Bollywood+%C2%B7+Hindi+cinema'})[page]);else if(page==='search'){runSearch();searchPage()}else if(page==='title'&&records.has(arg)){let x=records.get(arg);detail(x,tab,rev)}else if(['profile','watchlist','watched','downloads','manage','notifications','settings'].includes(page)){accountPage(page)}else app.innerHTML='<div class="page"><h1>Title unavailable</h1><a href="#search">Search the catalog</a></div>'}
app.onclick=async e=>{let b=e.target.closest('button');if(!b)return;if(b.dataset.follow){
  const x=records.get(b.dataset.follow);if(!x||!viewer)return;
  const current=viewer,enabled=b.getAttribute('aria-pressed')!=='true';b.disabled=true;
  try{
    if(!x.detailPath){
      const response=await request('detail',{subjectId:x.subjectId});
      x.detailPath=nodes(response).flatMap(n=>[n.subject,n.detail,n]).find(r=>r?.detailPath)?.detailPath;
    }
    await featureRequest('follow',{slug:x.detailPath,title:x.title,enabled});
    if(viewer!==current)return;
    viewer.follows=(viewer.follows||[]).filter(f=>f.slug!==x.detailPath);
    if(enabled)viewer.follows.push({slug:x.detailPath,title:x.title});
    accountPage('watchlist');checkEpisodes();
  }catch(e){b.disabled=false;b.title=e.message;b.insertAdjacentText('afterend',' '+e.message)}
  return;
}if(b.dataset.scroll){const rail=b.closest('.shelf').querySelector('.grid');rail?.scrollBy({left:Number(b.dataset.scroll)*rail.clientWidth*.9,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});return}if(b.dataset.feature!==undefined){showFeature(Number(b.dataset.feature))}if(b.hasAttribute('data-rotation')){spotlightPaused=!spotlightPaused;b.setAttribute('aria-label',spotlightPaused?'Resume spotlight':'Pause spotlight');b.innerHTML=rotationIcon();scheduleSpotlight()}if(b.dataset.genre){genre=b.dataset.genre;route()}if(b.hasAttribute('data-library-retry')){await loadViewer();route();return}
if(b.hasAttribute('data-import-saved')){
  b.disabled=true;
  try{for(const x of read('setal-list',[]))await writeEntry('saved',x);localStorage.removeItem('setal-list');await loadViewer();route()}catch(error){b.disabled=false;alert(error.message)}return;
}
if(b.dataset.save){
  if(!viewer){location.hash='profile';return}
  const x=records.get(b.dataset.save),i=library.findIndex(y=>id(y)===id(x));b.disabled=true;
  try{await writeEntry('saved',x,i!==-1)}catch(error){b.disabled=false;alert(error.message);return}
  if(i===-1)library.unshift(x);else {const at=library.findIndex(y=>id(y)===id(x));if(at>=0)library.splice(at,1)}
if(location.hash==='#watchlist'){route();return}for(const button of app.querySelectorAll('[data-save]')){if(button.dataset.save===b.dataset.save)button.outerHTML=button.classList.contains('mobile-list')?mobileListButton(x):watchBtn(x,button.classList.contains('poster-save'))}}};
const visitId=tabRead('sc-presence')||crypto.randomUUID();
tabWrite('sc-presence',visitId);
function reportPresence(){
  if(!document.hidden)accountFetch('/api/presence',{method:'POST',headers:{'X-SCinema-Visit':visitId}}).catch(()=>{});
}
setInterval(reportPresence,120000);
document.addEventListener('visibilitychange',reportPresence);
await loadViewer();
if(!navigator.onLine)window.history.replaceState(null,'','#downloads');
addEventListener('offline',()=>{location.hash='#downloads'});
checkEpisodes();setInterval(checkEpisodes,60000);document.addEventListener("visibilitychange",checkEpisodes);
paintAccount();
if(viewer&&!kidsMode()){
  const local=read('sc-downloads-'+(viewer.email||'guest'),[]);
  for(const entry of local)if(!history.some(h=>h.title===entry.title&&h.label===entry.label))history.push(entry);
}
window.onhashchange=()=>{if(!kidsMode()&&switchMatchTab(location.hash))return;genre='All';window.scrollTo(0,0);route()};route();profileGate();
// Refresh long-running sessions on return without interrupting playback.
let catalogChecked=Date.now();
document.addEventListener('visibilitychange',async()=>{
  if(document.hidden||kidsMode()||dataSaver()||Date.now()-catalogChecked<86400000)return;
  catalogChecked=Date.now();
  try{
    const next=await fetch('/catalog.json',{cache:'no-cache'}).then(r=>r.json());
    if(Array.isArray(next.recent))cached.recent=next.recent;
    for(const x of next.recent||[])if(!adultMovie(x))remember(x);
    paintAccount();
    if(!kidsMode()&&(!location.hash||location.hash==='#home')&&window.scrollY<100)landing();
  }catch{catalogChecked=Date.now()-86400000+600000}
});

if(!kidsMode()&&!dataSaver())fetch('/api/discover?offset='+new Date().getTimezoneOffset()).then(r=>r.json()).then(data=>{
  if(!Array.isArray(data.shows))return;
  discovery=data;data.shows.forEach(remember);(data.historical||[]).forEach(remember);
  if(!location.hash||location.hash==='#home')landing();

}).catch(()=>{});

// The server assigns the same two slots across tabs and devices.
let releaseCheck=0;
async function checkPicks(){
  if(!viewer||kidsMode()||document.hidden||Date.now()-releaseCheck<(dataSaver()?900000:60000))return;
  releaseCheck=Date.now();
  const current=viewer;
  try{
    const {picks,preferred}=await featureRequest('picks');
    if(current!==viewer||!Array.isArray(picks)||JSON.stringify([picks,preferred])===JSON.stringify([viewer.picks,viewer.preferred]))return;
    viewer.picks=picks;viewer.preferred=preferred;
    paintAccount();
    if(location.hash==='#notifications')accountPage('notifications');
    else announceReleases();
  }catch{}
}
setInterval(checkPicks,300000);
document.addEventListener('visibilitychange',checkPicks);

// Remote and keyboard: arrows move to the nearest control in that direction.
addEventListener('keydown',e=>{
  const way={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
  if(!way||e.defaultPrevented||document.fullscreenElement||document.querySelector('dialog.gate[open]'))return;
  const from=document.activeElement,[x,y]=way;
  if(from.matches('video,select,input[type=range]')||(x&&from.matches('textarea,input:not([type=checkbox]):not([type=radio])')))return;
  const scope=[...document.querySelectorAll('dialog[open]')].pop()||document.body;
  const list=[...scope.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]:not([tabindex="-1"])')].filter(n=>!n.disabled&&!n.closest('[inert],[hidden]')&&n.getClientRects().length&&getComputedStyle(n).visibility!=='hidden');
  const a=from.getBoundingClientRect();
  let best,score=Infinity;
  for(const n of list){
    if(n===from)continue;
    const b=n.getBoundingClientRect(),dx=b.x+b.width/2-a.x-a.width/2,dy=b.y+b.height/2-a.y-a.height/2;
    const along=dx*x+dy*y,across=Math.abs(x?dy:dx);
    if(from!==document.body&&along<=4)continue;
    const value=from===document.body?Math.abs(b.y)+b.x:along+across*3;
    if(value<score){score=value;best=n}
  }
  if(best){e.preventDefault();best.focus();best.scrollIntoView({block:'nearest',inline:'nearest'})}
});
addEventListener('hashchange',()=>{if(!matchMedia('(prefers-reduced-motion: reduce)').matches)app.animate([{opacity:0,transform:'translateY(10px)'},{opacity:1,transform:'none'}],{duration:350,easing:'ease-out'})});
