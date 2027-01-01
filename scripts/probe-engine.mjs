// Smoke-test the exact sidecar, without inheriting user paths, tokens or account settings.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const binary = resolve(process.argv[2]);
if(process.platform==='win32'){
  // A runtime probe does not fetch AppConfig, so verify the main stack reserve
  // here too. Nested TL config decoding previously overflowed MSVC's 1 MiB.
  const image=readFileSync(binary),pe=image.readUInt32LE(0x3c);
  assert.equal(image.toString('ascii',pe,pe+2),'PE');
  const header=pe+24,stack=header+72;
  const reserve=image.readUInt16LE(header)===0x20b?Number(image.readBigUInt64LE(stack)):image.readUInt32LE(stack);
  assert(reserve>=8*1024*1024,'engine stack reserve below 8 MiB');
  console.log('PASS engine stack reserve',reserve);
}
const capabilities = JSON.parse(readFileSync(new URL('../src-tauri/src/ipc/capabilities.json', import.meta.url)));
const work = realpathSync(mkdtempSync(join(tmpdir(), 'tgd-probe-')));
try {
  const root = join(work, 'media');
  const profile = join(work, 'tmd-runtime-check');
  mkdirSync(root, {mode: 0o700});
  const env = process.platform === 'win32'
    ? {USERPROFILE: work, SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, 'System32'), TEMP: work, TMP: work}
    : {HOME: work, TMPDIR: work, PATH: '/usr/bin:/bin', TMD_KEY_FILE: join(profile, 'probe.key')};
  env.TMD_PROFILE_DIR = profile;
  env.TGD_NET_PIPE = '1';
  for (const [v, expected] of [[2, 'created'], [2, 'reused'], [1, 'protocol_version']]) {
    const epoch = randomBytes(16).toString('hex');
    const input = JSON.stringify({v, epoch, root, max_bytes: 1048576, require: capabilities}) + '\n';
    const probe = spawnSync(binary, ['--check-runtime'], {cwd: work, env, input, encoding: 'utf8', timeout: 30000});
    if (probe.error) throw probe.error;
    assert.match(probe.stderr, /^TGD_NET1 0 0\r?\n$/, 'offline meter must report zero network traffic');
    const result = JSON.parse(probe.stdout);
    assert.equal(result.storage ?? result.error, expected);
    assert.equal(probe.status, v === 2 ? 0 : 1);
    assert.equal(result.ok, v === 2);
    if (v === 2) {
      assert.equal(result.epoch, epoch);
      assert.equal(result.engine_version, '0.7.0');
      assert.equal(result.dispatched_bytes, 0);
    }
    console.log('PASS offline IPC', v, expected);
  }
} finally {
  rmSync(work, {recursive: true, force: true});
}
