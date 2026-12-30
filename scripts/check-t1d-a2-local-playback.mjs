// T1d A2 isolated local playback fixture. Only a synthetic VP8 WebM, a
// disposable Chrome profile and loopback HTTP are used. No app profile,
// account, public network or daily directory is touched.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const exe = [
  process.env.T1D_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find(existsSync);
assert(exe, 'isolated Chrome/Edge required');

function profile(tag) {
  return mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 't1d-a2-' + tag + '-'));
}

async function launch(dir) {
  const browser = spawn(exe, [
    '--headless=new',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
    '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-first-run',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0',
    `--user-data-dir=${dir}`,
    'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe']});
  const deadline = setTimeout(() => browser.kill(), 30000);
  let log = '';
  const port = await new Promise((ok, fail) => {
    browser.stderr.on('data', chunk => {
      log += chunk;
      const match = log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) ok(match[1]);
    });
    browser.once('exit', code => fail(Error('browser exited ' + code + ' ' + log.slice(-240))));
  });
  const page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'})).json();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open');
  let sequence = 0;
  const send = (method, params = {}) => new Promise((ok, fail) => {
    const id = ++sequence;
    function receive(event) {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      ws.removeEventListener('message', receive);
      if (message.error) fail(Error(message.error.message));
      else ok(message.result);
    }
    ws.addEventListener('message', receive);
    ws.send(JSON.stringify({id, method, params}));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  async function navigate(url) {
    const loaded = new Promise(resolve => {
      function receive(event) {
        if (JSON.parse(event.data).method !== 'Page.loadEventFired') return;
        ws.removeEventListener('message', receive);
        resolve();
      }
      ws.addEventListener('message', receive);
    });
    await send('Page.navigate', {url});
    await loaded;
  }
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {awaitPromise: true, userGesture: true, returnByValue: true, expression});
    if (result.exceptionDetails) {
      throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'browser exception');
    }
    return result.result.value;
  }
  async function close() {
    clearTimeout(deadline);
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify({id: 99999, method: 'Browser.close'}));
    } catch {}
    if (browser.exitCode === null) {
      await Promise.race([once(browser, 'exit'), new Promise(resolve => setTimeout(resolve, 1500))]);
    }
    if (browser.exitCode === null) browser.kill();
    try { ws.close(); } catch {}
  }
  return {send, navigate, evaluate, close, ws};
}

function syntheticWebM() {
  const canvas = document.createElement('canvas');
  canvas.width = 300;
  canvas.height = 150;
  const ctx = canvas.getContext('2d');
  const element = (id, ...parts) => {
    const bytes = parts.flatMap(part => Array.from(part));
    if (bytes.length >= 16383) throw Error('fixture too large');
    return [...id, 0x40 | (bytes.length >> 8), bytes.length & 255, ...bytes];
  };
  const text = value => new TextEncoder().encode(value);
  const header = element([26, 69, 223, 163], element([66, 130], text('webm')), element([66, 135], [2]), element([66, 133], [2]));
  const blocks = [];
  const encoder = new VideoEncoder({
    output(chunk) {
      const frame = new Uint8Array(chunk.byteLength);
      chunk.copyTo(frame);
      const time = Math.round(chunk.timestamp / 1000);
      blocks.push(element([163], [129, time >> 8, time & 255, 128], frame));
    },
    error: error => { throw error; },
  });
  encoder.configure({codec: 'vp8', width: 300, height: 150, framerate: 10, bitrate: 120000, hardwareAcceleration: 'prefer-software'});
  for (let i = 0; i < 10; i++) {
    ctx.fillStyle = i % 2 ? 'teal' : 'orange';
    ctx.fillRect(0, 0, 300, 150);
    const frame = new VideoFrame(canvas, {timestamp: i * 100000});
    encoder.encode(frame, {keyFrame: true});
    frame.close();
  }
  return encoder.flush().then(() => {
    encoder.close();
    if (blocks.length !== 10) throw Error('missing frames ' + blocks.length);
    const info = element([21, 73, 169, 102], element([42, 215, 177], [15, 66, 64]), element([68, 137], [68, 122, 0, 0]), element([77, 128], text('test')), element([87, 65], text('test')));
    const tracks = element([22, 84, 174, 107], element([174], element([215], [1]), element([115, 197], [1]), element([131], [1]), element([134], text('V_VP8')), element([224], element([176], [1, 44]), element([186], [150]))));
    const cluster = element([31, 67, 182, 117], element([231], [0]), ...blocks);
    const bytes = new Uint8Array([...header, ...element([24, 83, 128, 103], info, tracks, cluster)]);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  });
}

