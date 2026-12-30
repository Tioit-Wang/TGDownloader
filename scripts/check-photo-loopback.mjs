// Run the production archive + patches on a disposable copy, never package a binary.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';

const scratch = process.env.PI_SCRATCH_DIR;
assert(scratch && process.argv.length === 3 && process.argv[2], 'pass a local pinned upstream checkout');
process.argv[2] = resolve(process.argv[2]);
Object.assign(process.env, {
  TMP: scratch, TEMP: scratch, TMPDIR: scratch, CARGO_NET_OFFLINE: 'true',
  ENGINE_TARGET_DIR: join(scratch, 't3a-loop-target'),
});
const recipe = new URL('./build-engine.mjs', import.meta.url);
const text = readFileSync(recipe, 'utf8')
  .replaceAll('import.meta.url', JSON.stringify(recipe.href))
  .replace("'./engine-hints.mjs'", JSON.stringify(new URL('./engine-hints.mjs', recipe).href))
  .replace("'./engine-playback.mjs'", JSON.stringify(new URL('./engine-playback.mjs', recipe).href));
const start = text.indexOf("  run(build,'cargo','test','--locked');");
const end = text.lastIndexOf('} finally');
assert(start > 0 && end > start);
const test = String.raw`
  const photo = 'src/telegram/photo.rs';
  assert(readFileSync(join(build,photo)).equals(readFileSync(new URL('../engine/photo.rs', ${JSON.stringify(recipe.href)}))));
  const anchor = 'mod tests {';
  modify(photo, [[anchor, anchor+'\n    mod loopback { include!("photo-loopback.rs"); }']]);
  copyFileSync(new URL('./photo-loopback.rs', ${JSON.stringify(recipe.href)}), join(build,'src/telegram/photo-loopback.rs'));
  let output;
  try {
    output = execFileSync('cargo', ['test','--offline','--locked','--lib','::photo::tests::loopback::','--','--nocapture','--test-threads=1'],
      {cwd:build, encoding:'utf8', stdio:['ignore','pipe','inherit']});
  } catch (error) {
    process.stdout.write(error.stdout || '');
    throw error;
  }
  process.stdout.write(output);
  assert.match(output, /test result: ok\. 3 passed; 0 failed; 0 ignored;/);
`;
const code = text.slice(0, start) + test + text.slice(end);
await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')).catch(error => {
  console.error(error.message.slice(0, 200));
  process.exitCode = 1;
});
