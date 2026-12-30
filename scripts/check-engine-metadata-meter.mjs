// Offline guard for the pinned engine injection. No sidecar, secrets or network.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import inject from './engine-metadata-meter.mjs';

const scratch = process.env.PI_SCRATCH_DIR;
assert(scratch, 'set PI_SCRATCH_DIR for isolated test output');
const upstream = process.argv[2] ?? join(scratch, 'upstream');
const source = new Map();
function modify(file, edits) {
  let text = readFileSync(join(upstream, file), 'utf8').replaceAll('\r\n', '\n');
  if (file === 'src/ipc/mod.rs') {
    // Precondition supplied by the video_part injection in build-engine.mjs.
    text = text.replace('async fn read(&self, query: Query)', 'async fn read(&self, id: u64, query: Query)');
  }
  for (const [anchor, replacement] of edits) {
    assert.equal(text.split(anchor).length, 2, `${file} anchor: ${anchor}`);
    text = text.replace(anchor, replacement);
  }
  execFileSync('rustfmt', ['--edition', '2024', '--config', 'skip_children=true', '--emit', 'stdout'], {input:text, stdio:['pipe', 'ignore', 'inherit']});
  source.set(file, text);
}
const build = mkdtempSync(join(scratch, 't3c-anchors-'));
try {
  const base = 'third_party/grammers/grammers-mtsender/src';
  mkdirSync(join(build, base), {recursive:true});
  inject(modify, build);
  assert.equal(source.size, 6);
  const mtp = source.get('third_party/grammers/grammers-mtproto/src/mtp/encrypted.rs');
  assert(mtp.indexOf('bytes: message.body.len()') < mtp.indexOf('match gzip.decompress()'));
  assert.equal(mtp.split('Deserialization::RpcBytes').length, 2);
  assert.match(source.get(`${base}/sender.rs`), /peek_request\(msg_id\).*r\.meter\.as_ref\(\)/);
  assert.match(source.get(`${base}/sender_pool.rs`), /enqueue_metered\(rpc\.body, rpc\.tx, rpc\.meter\)/);
  const invokes = [...source.get(`${base}/sender_pool.rs`).matchAll(/(?:Self|Request)::Invoke\s*\{([^}]*)\}/g)];
  assert.equal(invokes.length, 4);
  for (const [, fields] of invokes) assert.match(fields, /\bmeter\b|\.\./, 'Invoke must include or ignore the meter');
  assert.match(source.get('src/ipc/mod.rs'), /Query::History \{ \.\. \} \| Query::Dialogs/);
  assert.equal(readFileSync(join(build, base, 'metadata_meter.rs'), 'utf8'), readFileSync(new URL('../engine/metadata_meter.rs', import.meta.url), 'utf8'));
  console.log('PASS: 6 unique-anchor injection files parsed; rpc_result before gzip, msg_id lookup, pool handoff, IPC scope, module copy');
} finally {
  rmSync(build, {recursive:true, force:true});
}
