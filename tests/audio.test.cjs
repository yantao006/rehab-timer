'use strict';
// Runs the shipped audio script with a scripted fetch and a fake decoder to check the loading rules:
// a stalled download fails instead of hanging, network trouble retries the same file, a compressed
// copy of the wrong length is rejected in favour of the WAV, the accepted file is kept on the device,
// and a voice pack picked by the user goes through the same checks.
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const source = [...html.matchAll(/<script id="rehab-audio">([\s\S]*?)<\/script>/g)][0][1];

function load({ fetch, lengths }) {
  class FakeContext {
    constructor() { this.sampleRate = 22050; }
    // The decoded length of a source is its byte length, so a test can pick it by choosing the payload size.
    decodeAudioData(data) { return Promise.resolve({ length: lengths ? lengths(data.byteLength) : data.byteLength }); }
  }
  const context = vm.createContext({ globalThis: null, fetch, OfflineAudioContext: FakeContext, Blob, URL, AbortController, setTimeout, clearTimeout, Promise, Math, Number, Error, Uint8Array, crypto: globalThis.crypto });
  context.globalThis = context;
  vm.runInContext(source, context);
  return context.RehabAudio;
}
const reply = (bytes, { chunks = 1 } = {}) => {
  const data = new Uint8Array(bytes);
  const size = Math.ceil(data.length / chunks);
  let at = 0;
  return { ok: true, status: 200, headers: { get: name => name === 'content-length' ? String(data.length) : null }, body: { getReader: () => ({ read: async () => at >= data.length ? { done: true } : { done: false, value: data.slice(at, (at += size)) } }) } };
};
// A request that never answers, but honours abort like the real fetch.
const stall = (url, init = {}) => new Promise((resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));

test('下载卡住时按停滞时间报错，而不是一直等；之后可以重试', async () => {
  let healthy = false;
  const audio = load({ fetch: (url, init) => healthy ? Promise.resolve(reply(1000)) : stall(url, init) });
  const started = Date.now();
  await assert.rejects(audio.load('voice.wav', { stallMs: 60, retryDelays: [] }), /aborted/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(audio.ready(), false);
  healthy = true;
  await audio.load('voice.wav', { stallMs: 60 });
  assert.equal(audio.ready(), true);
});

test('只要还有数据到达就不算卡住，并报告下载进度', async () => {
  const seen = [];
  const audio = load({ fetch: async () => reply(900, { chunks: 3 }) });
  await audio.load('voice.wav', { stallMs: 60, onProgress: (bytes, total) => seen.push([bytes, total]) });
  assert.deepEqual(seen, [[300, 900], [600, 900], [900, 900]]);
});

test('压缩副本解码长度对不上时改用 WAV；对得上就只下载压缩副本', async () => {
  const calls = [];
  const fetch = async url => { calls.push(url); return reply(url.endsWith('.m4a') ? 700 : 5000); };
  let audio = load({ fetch });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 5000 });
  assert.deepEqual(calls, ['voice.m4a', 'voice.wav'], '长度不符，退回 WAV');

  calls.length = 0;
  audio = load({ fetch });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 700 });
  assert.deepEqual(calls, ['voice.m4a'], '长度相符，不再下载 WAV');

  calls.length = 0;
  audio = load({ fetch });
  await assert.rejects(audio.load(['voice.m4a', 'voice.wav'], { samples: 99999 }), /length/);
  assert.deepEqual(calls, ['voice.m4a', 'voice.wav'], '两个来源都不合格才失败');
});

test('第一个来源下载失败时直接试下一个', async () => {
  const calls = [];
  const audio = load({ fetch: async url => { calls.push(url); return url.endsWith('.m4a') ? { ok: false, status: 404 } : reply(1000); } });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 1000 });
  assert.deepEqual(calls, ['voice.m4a', 'voice.wav']);
});

// A device store that remembers one version, like the IndexedDB one in the page.
function vault(initial) {
  let saved = initial || null;
  return { get: async version => saved && saved.version === version ? saved.bytes : null, put: async (version, bytes) => { saved = { version, bytes: bytes.slice(0) }; }, get saved() { return saved; } };
}
const sha = bytes => createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

test('网络短暂失败时自动重试同一个文件，不会马上静音，也不改下 WAV', async () => {
  const calls = [];
  let failures = 2;
  const audio = load({ fetch: async url => { calls.push(url); if (failures-- > 0) return offline(); return reply(700); } });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 700, retryDelays: [5, 5] });
  assert.deepEqual(calls, ['voice.m4a', 'voice.m4a', 'voice.m4a']);
  assert.equal(audio.ready(), true);
});

