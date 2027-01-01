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
async function mediaResponse(job,request){
  const raw=request.headers.get('Range');
  const match=raw && /^bytes=(\d*)-(\d*)$/.exec(raw);
  if(!job.total || (raw && !match))return fetch(job.url,{headers:raw?{Range:raw}:{}});
  let start=match?Number(match[1]||0):0,end=match?.[2]?Math.min(Number(match[2]),job.total-1):job.total-1;
  if(match&&!match[1]){start=Math.max(0,job.total-Number(match[2]));end=job.total-1}
  if(end<start||start>=job.total)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+job.total}});
  let pos=start,remote=null,remoteStart=start;
  const stream=new ReadableStream({
    pull: async function pull(controller){
      if(pos>end){controller.close();return}
      if(!remote){
        const base=Math.floor(pos/blockSize)*blockSize;
        let block=await readRow('blocks',[job.id,base]);
        // Let the active download deliver the next block instead of starting a second stream.
        while((!block||block.length<=pos-base) && navigator.locks?.query && !request.signal.aborted){
          const latest=await readRow('jobs',job.id);
          if(!latest){controller.error(Error('Download deleted'));return}
          if(latest.done || base>latest.bytes)break;
          const locks=await navigator.locks.query();
          if(!locks.held.some(lock=>lock.name==='setal-transfer-'+job.id))break;
          await new Promise(resolve=>setTimeout(resolve,250));
          block=await readRow('blocks',[job.id,base]);
        }
        if(request.signal.aborted){controller.close();return}
        if(!block||block.length<=pos-base)block=await readRow('blocks',[job.id,base]);
        if(block && block.length>pos-base){
          const piece=block.subarray(pos-base,Math.min(block.length,end-base+1));
          pos+=piece.length;controller.enqueue(piece);return;
        }
        if(!await readRow('jobs',job.id)){controller.error(Error('Download deleted'));return}
        const rangeEnd=Math.min(end,base+blockSize-1);
        const response=await fetch(job.url,{headers:{Range:'bytes='+pos+'-'+rangeEnd},signal:request.signal});
        const cr=/^bytes (\d+)-/.exec(response.headers.get('Content-Range')||'');
        if(!(response.status===206 && Number(cr?.[1])===pos || response.status===200 && pos===0)){await response.body?.cancel();throw Error('Playback range unavailable')}
        remoteStart=pos;remote=response.body.getReader();
      }
      const {value,done}=await remote.read();
      if(done){if(pos===remoteStart)throw Error('Empty playback range');remote=null;return pull(controller)}
      const part=value.subarray(0,end-pos+1);pos+=part.length;controller.enqueue(part);
      if(pos>end)await remote.cancel();
    },
    cancel(){return remote?.cancel()}
  });
  const headers={'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':String(end-start+1),'Cache-Control':'no-store'};
  if(raw)headers['Content-Range']='bytes '+start+'-'+end+'/'+job.total;
  return new Response(stream,{status:raw?206:200,headers});
}

