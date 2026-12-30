import {readFileSync, readdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const read = file => readFileSync(file, 'utf8');
const views = readdirSync('src',{recursive:true}).filter(f=>f.endsWith('.tsx'));
assert(views.length >= 4);
for (const view of views) assert(!/@tauri-apps|__TAURI|\binvoke\b|new Channel/.test(read('src/'+view)), view);
const rust = read('src-tauri/src/main.rs').split('generate_handler![')[1].split(']')[0];
const commands = rust.split(',').map(s=>s.trim().split('::').pop()).filter(Boolean);
const calls = [...read('src/desktop.ts').matchAll(/invoke<[^\n]*?>\('([a-z_]+)'/g)].map(m=>m[1]);
// Both the main and detached WebViews use the same binary frame adapter.
const surface=read('public/mpv-surface.js');
calls.push(...new Set([...surface.matchAll(/invoke\('(mpv_[a-z_]+)'/g)].map(m=>m[1])));
assert(commands.length >= 14);
assert.deepEqual(calls.sort(),commands.sort());
console.log(`PASS ${views.length} views isolated; ${commands.length} adapter commands match Rust handlers`);
const assets = readdirSync('dist',{recursive:true}).filter(f=>/\.(js|css|html)$/.test(f)).map(f=>'dist/'+f);
assert(assets.some(f=>f.endsWith('.js')));
const js = assets.filter(f=>f.endsWith('.js')).map(read).join('\n');
for(const cmd of commands) assert(js.includes(cmd),cmd);
const markers = /mockJobs|mockTasks|demoTasks|fakeQueue|fixtureJobs|模拟任务|\d{7,12}:[\w-]{30,50}|["'][a-fA-F0-9]{32}["']|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/;
const base = process.argv.includes('--isolated') ? 'isolated-demo' : 'target';
const engine = process.env.ENGINE_TARGET_DIR || `${base}/engine`;
for(const file of [...assets,`${base}/debug/tg-downloader.exe`,`${engine}/debug/tdl-rust.exe`]) {
  const data = readFileSync(file);
  for(const encoding of ['utf8','utf16le']) assert(!markers.test(data.toString(encoding)),`review ${file} (${encoding})`);
  console.log('PASS marker scan:',file.split(/[\\/]/).pop());
}
console.log('FIXTURE desktop views='+views.length+' commands='+commands.length+' assets='+assets.length+' binaries=2');
