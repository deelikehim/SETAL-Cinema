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
// Only top-level app navigation gets an offline response. Media and APIs pass through.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || event.request.method !== 'GET' || url.origin !== self.location.origin || !['/','/index.html'].includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SETAL Cinema offline</title><body style="background:#101012;color:#fff;font:18px system-ui;padding:8vw"><h1>SETAL Cinema</h1><p>Reconnect to browse and stream.</p><a style="color:#fff" href="/">Try again</a></body></html>',
    {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}}
  )));
});
