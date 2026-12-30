// Offline focused tests. No production build, account or network needed.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import injectHints from './engine-hints.mjs';

const scratch = resolve(process.env.PI_SCRATCH_DIR);
const source = join(scratch, 't3f-source');
const temp = mkdtempSync(join(scratch, 't4-hints-'));
const build = join(temp, 'build');
function archive(relative, commit) {
  const cwd = join(source, relative);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {cwd, encoding: 'utf8'}).trim();
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert(!git('status', '--porcelain'));
  const tar = join(temp, 'tree.tar');
  git('archive', '--format=tar', '-o', tar, commit);
  const dir = join(build, relative);
  mkdirSync(dir, {recursive: true});
  execFileSync('tar', ['-xf', relative ? '../../../tree.tar' : '../tree.tar'], {cwd: dir});
}
try {
  archive('', '3af9f4113ddbdf36b68f7b5b08ba999a089813c5');
  archive('third_party/grammers', '52cb7034be37b3f346738eb0bba898f901372ad9');
  injectHints((path, changes) => {
    const file = join(build, path);
    let text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    for (const [anchor, replacement] of changes) {
      assert.equal(text.split(anchor).length, 2, anchor);
      text = text.replace(anchor, replacement);
    }
    writeFileSync(file, text);
  }, build);
  const result = execFileSync('cargo', ['test', '--quiet', '--locked', '--offline', '--bin', 'tdl-rust', 'ipc::discovery_hints::'], {
    cwd: build, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    env: {...process.env, CARGO_TARGET_DIR: join(scratch, 't4-hints-target')},
  });
  process.stdout.write(result);
  assert.match(result, /test result: ok\. 5 passed; 0 failed; 0 ignored/);
} catch (error) {
  if (!error.status) throw error;
  if (error.stdout) process.stdout.write(error.stdout);
  process.exitCode = error.status;
} finally {
  rmSync(temp, {recursive: true, force: true});
}
