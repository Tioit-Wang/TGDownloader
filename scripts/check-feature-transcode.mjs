// Node 22 + locally installed Chrome/Edge. No server, downloads, or user profile.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function generate() {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  const frames = [];
  for (let i = 0; i < 10; i++) {
    ctx.fillStyle = 'black';
    ctx.fillRect(0, 0, 160, 96);
    if (i) for (let x = 0; x < 160; x += 4) {
      ctx.fillStyle = `hsl(${x * 2 + i * 19},80%,50%)`;
      ctx.fillRect(x, (i * x) % 48, 4, 48);
    }
    frames.push(new VideoFrame(canvas, { timestamp: i * 100000, duration: 100000 }));
  }
  async function encode(input, bitrate) {
    const chunks = [];
    const encoder = new VideoEncoder({ output: c => chunks.push(c), error: e => { throw e; } });
    encoder.configure({ codec: 'vp8', width: 160, height: 96, framerate: 10, bitrate,
      hardwareAcceleration: 'prefer-software', latencyMode: 'realtime' });
    for (const frame of input) {
      encoder.encode(frame, { keyFrame: true });
      frame.close();
    }
    await encoder.flush();
    encoder.close();
    if (chunks.length !== 10 || chunks.some((c, i) => c.timestamp !== i * 100000 || c.type !== 'key'))
      throw Error('missing VP8 keyframe or incorrect timing');
    return chunks;
  }
  const first = await encode(frames, 500000);
  const decoded = [];
  const decoder = new VideoDecoder({ output: f => decoded.push(f), error: e => { throw e; } });
  decoder.configure({ codec: 'vp8' });
  for (const chunk of first) decoder.decode(chunk);
  await decoder.flush();
  decoder.close();
  if (decoded.length !== 10) throw Error('incomplete source decode');
  const second = await encode(decoded, 24000);

  // One video track, 1 ms timebase, duration 1000 (big-endian float), no audio.
  function element(id, ...parts) {
    const data = parts.flatMap(p => Array.from(p));
    const n = data.length;
    if (n >= 0x1fffff) throw Error('oversize EBML element');
    return [...id, 0x20 | (n >> 16), (n >> 8) & 255, n & 255, ...data];
  }
  const text = s => new TextEncoder().encode(s);
  const header = element([26,69,223,163], element([66,130], text('webm')), element([66,135],[2]), element([66,133],[2]));
  const info = element([21,73,169,102], element([42,215,177],[15,66,64]), element([68,137],[68,122,0,0]),
    element([77,128], text('test')), element([87,65], text('test')));
  const tracks = element([22,84,174,107], element([174], element([215],[1]), element([115,197],[1]),
    element([131],[1]), element([134],text('V_VP8')), element([224],element([176],[160]),element([186],[96]))));
  async function check(chunks) {
    const blocks = chunks.map(chunk => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      const t = chunk.timestamp / 1000;
      return element([163], [129, t >> 8, t & 255, 128], bytes);
    });
    const cluster = element([31,67,182,117], element([231],[0]), ...blocks);
    const bytes = [...header, ...element([24,83,128,103], info, tracks, cluster)];
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/webm' }));
    await new Promise((resolve, reject) => {
      video.onended = resolve;
      video.onerror = () => reject(Error(video.error.message));
      video.play().catch(reject);
    });
    URL.revokeObjectURL(video.src);
    const { duration, videoWidth, videoHeight, webkitDecodedFrameCount } = video;
    if (duration !== 1 || videoWidth !== 160 || videoHeight !== 96 || webkitDecodedFrameCount !== 10)
      throw Error(JSON.stringify({ duration, videoWidth, videoHeight, webkitDecodedFrameCount }));
    return { bytes, duration, videoWidth, videoHeight, webkitDecodedFrameCount };
  }
  return { source: await check(first), changed: await check(second) };
}

async function samples(dir) {
  const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  assert(exe, 'Chrome or Edge required');
  const file = join(dir, 'test.html');
  writeFileSync(file, '<!doctype html><title>VP8</title>');
  const browser = spawn(exe, ['--headless=new', '--disable-background-networking', '--disable-sync',
    '--disable-component-update', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${join(dir,'profile')}`,
    'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ws;
  const timeout = setTimeout(() => { browser.kill(); ws?.close(); }, 45000);
  try {
    const port = await new Promise((resolve, reject) => {
      let log = '';
      browser.stderr.on('data', b => {
        log += b;
        const m = log.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/);
        if (m) resolve(m[1]);
      });
      browser.once('exit', () => reject(Error('Chrome exited')));
    });
    const url = encodeURIComponent(pathToFileURL(file).href);
    const page = await (await fetch(`http://127.0.0.1:${port}/json/new?${url}`, { method: 'PUT' })).json();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, 'open');
    const response = new Promise((resolve, reject) => {
      ws.onclose = () => reject(Error('DevTools disconnected'));
      ws.onmessage = e => {
        const msg = JSON.parse(e.data);
        if (msg.id === 1) resolve(msg.result);
      };
    });
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { awaitPromise: true, userGesture: true,
      returnByValue: true, expression: `(${generate.toString()})().then(pair => ({pair, browser:navigator.userAgent}))` } }));
    const answer = await response;
    assert(!answer.exceptionDetails, answer.exceptionDetails?.exception?.description);
    const { pair, browser: version } = answer.result.value;
    console.log(version, 'VP8 10fps 500000 -> decode 10 frames -> 24000 bps');
    const hashes = [];
    for (const [name, { bytes, ...metrics }] of Object.entries(pair)) {
      const data = Buffer.from(bytes);
      writeFileSync(join(dir, name + '.webm'), data);
      const hash = createHash('sha256').update(data).digest('hex');
      hashes.push(hash);
      console.log(name, JSON.stringify(metrics), data.length, 'bytes SHA256', hash);
    }
    assert.notEqual(hashes[0], hashes[1]);
    return hashes;
  } finally {
    if (ws?.readyState === 1) ws.send(JSON.stringify({ id: 2, method: 'Browser.close' }));
    else browser.kill();
    if (browser.exitCode === null && !browser.signalCode) await once(browser, 'exit');
    clearTimeout(timeout);
    ws?.close();
  }
}

const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'tg-vp8-'));
try {
  const [source, changed] = await samples(dir);
  const run = spawnSync('cargo', ['test', '--locked', '--offline', '-p', 'tg-downloader', '--lib', '--',
    '--exact', 'storage::features::tests::transcode::cross_group_equal_duration', '--nocapture'],
    { encoding: 'utf8', env: { ...process.env, TMP: dir, TEMP: dir, TG_TEST_VP8_DIR: dir } });
  process.stderr.write(run.stderr || '');
  process.stdout.write(run.stdout || '');
  assert.equal(run.status, 0);
  assert.match(run.stdout, /1 passed; 0 failed; 0 ignored/);
  assert(run.stdout.includes(`INPUT mode=webm source=${source} changed=${changed}`));
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
