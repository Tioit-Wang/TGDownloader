// Execute only the locked, local archive + patch phase of the shared recipe.
// Never clone or write to the upstream checkout; disposable output is isolated.
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
const scratch=process.env.PI_SCRATCH_DIR;
assert(scratch && process.argv.length===3,'pass a local pinned upstream checkout');
const recipe=new URL('./build-engine.mjs',import.meta.url);
// Resolve the recipe's sibling import before loading it as an in-memory module.
let text=readFileSync(recipe,'utf8')
  .replaceAll('import.meta.url',JSON.stringify(recipe.href))
  .replace("'./engine-hints.mjs'",JSON.stringify(new URL('./engine-hints.mjs',recipe).href))
  .replace("'./engine-playback.mjs'",JSON.stringify(new URL('./engine-playback.mjs',recipe).href));
process.env.ENGINE_TARGET_DIR=join(scratch,'t3a-target');
process.env.CARGO_NET_OFFLINE='true';
process.env.TMP=process.env.TEMP=scratch;
process.argv[2]=resolve(process.argv[2]);
const start=text.indexOf("  run(build,'cargo','test','--locked');");
const end=text.lastIndexOf('} finally');
assert(start>0 && end>start);
text=text.slice(0,start)+String.raw`
  assert(readFileSync(join(build,'src/telegram.rs'),'utf8').includes('pub mod photo;'));
  assert.equal(readFileSync(join(build,'src/ipc/media_cover.rs'),'utf8').split('service.backend.admit_preview(len).await;').length,2);
  run(build,'cargo','test','--offline','--locked','--lib','--bins','--','--nocapture','--test-threads=1','::photo::','::cover::','::media_cover::');
`+text.slice(end);
await import('data:text/javascript;base64,'+Buffer.from(text).toString('base64')).catch(e=>{console.error('error: '+e.message.slice(0,180));process.exitCode=1;});
