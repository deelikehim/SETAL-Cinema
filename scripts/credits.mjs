import {providerCredits} from '../dist/server/index.js';
// Limit metadata requests to a single batch per catalog cycle.
export async function fillCredits(catalog){
  const rows=Object.values(catalog).flat();
  const byId=new Map(rows.map(x=>[x.subjectId,x]));
  const candidates=[...byId.values()].filter(x=>x.detailPath&&x.subjectId&&!x.cast?.length)
    .sort((a,b)=>Number(+b.imdbRatingValue>=7)-Number(+a.imdbRatingValue>=7)||String(b.releaseDate).localeCompare(String(a.releaseDate)));
  const now=Date.now();
  const queue=candidates.filter(x=>!x.creditCheck||now-x.creditCheck>30*86400000).slice(0,36);
  let added=0;
  for(let i=0;i<queue.length;i+=4){
    await Promise.all(queue.slice(i,i+4).map(async x=>{
      const info=await providerCredits(x).catch(()=>null);
      if(!info)return;
      if(info.cast?.length)added++;
      for(const item of rows)if(item.subjectId===x.subjectId)Object.assign(item,info,{creditCheck:now});
    }));
  }
  console.log('Added credits for',added,'titles');
}
