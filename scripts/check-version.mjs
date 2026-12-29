import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = name => readFileSync(name, 'utf8');
const json = name => JSON.parse(read(name));
const version = json('package.json').version;
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const lock = json('package-lock.json');
for (const [name, value] of Object.entries({
  'package-lock.json': lock.version,
  'npm root': lock.packages[''].version,
  'Tauri': json('src-tauri/tauri.conf.json').version,
  'Cargo.toml': read('src-tauri/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1],
  'Cargo.lock': read('Cargo.lock').match(/^name = "tg-downloader"\r?\nversion = "([^"]+)"/m)?.[1],
})) assert.equal(value, version, `${name}: expected ${version}`);
if (process.argv.length > 2) assert.equal(process.argv[2], `v${version}`, 'Tag must match the package version');
console.log(version);
