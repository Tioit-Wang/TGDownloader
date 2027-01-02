import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const read = file => readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
const require = createRequire(import.meta.url);
function load() {
  const exports = {};
  const {outputText} = ts.transpileModule(read('PlaybackCoverage.tsx'),{compilerOptions:{
    jsx:ts.JsxEmit.ReactJSX, target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS,
  }});
  new Function('require','exports',outputText)(require,exports);
  return exports;
}

test('numeric preview session, not a converted URL, local ID, media ID or byte meter',()=>{
  assert.match(read('desktop.ts'),/invoke<PlaybackCoverage\s*\|\s*null>\('playback_coverage',\s*\{id\}\)/);
  const player=read('FloatingPlayer.tsx');
  assert.match(player,/streamIdRef.current = key;[^]*?watchCoverage\(key, desktop.playbackCoverage,/);
  assert.equal(player.match(/watchCoverage\(/g)?.length,1);
  assert.match(player,/activeKey, variantId, attempt, proxy, kind/);
  assert.equal(player.match(/stopCoverage\(\);/g)?.length,3,'detach, fail, cleanup');
});

test('sort, clip, merge nested, overlapping and touching half-open intervals; preserve a one-byte hole',()=>{
  const {coverageSpans}=load();
  const ranges=[[51,70],[80,120],[15,40],[-8,10],[40,50],[8,20],[10,15],[51,70],[-5,0],[100,101],[71,71],[78,72]];
  const original=structuredClone(ranges);
  assert.deepEqual(coverageSpans({size:100,ranges}),[{left:0,width:50},{left:51,width:19},{left:80,width:20}]);
  assert.deepEqual(ranges,original);
  const size=2**42;
  assert.deepEqual(coverageSpans({size,ranges:[[size-1,size],[0,1]]}),[{left:0,width:100/size},{left:(size-1)/size*100,width:100/size}]);
});

test('null, malformed snapshots and invalid byte offsets never fabricate coverage',()=>{
  const {coverageSpans}=load();
  for(const size of [0,-5,Infinity,NaN,'100',1.2,2**53]) assert.deepEqual(coverageSpans({size,ranges:[[0,1]]}),[]);
  for(const data of [null,undefined,{}, {size:42,ranges:null}]) assert.deepEqual(coverageSpans(data),[]);
  assert.deepEqual(coverageSpans({size:4,ranges:[null,[],[1,2,3],['1',2],[NaN,3],[0,Infinity],[1.2,2],[2,3]]}),[{left:50,width:25}]);
});

test('one in-flight read per session; switch quality, discard late old success, replace shrinking snapshots, retry null/error, dispose',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {watchCoverage}=load();
  const calls=[],updates=[];
  const query=id=>new Promise((resolve,reject)=>calls.push({id,resolve,reject}));
  const start=id=>watchCoverage(id,query,v=>updates.push(v));
  const tick=async()=>{await Promise.resolve();await Promise.resolve();t.mock.timers.tick(10000);};
  const id=2**52+123;
  const stop=start(id);
  await tick();assert.deepEqual(calls.map(c=>c.id),[id]);
  stop();const close=start(id+1);
  calls[1].resolve({size:10,ranges:[[0,10]]});await tick();
  calls[0].resolve({size:10,ranges:[[5,6]]});await tick();
  assert.deepEqual(updates,[[{left:0,width:100}]]);
  calls[2].resolve({size:10,ranges:[[1,2]]});await tick();
  assert.deepEqual(updates.at(-1),[{left:10,width:10}]);
  calls[3].resolve(null);await tick();assert.deepEqual(updates.at(-1),[]);
  calls[4].reject(Error('unavailable'));await tick();
  calls[5].resolve({size:10,ranges:[[8,10]]});await tick();
  assert.deepEqual(updates.at(-1),[{left:80,width:20}]);
  close();calls[6].reject(Error('late'));await tick();
  assert.deepEqual(updates.at(-1),[{left:80,width:20}]);
  assert.deepEqual(calls.map(c=>c.id),[id,...Array(6).fill(id+1)]);
  const end=start(id);calls.at(-1).resolve(null);await Promise.resolve();await Promise.resolve();end();await tick();
  assert.equal(calls.length,8,'scheduled poll cancelled');
});

test('shared track markup and byte estimate tooltip; detached keeps native played/buffer layers',()=>{
  const {Downloaded,coverageHint}=load();
  const render=spans=>renderToStaticMarkup(createElement(Downloaded,{spans}));
  assert.equal(render([]),'');
  const html=render([{left:0,width:25},{left:25.01,width:0.005}]);
  assert.equal(html.match(/class="fp-seek-downloaded"/g)?.length,2);
  assert.match(html,/left:25.01%;width:0.005%/);
  assert.match(coverageHint,/字节.*估算.*解码时间/);
  const player=read('FloatingPlayer.tsx');
  assert.match(player,/<Downloaded [^]*?fp-seek-loaded[^]*?fp-seek-played/);
  assert.match(player,/send\(\{\.\.\.chrome, downloaded,/);
  assert.match(read('DetachedPlayer.tsx'),/<Downloaded spans=\{s.downloaded\}/);
  assert.match(read('DetachedPlayer.css'),/background:var\(--track/);
  assert.match(read('FloatingPlayer.css'),/\.fp-seek-downloaded\s*\{[^}]*position: absolute/);
});
