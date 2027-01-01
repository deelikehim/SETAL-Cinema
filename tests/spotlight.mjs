import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync('dist/client/app.js','utf8');
const block=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
for(const saver of [true,false]){
  let pending;
  const events={};
  const banner={contains:()=>false,querySelector:()=>true};
  const document={hidden:false,addEventListener:(event,fn)=>events[event]=fn};
  const context={
    document,window:document,app:{querySelector:()=>banner},
    dataSaver:()=>saver,featured:['one','two','three'],feature:0,
    spotlightPaused:false,spotlightTimer:null,hero:x=>x,tintHomeArtwork(){},
    clearTimeout:()=>pending=null,setTimeout:(fn,ms)=>{assert.equal(ms,12000);pending=fn}
  };
  runInNewContext(block('function scheduleSpotlight()', 'function tintHomeArtwork()')+
    block('function showFeature(index)','let discovery='),context);
  context.scheduleSpotlight();
  for(const title of ['two','three','one']){
    pending();
    assert.equal(banner.outerHTML,title);
  }
  context.spotlightPaused=true;
  context.scheduleSpotlight();
  assert.equal(pending,null);
  context.showFeature(1);
  assert.equal(pending,null);
  context.spotlightPaused=false;
  context.scheduleSpotlight();
  pending();
  assert.equal(banner.outerHTML,'three');
  document.hidden=true;
  events.visibilitychange();
  assert.equal(pending,null);
  document.hidden=false;
  events.pageshow();
  pending();
  assert.equal(banner.outerHTML,'one');
}
console.log('Spotlight rotation, pause, manual selection and return passed with Data Saver on and off');
