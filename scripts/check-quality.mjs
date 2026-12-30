// node --experimental-strip-types scripts/check-quality.mjs
import assert from 'node:assert/strict';
import {choose,downloadRow,downloadSize,preferences,savePreferences,selectPlayback,playVariant,manualPlayback,forDownload,forDownloadSize} from '../src/quality.ts';
import {videoVersions,samplePlaybackRate} from '../src/quality.ts';
import {downloadQuality} from '../src/quality.ts';
import {rowsAtIndices} from '../src/candidateModel.ts';
const storage=new Map();globalThis.localStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)};
const row=(...sizes)=>({line:1,media_id:`document:${sizes[0]}`,variants:sizes.map(n=>({width:n,height:n*2,size:n*10,media_id:`document:${n}`}))});
for(const [items,t,want] of [[[2160,1080,720],1080,1080],[[2160,480,720],1080,720],[[2160,1440],1080,1440],[[1080,480],720,480],[[2160],720,2160],[[720,1080],'primary',720],[[720,1080],'best',1080],[[720,1080],'smallest',720]])assert.equal(choose(row(...items).variants,t).width,want);
// Same main-first documents and expected winners as links/filter.rs.
for(const [target,edge,size,altEdge,altSize,want] of [
 ['best',720,100,720,200,2],[720,720,100,720,200,2],[480,720,100,720,200,2],
 ['smallest',720,100,1080,100,2],['best',720,100,720,100,1],
 [720,0,300,1080,100,2],[720,0,100,0,200,2],['best',0,100,0,200,2],
 ['smallest',720,100,720,100,1],['primary',720,100,1080,200,1]
]){
 const variants=[[edge,size],[altEdge,altSize]].map(([height,size],i)=>({media_id:`document:${i+1}`,width:1920,height,size}));
 assert.equal(choose(variants,target).media_id,`document:${want}`);
 assert.equal(downloadRow({line:1,variants},target,'document:1').media_id,'document:1');
}
savePreferences({...preferences(),download:999});assert.equal(downloadQuality(),'original');
const mixed=row(2160,1080,720);
const cached=videoVersions({...mixed,kind:'video',variants:[...mixed.variants,{mime:'application/x-mpegurl',size:120},{mime:'image/jpeg',size:100}]});
assert.equal(cached.variants.length,3);
assert.equal(choose(cached.variants,'smallest').width,720);
const adaptive={...row(1080,720,480),duration:10};
adaptive.variants.forEach((v,i)=>v.size=[9000000,2000000,800000][i]);
assert.equal(playVariant(adaptive).width,480);
samplePlaybackRate(400000);assert.equal(playVariant(adaptive).width,720);
assert.equal(forDownload(adaptive).width,1080);
selectPlayback(adaptive,adaptive.variants[0]);assert.equal(playVariant(adaptive).width,1080);selectPlayback(adaptive);
assert.equal(downloadRow(mixed,'primary').media_id,'document:2160');
assert.equal(downloadSize(mixed,'primary'),21600);
assert.equal(downloadSize(mixed,'best'),21600);
assert.equal(downloadSize(mixed,'smallest'),7200);
assert.equal(downloadSize(mixed,1440),10800);
assert.equal(downloadSize(mixed,720),7200);
assert.equal(downloadSize(mixed,480),7200);
assert.equal(downloadSize(mixed,'best','document:720'),7200);
assert.equal(downloadSize(mixed,'primary','document:1080'),10800);
assert.equal(downloadSize(mixed,'smallest','document:2160'),21600);
const a=row(2160,1080,720);savePreferences({...preferences(),download:1080});
selectPlayback(a,a.variants[2]);assert.equal(playVariant(row(1440,480)).width,480);
assert.equal(playVariant(a).width,720);assert.equal(forDownload(a).width,1080);
assert.equal(forDownload(a,playVariant(a).media_id).width,720);
assert.throws(()=>forDownload(a,'document:999'));assert.equal(manualPlayback(),true);
savePreferences({...preferences(),download:'primary'});
assert.equal(downloadQuality(),'original');
assert.equal(forDownload(mixed).size,21600);assert.equal(forDownloadSize(mixed),21600);
savePreferences({...preferences(),download:720});
assert.equal(downloadQuality(),'720');
assert.equal(forDownload(mixed).size,7200);assert.equal(forDownloadSize(mixed),7200);
assert.equal(forDownload(mixed,'document:2160').size,21600);
savePreferences({...preferences(),download:'best'});
assert.equal(downloadQuality(),'best');
assert.equal(forDownload(mixed).size,21600);assert.equal(forDownloadSize(mixed),21600);
assert.equal(forDownload(mixed,'document:1080').size,10800);
const originalRows=[row(720),{line:2,reason:'跳过'},row(1080),row(2160)];
assert.deepEqual(rowsAtIndices(originalRows,[3,0]).map(item=>item.media_id),['document:2160','document:720']);
assert.throws(()=>rowsAtIndices(originalRows,[1]));
assert.throws(()=>rowsAtIndices(originalRows,[-1]));
assert.throws(()=>rowsAtIndices(originalRows,[4]));
selectPlayback(a);assert.equal(manualPlayback(),false);a.variants[1].localId=7;assert.equal(playVariant(a).localId,7);
assert.equal(preferences().enabled,true);assert.equal(preferences().delay,800);
console.log('OK: 8 quality fallbacks, 10 Rust/JS ties and unknown resolutions; downloads, manual choice, session, local priority, hover defaults and row mapping');
