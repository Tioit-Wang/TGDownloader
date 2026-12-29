import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/watchClock.ts', import.meta.url), 'utf8');
const js = ts.transpile(source, {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext});
const module = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
const {WatchClock} = module;

const clock = new WatchClock();
const key = 'peer:-100/message:22/media:video';
clock.sample(key, 0, 1, 0);
for (let second = 1; second <= 9; second++) clock.sample(key, second, 1, second * 1000);
assert.equal(clock.eligible(key), false, 'nine continuous seconds must not be recorded');
clock.sample(key, 10, 1, 10_000);
assert.equal(clock.eligible(key), true, 'ten continuous seconds must be eligible');

clock.sample('next-resource', 0, 1, 11_000);
assert.equal(clock.eligible(key), false, 'resource changes reset accumulated time');
clock.sample('next-resource', 1, 0, 12_000);
clock.sample('next-resource', 2, 1, 13_000);
assert.equal(clock.eligible('next-resource'), false, 'paused samples do not count');
clock.sample('next-resource', 8, 1, 20_000);
assert.equal(clock.eligible('next-resource'), false, 'large seek gaps are rejected');
const interrupted = new WatchClock();
interrupted.sample('interrupted', 0, 1, 0);
for (let second = 1; second <= 4; second++) interrupted.sample('interrupted', second, 1, second * 1000);
interrupted.sample('interrupted', 8, 1, 10_000);
assert.equal(interrupted.eligible('interrupted'), false, 'a long sampling interruption breaks continuity');
interrupted.break();
interrupted.sample('interrupted', 15, 1, 15_000);
assert.equal(interrupted.eligible('interrupted'), false, 'reset playback starts from zero');
for (let second = 16; second <= 25; second++) interrupted.sample('interrupted', second, 1, second * 1000);
assert.equal(interrupted.eligible('interrupted'), true, 'fresh continuous playback counts from zero');
console.log('PASS watch clock: 10s threshold, pause, seek, resource switch, sampling interruption');