self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  const match=/^\/local-video\/([a-f0-9]{64})$/.exec(url.pathname);
  if(url.origin!==self.location.origin||!match||event.request.method!=='GET')return;
  event.respondWith(readRow('jobs',match[1]).then(job=>job?mediaResponse(job,event.request):new Response('Download unavailable',{status:404})));
});
// Keep the entire fallback available without any font, image or script requests.
const offlinePage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#09090c"><title>No connection · SCinema</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:#fff;background:#09090c;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;min-height:100svh;text-align:center;padding:32px 20px;background-image:radial-gradient(ellipse at 50% 37%,#43122580,transparent 55%)}
main{width:min(100%,390px)}
.art{width:min(285px,82vw,36vh);display:block;margin:0 auto;overflow:visible}
.signal{filter:drop-shadow(0 0 12px #ff214b88)}
h1{font-size:clamp(28px,7vw,38px);letter-spacing:-.045em;line-height:1.14;margin:12px 0}
p{color:#bdb9c2;margin:0 auto 26px;max-width:29ch;text-wrap:balance}
button{display:inline-flex;align-items:center;justify-content:center;gap:10px;color:white;border:1px solid #ffffff24;border-radius:99px;background:linear-gradient(115deg,#f32248,#ba0030);min-height:52px;width:min(100%,238px);font:650 16px system-ui;box-shadow:0 8px 28px #de002732,inset 0 1px #ffffff28;cursor:pointer}
button:active{transform:scale(.98)}button:focus-visible{outline:3px solid white;outline-offset:4px}
footer{margin-top:clamp(30px,8vh,72px);letter-spacing:.24em;color:#a29aa5;font:700 11px system-ui}
footer b{color:#ff4966}
@media(prefers-reduced-motion:no-preference){button:disabled svg{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}}
</style></head>
<body><main>
<svg class="art" aria-hidden="true" viewBox="0 0 300 210" fill="none">
<defs><linearGradient id="glass" x2=".75" y2="1"><stop stop-color="#ffffff" stop-opacity=".17"/><stop offset="1" stop-color="#ffffff" stop-opacity=".015"/></linearGradient>
<linearGradient id="rose" x2=".8" y2="1"><stop stop-color="#ffabb3"/><stop offset="1" stop-color="#ff1d49"/></linearGradient></defs>
<g stroke="#ff859c"><ellipse cx="150" cy="105" rx="140" ry="50" transform="rotate(-21 150 105)" opacity=".24"/><circle cx="150" cy="105" r="98" stroke-dasharray="2 6" opacity=".25"/>
<circle cx="150" cy="105" r="78" fill="url(#glass)" stroke-opacity=".34"/></g>
<g fill="#ff667e"><circle cx="37" cy="123" r="3"/><circle cx="248" cy="33" r="4"/><circle cx="254" cy="154" r="2"/></g>
<g class="signal" stroke="url(#rose)" stroke-width="9" stroke-linecap="round">
<path d="M100 88Q150 45 200 88 M117 106Q150 78 183 106"/>
<path d="M113 65L187 139" stroke="#351922" stroke-width="19"/><path d="M113 65L187 139"/></g>
<path d="M139 122Q139 117 144 120L162 131Q166 134 162 137L144 148Q139 151 139 146Z" fill="white"/>
</svg>
<h1>No connection</h1>
<p role="status">Check your Wi-Fi or mobile data and try again.</p>
<button type="button" onclick="retry()"><svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4v6h6M3 10a9 9 0 1 1 1 7"/></svg><span>Try again</span></button>
<footer><b>SETAL</b> CINEMA</footer>
</main><script>
const button=document.querySelector('button'), label=button.querySelector('span'), message=document.querySelector('p');
async function retry(){
  if(button.disabled)return;
  button.disabled=true;label.textContent='Checking…';
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),7000);
  try{
    const result=await fetch(location.href,{method:'HEAD',cache:'no-store',signal:controller.signal});
    if(result.ok){location.reload();return}
    message.textContent='SCinema is unavailable. Try again shortly.';
  }catch{
    message.textContent='Still offline. Check your connection and try again.';
  }finally{
    clearTimeout(timer);button.disabled=false;label.textContent='Try again';
  }
}
window.addEventListener('online',retry);
</script></body></html>`;
// Keep the app itself on the device so it opens without internet.
const SHELL='sc-shell-v1';
const shellFiles=['/','/style.css?v=125','/app.js?v=127','/sports.js?v=114','/install.js','/catalog.json','/manifest.webmanifest','/cinema-192.png'];
self.addEventListener('install',event=>{
  event.waitUntil(caches.open(SHELL).then(cache=>Promise.allSettled(shellFiles.map(file=>cache.add(file)))));
});
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url),request=event.request;
  if(request.method!=='GET'||url.origin!==self.location.origin||request.headers.has('Range')||url.pathname.startsWith('/api/')||url.pathname.startsWith('/local-video/'))return;
  const page=request.mode==='navigate';
  if(page&&!['/','/index.html'].includes(url.pathname))return;
  // Network first, so updates arrive; the saved copy is used only when that fails.
  event.respondWith(fetch(request).then(response=>{
    if(response.status===200){const copy=response.clone();event.waitUntil(caches.open(SHELL).then(cache=>cache.put(page?'/':request,copy)))}
    return response;
  }).catch(async()=>{
    const cache=await caches.open(SHELL);
    const saved=await cache.match(page?'/':request)||(!page&&await cache.match(request,{ignoreSearch:true}));
    if(saved)return saved;
    return page?new Response(offlinePage,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}}):Response.error();
  }));
});

self.addEventListener('push',event=>{
  event.waitUntil((async()=>{
    const settings=await caches.open('sc-alert-settings').then(cache=>cache.match('/alert-genres')).then(r=>r?.json()).catch(()=>null);
    const sub=await self.registration.pushManager.getSubscription();
    const pick=sub&&!settings?.private&&!settings?.kids?await fetch('/api/picks/device',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({endpoint:sub.endpoint}),cache:'no-store'
    }).then(r=>r.json()).catch(()=>null):null;
    if(pick?.resume){
      return self.registration.showNotification('Popcorn ready? 🍿',{
        body:'We saved your spot'+(pick.title?' in '+pick.title:'')+'. Jump back in!',
        icon:'/cinema-192.png',image:pick.photo,tag:'sc-premieres',data:{target:'#notifications'}
      });
    }
    const facts=[pick?.genre?.split(',')[0],Number(pick?.rating)>0?'★ '+pick.rating:''].filter(Boolean);
    const title=pick?.title?'Made Just for You · '+pick.title:'SCinema';
    const body=pick?.title?[facts.join('  ·  '),new Date(pick.slot).getUTCHours()===11?'Your afternoon pick is here.':'Tonight’s pick is ready.'].filter(Boolean).join('\n'):'Open your profile to see your picks.';
    await self.registration.showNotification(title,{body,icon:'/cinema-192.png',image:pick?.photo,tag:'sc-premieres',data:{target:'#notifications'}});
  })());
});
self.addEventListener('notificationclick',event=>{
  if(event.notification.tag!=='sc-premieres')return;
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'+event.notification.data.target));
});