async function decodeVideo(handle) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  document.body.append(video);
  const event = name => new Promise((resolve, reject) => {
    video.addEventListener(name, resolve, {once: true});
    video.onerror = () => reject(Error('media ' + (video.error && video.error.code)));
  });
  const loaded = event('loadeddata');
  video.src = '/' + handle;
  await loaded;
  await new Promise(resolve => requestAnimationFrame(() => resolve()));
  if (video.videoWidth !== 300 || video.videoHeight !== 150) throw Error('size ' + video.videoWidth + 'x' + video.videoHeight);
  const cover = document.createElement('canvas');
  cover.width = 300;
  cover.height = 150;
  const out = cover.getContext('2d');
  out.drawImage(video, 0, 0);
  const first = Array.from(out.getImageData(20, 20, 1, 1).data);
  if (!(first[3] === 255 && first[0] > 200 && first[2] < 50)) throw Error('first pixel ' + first);
  if (!(video.duration > 0.9 && video.duration < 1.1)) throw Error('duration ' + video.duration);
  const sought = event('seeked');
  video.currentTime = 0.5;
  await sought;
  await new Promise(resolve => requestAnimationFrame(() => resolve()));
  out.drawImage(video, 0, 0);
  const middle = Array.from(out.getImageData(20, 20, 1, 1).data);
  if (!(middle[0] < 50 && middle[1] > 80 && middle[2] > 80)) throw Error('middle pixel ' + middle);
  const ended = event('ended');
  await video.play();
  await ended;
  if (!(video.currentTime >= 0.9 && video.currentTime <= 1.1)) throw Error('ended at ' + video.currentTime);
  return {
    width: video.videoWidth,
    height: video.videoHeight,
    duration: Number(video.duration.toFixed(3)),
    currentTime: Number(video.currentTime.toFixed(3)),
    firstPixel: first.slice(0, 3),
    middlePixel: middle.slice(0, 3),
  };
}

async function encode(out) {
  const dir = profile('encode');
  const pageServer = createServer((request, response) => {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    response.end('<!doctype html><meta charset="utf-8"><title>T1d A2 encode</title><body></body>');
  });
  pageServer.listen(0, '127.0.0.1');
  await once(pageServer, 'listening');
  let browser;
  try {
    browser = await launch(dir);
    const port = pageServer.address().port;
    await browser.navigate(`http://127.0.0.1:${port}/`);
    const base64 = await browser.evaluate(`(${syntheticWebM.toString()})()`);
    const bytes = Buffer.from(base64, 'base64');
    assert(bytes.length >= 128 && bytes.length <= 32768, 'synthetic WebM size ' + bytes.length);
    writeFileSync(out, bytes);
    console.log(`ENCODED bytes=${bytes.length}`);
  } finally {
    if (browser) await browser.close();
    pageServer.close();
    await once(pageServer, 'close').catch(() => {});
    rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  }
}

async function decode(base, handle) {
  const dir = profile('decode');
  let browser;
  try {
    browser = await launch(dir);
    await browser.send('Network.enable');
    const requests = [];
    browser.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
    });
    await browser.navigate(base + '/');
    const decoded = await browser.evaluate(`(${decodeVideo.toString()})(${JSON.stringify(String(handle))})`);
    const allowed = new URL(base).origin;
    const external = requests.filter(value => {
      try {
        const url = new URL(value);
        if (url.protocol === 'about:' || url.protocol === 'data:') return false;
        return !(url.protocol === 'http:' && url.origin === allowed);
      } catch {
        return true;
      }
    });
    assert.equal(external.length, 0, 'unexpected network ' + JSON.stringify(external));
    console.log('DECODED ' + JSON.stringify(decoded));
  } finally {
    if (browser) await browser.close();
    rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'encode' && args.length === 1) {
  await encode(args[0]);
} else if (mode === 'decode' && args.length === 2) {
  await decode(args[0], args[1]);
} else {
  throw Error('usage: check-t1d-a2-local-playback.mjs encode <out.webm> | decode <baseUrl> <handle>');
}
