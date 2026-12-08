/* Browser audio: decode the voice sprite once, render each track offline into one continuous WAV,
   and hand it to the single retained <audio> element. Speech, tones and the timing clock share it. */
globalThis.RehabAudio = (() => {
  "use strict";
  const RATE = 22050;
  const Offline = () => globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  let sprite = null, loading = null;

  // Some browsers never settle a decode or render they cannot finish; a deadline turns that into an error.
  const within = (promise, ms, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
  const supported = () => Boolean(Offline() && globalThis.Blob && globalThis.URL?.createObjectURL);

  function decode(data) {
    const Context = Offline();
    const context = new Context(1, RATE, RATE);
    return new Promise((resolve, reject) => {
      // Older WebKit only supports the callback form; newer engines return a promise too.
      const result = context.decodeAudioData(data, resolve, reject);
      if (result && typeof result.then === "function") result.then(resolve, reject);
    });
  }
  async function loadBuffer(data) { sprite = await within(decode(data), 30000, "decode"); return sprite; }
  const coded = (message, props) => Object.assign(new Error(message), props);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  // The accepted voice file stays on the device, one version at a time, so it is downloaded once.
  const deviceVault = (() => {
    const STORE = "files", KEY = "voice";
    let opened = null;
    const open = () => opened || (opened = new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open("rehab-voice", 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { opened = null; throw error; }));
    const run = (mode, act) => within(open().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode), request = act(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    })), 5000, "storage");
    return {
      get: async version => { const saved = await run("readonly", store => store.get(KEY)); return saved && saved.version === version ? saved.bytes : null; },
      put: (version, bytes) => run("readwrite", store => store.put({ version, bytes }, KEY))
    };
  })();

  // Download with a stall timer: a slow connection may keep going, but one that stops delivering
  // bytes for `stallMs` fails instead of waiting forever. Network trouble is marked transient so the
  // same file is fetched again; a missing file is not. `stop()` ends a download nobody needs anymore.
  async function download(url, { stallMs = 10000, onProgress } = {}, stop = () => false) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    const arm = () => { clearTimeout(timer); if (controller) timer = setTimeout(() => controller.abort(), stallMs); };
    arm();
    let response;
    try {
      try { response = await fetch(url, { signal: controller?.signal }); } catch (error) { throw coded(error?.message || "network", { transient: true }); }
      if (!response.ok) throw coded(`voice ${response.status}`, { transient: response.status >= 500 || response.status === 408 || response.status === 429 });
      try {
        const total = Number(response.headers.get("content-length")) || 0;
        if (!response.body?.getReader) return await response.arrayBuffer();
        const reader = response.body.getReader(), chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (stop()) { controller?.abort(); throw coded("superseded", { superseded: true }); }
          chunks.push(value); received += value.length; arm();
          onProgress?.(received, total);
        }
        const bytes = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        return bytes.buffer;
      } catch (error) { throw error?.superseded ? error : coded(error?.message || "network", { transient: true }); }
    } finally { clearTimeout(timer); }
  }

  const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, "0")).join("");
  // A file is used only when it is byte-for-byte one of the shipped voice files (when the browser can
  // hash) and this browser decodes it to the expected length, so the clip offsets always line up.
  async function accept(bytes, { files, samples } = {}) {
    let file = null;
    const known = files ? Object.entries(files) : [];
    if (known.length && globalThis.crypto?.subtle?.digest) {
      const digest = hex(await globalThis.crypto.subtle.digest("SHA-256", bytes));
      file = (known.find(([, sha]) => sha === digest) || [])[0];
      if (!file) throw coded("not this voice", { code: "mismatch" });
    }
    let buffer;
    try { buffer = await within(decode(bytes.slice(0)), 30000, "decode"); } catch (error) { throw coded(error?.message || "decode", { code: "decode", file }); }
    if (samples && Math.abs(buffer.length - samples) > RATE * 0.02) throw coded("voice length mismatch", { code: "length", file });
    return buffer;
  }
  const keep = (options, bytes) => (options.vault || deviceVault).put(options.version, bytes).catch(() => {});

  // The saved copy is used first. Then `urls` are tried in order (a small compressed copy, then the
  // WAV): network trouble retries the same file after `retryDelays`, while a file that is missing or
  // decodes wrongly moves on to the next one.
  function load(urls, options = {}) {
    if (sprite) return Promise.resolve(sprite);
    if (!loading) {
      loading = (async () => {
        const saved = await (options.vault || deviceVault).get(options.version).catch(() => null);
        if (saved) { try { sprite = await accept(saved, options); return sprite; } catch {} }
        const delays = options.retryDelays || [1000, 3000];
        let failure = new Error("no voice source");
        for (const url of [].concat(urls)) {
          for (let attempt = 0; ; attempt++) {
            if (sprite) return sprite;
            try {
              const bytes = await download(url, options, () => Boolean(sprite));
              const buffer = await accept(bytes, options);
              if (!sprite) { sprite = buffer; await keep(options, bytes); }
              return sprite;
            } catch (error) {
              if (sprite) return sprite;
              failure = error;
              if (!error.transient || attempt >= delays.length) break;
              await wait(delays[attempt]);
            }
          }
        }
        throw failure;
      })().catch(error => { loading = null; throw error; });
    }
    return loading;
  }
  // A voice pack the user picked from their files: the same checks as a download, then kept the same way.
  async function importFile(bytes, options = {}) {
    sprite = await accept(bytes, options);
    await keep(options, bytes);
    return sprite;
  }
  const ready = () => Boolean(sprite);

  const TONES = Object.freeze({
    rise: [[660, 0, 0.17], [990, 0.14, 0.26]],
    fall: [[784, 0, 0.17], [523, 0.14, 0.3]],
    tick: [[1480, 0, 0.055, "triangle", 0.3]],
    chime: [[523, 0, 0.55], [659, 0.12, 0.55], [784, 0.24, 0.5]]
  });
  function note(context, out, frequency, at, duration, type = "sine", gain = 0.3) {
    const oscillator = context.createOscillator(), envelope = context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, at);
    envelope.gain.setValueAtTime(0.0001, at);
    envelope.gain.exponentialRampToValueAtTime(gain, at + 0.012);
    envelope.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    oscillator.connect(envelope); envelope.connect(out);
    oscillator.start(at); oscillator.stop(at + duration + 0.02);
  }
  function startRendering(context) {
    return new Promise((resolve, reject) => {
      context.oncomplete = event => resolve(event.renderedBuffer);
      try {
        const result = context.startRendering();
        if (result && typeof result.then === "function") result.then(resolve, reject);
      } catch (error) { reject(error); }
    });
  }
  function encodeWav(buffer) {
    const samples = buffer.getChannelData(0), length = samples.length;
    const header = new DataView(new ArrayBuffer(44));
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) header.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, "RIFF"); header.setUint32(4, 36 + length * 2, true); text(8, "WAVE");
    text(12, "fmt "); header.setUint32(16, 16, true); header.setUint16(20, 1, true); header.setUint16(22, 1, true);
    header.setUint32(24, buffer.sampleRate, true); header.setUint32(28, buffer.sampleRate * 2, true);
    header.setUint16(32, 2, true); header.setUint16(34, 16, true);
    text(36, "data"); header.setUint32(40, length * 2, true);
    // Samples go in as little-endian Int16 (every target platform is little-endian); the Blob joins the
    // two parts without a second full-size copy, which matters for tracks of many minutes.
    const pcm = new Int16Array(length);
    for (let i = 0; i < length; i++) { const s = Math.max(-1, Math.min(1, samples[i])); pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
    return new Blob([header.buffer, pcm.buffer], { type: "audio/wav" });
  }
  // Render a track descriptor from RehabCore into a playable blob URL.
  async function render(track, clips) {
    if (!sprite) throw new Error("voice not loaded");
    const Context = Offline();
    const context = new Context(1, Math.ceil((track.duration + 0.1) * RATE), RATE);
    const out = context.createGain();
    out.connect(context.destination);
    for (const event of track.events) {
      if (event.voice) {
        const clip = clips[event.voice];
        if (!clip) continue;
        const source = context.createBufferSource();
        source.buffer = sprite; source.connect(out);
        source.start(Math.max(0, event.at), clip[0] / 1000, clip[1] / 1000);
      } else {
        for (const [frequency, offset, duration, type, gain] of TONES[event.tone] || []) note(context, out, frequency, Math.max(0, event.at + offset), duration, type, gain);
      }
    }
    const rendered = await within(startRendering(context), 60000, "render");
    const blob = encodeWav(rendered);
    return { url: URL.createObjectURL(blob), duration: rendered.length / RATE, bytes: blob.size };
  }
  return Object.freeze({ RATE, supported, load, importFile, loadBuffer, ready, render, encodeWav });
})();
