import fs from 'node:fs';
const client='dist/client/';
const pages={};
for(const [name,type] of Object.entries({'index.html':'text/html','app.js':'text/javascript','install.js':'text/javascript','sw.js':'text/javascript','manifest.webmanifest':'application/manifest+json','sports.js':'text/javascript','style.css':'text/css','catalog.json':'application/json'})){
  pages['/'+name]={type,body:fs.readFileSync(client+name,'utf8')};
}
for (const size of [192,512]) {
  const name = 'cinema-'+size+'.png';
  pages['/'+name] = {type:'image/png', base64:fs.readFileSync(client+name).toString('base64')};
}
for (const file of fs.readdirSync(client+'avatars')) {
  pages['/avatars/'+file]={type:'image/webp',base64:fs.readFileSync(client+'avatars/'+file).toString('base64')};
}
for(const dir of ['art','fonts']){
  for(const file of fs.readdirSync(client+dir)){
    if(!fs.statSync(client+dir+'/'+file).isFile())continue;
    const type={jpg:'image/jpeg',woff2:'font/woff2',txt:'text/plain',webp:'image/webp',avif:'image/avif'}[file.split('.').pop()];
    pages['/'+dir+'/'+file]={type,base64:fs.readFileSync(client+dir+'/'+file).toString('base64')};
  }
}
const leagueMap=fs.readFileSync('sports/leagues.json','utf8');
const sportsSnapshot=fs.readFileSync('sports/snapshot.json','utf8');
const archivedReport=fs.readFileSync('sports/archive.json','utf8');
pages['/sports/leagues.json']={type:'application/json',body:leagueMap};
pages['/sports/snapshot.json']={type:'application/json',body:sportsSnapshot};
const thumbs=JSON.parse(fs.readFileSync('scripts/thumbs.json','utf8'));
for(const [name,base64] of Object.entries(thumbs))pages['/art/small/'+name]={type:'image/webp',base64};
// Cloudflare serves assets directly. Keep only the catalog needed by server logic in the Worker.
if(fs.existsSync('cloudflare.mjs')){
  fs.mkdirSync(client+'art/small',{recursive:true});
  for(const [name,b64] of Object.entries(thumbs))fs.writeFileSync(client+'art/small/'+name,Buffer.from(b64,'base64'));
  for(const name of Object.keys(pages))if(name!=='/catalog.json')delete pages[name];
}
const images={};
for(const list of Object.values(JSON.parse(pages['/catalog.json'].body))){
  for(const title of list){
    if(title.poster && title.cover?.url)images['/'+title.poster]=title.cover.url;
    const backdrop=title.cover?.url;
    if(title.back && backdrop)images['/'+title.back]=backdrop;
  }
}
fs.mkdirSync('dist/server',{recursive:true});
fs.mkdirSync('dist/.openai',{recursive:true});
fs.copyFileSync('.openai/hosting.json','dist/.openai/hosting.json');
fs.writeFileSync('dist/server/index.js','const accountArtwork='+JSON.stringify(fs.readFileSync(client+'img/account-cinema.webp').toString('base64'))+';\nconst pages='+JSON.stringify(pages)+';\nconst images='+JSON.stringify(images)+';\n'+'const leagueMap='+leagueMap+'; const sportsSnapshot='+sportsSnapshot+'; const archivedReport='+archivedReport+';\n'+fs.readFileSync('worker/fixtures.js','utf8')+'\n'+fs.readFileSync('worker/handler.js','utf8'));

fs.mkdirSync(client+'sports',{recursive:true});
for(const name of ['leagues','snapshot'])fs.copyFileSync('sports/'+name+'.json',client+'sports/'+name+'.json');