test('服务器暂时出错也重试；文件不存在则直接换下一个', async () => {
  let calls = [], first = true;
  let audio = load({ fetch: async url => { calls.push(url); if (first) { first = false; return { ok: false, status: 503 }; } return reply(700); } });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 700, retryDelays: [5] });
  assert.deepEqual(calls, ['voice.m4a', 'voice.m4a']);

  calls = [];
  audio = load({ fetch: async url => { calls.push(url); return url.endsWith('.m4a') ? { ok: false, status: 404 } : reply(700); } });
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 700, retryDelays: [5, 5] });
  assert.deepEqual(calls, ['voice.m4a', 'voice.wav']);
});

test('重试用完仍失败才报错，之后还能再试', async () => {
  let calls = 0, healthy = false;
  const audio = load({ fetch: async () => { calls++; return healthy ? reply(700) : offline(); } });
  await assert.rejects(audio.load(['voice.m4a', 'voice.wav'], { samples: 700, retryDelays: [5, 5] }), /Failed to fetch/);
  assert.equal(calls, 6, '每个文件三次');
  healthy = true;
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 700, retryDelays: [5, 5] });
  assert.equal(audio.ready(), true);
});

test('下载成功的文件按版本存在本机，下次打开不用联网', async () => {
  const device = vault();
  const files = { 'voice.m4a': sha(new Uint8Array(700)) };
  let audio = load({ fetch: async () => reply(700) });
  await audio.load(['voice.m4a'], { samples: 700, version: 'v1', files, vault: device });
  assert.equal(device.saved.version, 'v1');
  assert.equal(device.saved.bytes.byteLength, 700);

  audio = load({ fetch: offline });
  await audio.load(['voice.m4a'], { samples: 700, version: 'v1', files, vault: device });
  assert.equal(audio.ready(), true, '断网也能用本机副本');

  let fetched = 0;
  audio = load({ fetch: async () => { fetched++; return reply(900); } });
  await audio.load(['voice.m4a'], { samples: 900, version: 'v2', vault: device });
  assert.equal(fetched, 1, '版本变了就重新下载');
  assert.equal(device.saved.version, 'v2');
});

test('内容和当前版本对不上的下载不被采用', async () => {
  const calls = [];
  const audio = load({ fetch: async url => { calls.push(url); return reply(url.endsWith('.m4a') ? 700 : 800); } });
  const files = { 'voice.m4a': sha(new Uint8Array([1])), 'voice.wav': sha(new Uint8Array(800)) };
  await audio.load(['voice.m4a', 'voice.wav'], { samples: 800, files, retryDelays: [5] });
  assert.deepEqual(calls, ['voice.m4a', 'voice.wav']);
});

test('声音包：对的文件直接可用并存到本机，错的文件说明原因', async () => {
  const pack = new Uint8Array(700).fill(7).buffer;
  const files = { 'voice.m4a': sha(pack), 'voice.wav': sha(new Uint8Array(1)) };
  const device = vault();
  const audio = load({ fetch: offline });
  await assert.rejects(audio.importFile(new Uint8Array(700).buffer, { samples: 700, files, version: 'v1', vault: device }), error => error.code === 'mismatch');
  assert.equal(audio.ready(), false);
  await audio.importFile(pack, { samples: 700, files, version: 'v1', vault: device });
  assert.equal(audio.ready(), true);
  assert.equal(device.saved.version, 'v1');

  const strict = load({ fetch: offline, lengths: () => 700 + 2205 });
  await assert.rejects(strict.importFile(pack, { samples: 700, files, version: 'v1', vault: vault() }), error => error.code === 'length' && error.file === 'voice.m4a');
});

test('下载途中加载了声音包，下载停止并直接用声音包', async () => {
  const pack = new Uint8Array(700).buffer;
  let reads = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const body = { getReader: () => ({ read: async () => { reads++; if (reads > 1) await gate; return { done: false, value: new Uint8Array(100) }; } }) };
  const audio = load({ fetch: async () => ({ ok: true, status: 200, headers: { get: () => '5000' }, body }) });
  const downloading = audio.load(['voice.wav'], { samples: 700, vault: vault() });
  await new Promise(resolve => setTimeout(resolve, 5));
  await audio.importFile(pack, { samples: 700, vault: vault() });
  release();
  await downloading;
  assert.ok(reads <= 3, `reads ${reads}`);
  assert.equal(audio.ready(), true);
});
