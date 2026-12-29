'use strict';

/*
 * Radio — Firefox 扩展后台页（MV2 持久页）
 *
 * 播放：双 audio 元素。
 *   - audioMain：可接 WebAudio（真实频谱）。只在 CORS 探测通过（或走 MSE 的 HLS，
 *     MSE 数据不染源）时使用；接图后若播了被 CORS 污染的流会静音，
 *     所以非 CORS 电台绝不走它。
 *   - audioPlain：永不接 WebAudio，保证任何电台都出声。
 * 歌名：Icecast ICY — 带 Icy-MetaData 头的独立短连接，读第一个元数据块即断开，
 *   60s 刷新；暂停时不请求。仅对公网 http(s) 地址发起（防内网探测）。
 * 频谱：AnalyserNode 128ms 采样推送；暂停/停止/非 CORS 电台不发假数据。
 * Firefox 不会挂起正在播放音频的 background page，无需 offscreen。
 */

/* global Hls */

/* ---------- 元素 ---------- */

function createAudio() {
  const a = document.createElement('audio');
  a.preload = 'none';
  document.body.appendChild(a);
  return a;
}

const audioMain = createAudio();  // 可接 WebAudio
const audioPlain = createAudio(); // 永不接，兜底出声
let activeEl = audioPlain;        // 当前用于播放的元素

/* ---------- 状态 ---------- */

let current = null;           // 当前/上次播放的电台
let error = null;             // 最近一次错误信息
let song = null;              // ICY 当前歌名
let mode = null;              // 'native' | 'hls'
let analyserOn = false;       // 真实电平是否可用
let corsFallbackUsed = false; // 当前电台因 CORS 走了 plain 元素
let loadedOk = false;         // 当前这次加载是否已经成功出过声
let retried = false;          // 每次播放只自动重连一次

let retryTimer = null;
let hlsRetryTimer = null;
let hls = null;

/* ---------- 初始化 ---------- */

init();

async function init() {
  const { lastStation, volume } = await browser.storage.local.get({
    lastStation: null,
    volume: 0.8,
  });
  if (lastStation && lastStation.url) current = lastStation;
  setVolume(volume);
  bindAudioEvents(audioMain);
  bindAudioEvents(audioPlain);
  bindMediaSession();
  broadcast();
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.8;
  return Math.min(1, Math.max(0, n));
}

function setVolume(v) {
  const x = clampVolume(v);
  audioMain.volume = x;
  audioPlain.volume = x;
}

/* ---------- 音频事件（两个元素共用） ---------- */

function bindAudioEvents(a) {
  a.addEventListener('playing', () => {
    if (a !== activeEl) return;
    error = null;
    loadedOk = true;
    if (a === audioMain) ensureAnalyser();
    broadcast();
  });
  a.addEventListener('pause', () => {
    if (a === activeEl) broadcast();
  });
  a.addEventListener('waiting', () => {
    if (a === activeEl) broadcast(); // 缓冲中
  });
  a.addEventListener('error', () => {
    if (a === activeEl && (a.src || mode === 'hls')) onAudioError();
  });
  a.addEventListener('stalled', () => {
    if (a === activeEl && !a.paused && mode === 'native' && !retried) {
      reconnect('流中断，正在重连…');
    }
  });
}

function onAudioError() {
  if (!current) return;

  // 探测说 CORS 可以但仍加载失败（服务器行为不一致）→ 换 plain 元素兜底
  if (mode === 'native' && !loadedOk && !corsFallbackUsed && activeEl === audioMain) {
    corsFallbackUsed = true;
    switchToPlain(current);
    return;
  }

  // 原生解码不认识这个流：若它其实是 HLS（URL 不带 .m3u8），用 hls.js 再试一次
  if (!retried && mode === 'native' && activeEl.error &&
      activeEl.error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED &&
      window.Hls && Hls.isSupported()) {
    retried = true;
    error = '尝试以 HLS 模式播放…';
    broadcast();
    clearSrc(activeEl);
    activeEl = audioMain; // MSE 数据不染源
    startHls(current);
    playActive();
    return;
  }

  playing_failed(mode === 'hls' ? 'HLS 流不可用' : '无法连接电台流');
}

function playing_failed(msg) {
  if (retried) {
    error = msg.includes('重连') ? '重连失败' : msg;
    activeEl.pause();
    broadcast();
    return;
  }
  retried = true;
  error = '连接中断，正在重连…';
  broadcast();
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (!current) return;
    if (mode === 'hls') {
      teardownHls();
      startHls(current);
    } else {
      attemptLoad(current);
    }
    playActive(true);
  }, 4000);
}

function reconnect(msg) {
  if (retried) return;
  retried = true;
  error = msg;
  broadcast();
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (!current) return;
    if (mode === 'hls') {
      teardownHls();
      startHls(current);
    } else {
      attemptLoad(current);
    }
    playActive(true);
  }, 2000);
}

/* ---------- 播放 ---------- */

function isHlsUrl(u) {
  return /\.m3u8($|\?)/i.test(u);
}

async function playStation(station) {
  if (!station || !station.url) return state();
  clearTimeout(retryTimer);
  clearTimeout(hlsRetryTimer);
  retried = false;
  corsFallbackUsed = false;
  loadedOk = false;
  error = null;
  song = null;
  current = station;

  stopIcyLoop();
  teardownHls();
  clearSrc(audioMain);
  clearSrc(audioPlain);

  if (isHlsUrl(station.url) && window.Hls && Hls.isSupported()) {
    // MSE 数据不染源，永远可分析
    activeEl = audioMain;
    mode = 'hls';
    startHls(station);
    playActive();
  } else {
    mode = 'native';
    const corsOk = await probeCors(station.url);
    // 探测期间用户可能已停止/换台
    if (!current || current.url !== station.url) return state();
    if (corsOk) {
      activeEl = audioMain;
    } else {
      activeEl = audioPlain;
      corsFallbackUsed = true;
    }
    attemptLoad(station);
    playActive();
  }

  browser.storage.local.set({ lastStation: station });
  setMetadata();
  startIcyLoop(station);
  broadcast();
  return state();
}

function attemptLoad(station) {
  if (activeEl === audioMain) {
    audioMain.crossOrigin = 'anonymous';
  } else {
    audioPlain.removeAttribute('crossorigin');
  }
  loadedOk = false;
  activeEl.src = station.url;
}

function playActive(isRetry) {
  activeEl.play().catch((e) => {
    if (e && e.name === 'AbortError') return; // 换台/重载打断，忽略
    if (isRetry) {
      error = '重连失败';
    } else {
      error = '播放被浏览器拦截，请再点一次播放';
    }
    broadcast();
  });
}

function switchToPlain(station) {
  analyserOn = false;
  activeEl = audioPlain;
  clearSrc(audioMain);
  attemptLoad(station);
  playActive();
}

function clearSrc(a) {
  a.pause();
  a.removeAttribute('src');
  try { a.load(); } catch (e) { /* 空 src */ }
}

/* ---------- CORS 探测 ---------- */

const corsProbeCache = new Map(); // url -> bool（每 URL 一次会话内缓存）

async function probeCors(url) {
  if (corsProbeCache.has(url)) return corsProbeCache.get(url);
  let ok = false;
  try {
    // cors 模式：服务器不带 ACAO 直接 reject；头一到就 cancel，不吃音频字节
    const res = await fetch(url, {
      mode: 'cors',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    ok = res.ok;
    if (res.body) res.body.cancel().catch(() => {});
  } catch (e) {
    ok = false;
  }
  if (corsProbeCache.size > 200) corsProbeCache.clear();
  corsProbeCache.set(url, ok);
  return ok;
}

/* ---------- HLS ---------- */

function startHls(station) {
  mode = 'hls';
  if (!(window.Hls && Hls.isSupported())) {
    // 没有 MSE 就退回原生（旧浏览器场景，实际很难走到）
    mode = 'native';
    attemptLoad(station);
    return;
  }
  const inst = new Hls({ enableWorker: true });
  hls = inst;
  inst.on(Hls.Events.ERROR, (ev, data) => {
    if (!data || !data.fatal) return;
    if (hls !== inst) return; // 旧实例的迟到错误
    if (!retried) {
      retried = true;
      error = 'HLS 连接中断，正在重连…';
      broadcast();
      clearTimeout(hlsRetryTimer);
      hlsRetryTimer = setTimeout(() => {
        if (hls !== inst || !current) return;
        teardownHls();
        startHls(current);
        playActive(true);
      }, 3000);
    } else {
      error = 'HLS 流不可用';
      activeEl.pause();
      broadcast();
    }
  });
  inst.loadSource(station.url);
  inst.attachMedia(activeEl);
}

function teardownHls() {
  if (hls) {
    try { hls.destroy(); } catch (e) { /* 已销毁 */ }
    hls = null;
  }
  clearTimeout(hlsRetryTimer);
  if (mode === 'hls') mode = null;
}

/* ---------- 真实电平（AnalyserNode，只接 audioMain）---------- */

let audioCtx = null;
let analyser = null;
let levelsTimer = null;
let levelsDirty = true; // 上次采样后是否还需要发（暂停时只发一次清零）

function ensureAnalyser() {
  if (analyser || !window.AudioContext) return;
  if (audioCtx && audioCtx.state !== 'running') {
    audioCtx.resume().catch(() => {});
    return; // 等下一次 playing 事件再试；running 之前绝不接图（会静音）
  }
  try {
    audioCtx = audioCtx || new AudioContext();
    if (audioCtx.state !== 'running') return;
    const src = audioCtx.createMediaElementSource(audioMain);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64; // 32 bins
    analyser.smoothingTimeConstant = 0.75;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    analyserOn = true;
    levelsDirty = true;
    if (!levelsTimer) levelsTimer = setInterval(sampleLevels, 120);
    broadcast();
  } catch (e) {
    analyserOn = false;
  }
}

function sampleLevels() {
  const live = analyser && audioCtx.state === 'running' &&
    activeEl === audioMain && !activeEl.paused;
  if (!live) {
    if (!levelsDirty) return;
    levelsDirty = false;
    browser.runtime.sendMessage({ type: 'levels', levels: null }).catch(() => {});
    return;
  }
  const bins = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(bins);
  // 32 bins → 14 根条（线性合并）
  const BARS = 14;
  const levels = new Array(BARS);
  const per = bins.length / BARS;
  for (let b = 0; b < BARS; b++) {
    const start = Math.floor(b * per);
    const end = Math.max(start + 1, Math.floor((b + 1) * per));
    let sum = 0;
    for (let i = start; i < end; i++) sum += bins[i];
    levels[b] = Math.round(sum / (end - start));
  }
  levelsDirty = true;
  browser.runtime.sendMessage({ type: 'levels', levels }).catch(() => {});
}

/* ---------- ICY 歌名 ---------- */

let icyTimer = null;
let icyActive = false;
let icySeq = 0;      // 代次 token：stopIcyLoop 后旧 tick 的迟到结果一律丢弃
let icyAbort = null; // 在途探测的中止器
let icyFails = 0;    // 连续失败 2 次就停，等权限变化或换台再试

function isPublicHttpUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return false;
    const h = x.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
      const p = h.split('.').map(Number);
      if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
      if (p[0] === 169 && p[1] === 254) return false;
      if (p[0] === 192 && p[1] === 168) return false;
      if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    }
    if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8')) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function startIcyLoop(station) {
  stopIcyLoop();
  if (!station || !station.url) return;
  if (mode === 'hls') return; // HLS 的元数据在 EXT-X/ID3 里，暂不解析
  if (!isPublicHttpUrl(station.url)) return;
  icyActive = true;
  icyFails = 0;
  const seq = icySeq;
  icyAbort = new AbortController();
  const sig = icyAbort.signal;

  const tick = async () => {
    if (!icyActive || seq !== icySeq || !current || current.url !== station.url) return;
    if (activeEl.paused) return; // 暂停期间不发请求
    const title = await readFirstIcyTitle(station.url, sig);
    if (!icyActive || seq !== icySeq || !current || current.url !== station.url) return;
    if (title) {
      icyFails = 0;
      if (title !== song) {
        song = title;
        setMetadata();
        broadcast();
      }
    } else {
      icyFails++;
      if (icyFails >= 2) stopIcyLoop();
    }
  };
  tick();
  icyTimer = setInterval(tick, 60000);
}

function stopIcyLoop() {
  icyActive = false;
  icySeq++;
  if (icyAbort) {
    icyAbort.abort();
    icyAbort = null;
  }
  if (icyTimer) {
    clearInterval(icyTimer);
    icyTimer = null;
  }
}

/*
 * 独立短连接读 ICY：请求头 Icy-MetaData:1 → 服务器返回 icy-metaint，
 * 音频字节每 metaint 后跟 1 字节长度 n + n*16 字节元数据。
 * 拿到第一个元数据块就 abort，带宽代价约 metaint（通常 8~16KB）。
 */
async function readFirstIcyTitle(url, externalSignal) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  const timer = setTimeout(abort, 15000);
  if (externalSignal) {
    if (externalSignal.aborted) { clearTimeout(timer); return null; }
    externalSignal.addEventListener('abort', abort, { once: true });
  }
  try {
    const res = await fetch(url, {
      headers: { 'Icy-MetaData': '1' },
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok || !res.body) { abort(); return null; }
    const metaInt = parseInt(res.headers.get('icy-metaint') || '', 10);
    if (!metaInt || metaInt < 16 || metaInt > 131072) { abort(); return null; }

    const reader = res.body.getReader();
    let audioLeft = metaInt;
    let needLen = true;
    let metaLen = 0;
    let metaBuf = null;
    let metaOff = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) { abort(); return null; }
      let i = 0;
      while (i < value.length) {
        if (audioLeft > 0) {
          const step = Math.min(audioLeft, value.length - i);
          audioLeft -= step;
          i += step;
        } else if (needLen) {
          metaLen = value[i] * 16;
          i += 1;
          needLen = false;
          if (metaLen === 0) { // 这一轮没有元数据，继续攒音频字节
            audioLeft = metaInt;
            needLen = true;
          } else {
            metaBuf = new Uint8Array(metaLen);
            metaOff = 0;
          }
        } else {
          const step = Math.min(metaLen - metaOff, value.length - i);
          metaBuf.set(value.subarray(i, i + step), metaOff);
          metaOff += step;
          i += step;
          if (metaOff === metaLen) {
            abort();
            return parseIcyMeta(metaBuf);
          }
        }
      }
    }
  } catch (e) {
    return null; // CORS 拒绝 / 超时 / abort 都到这
  } finally {
    clearTimeout(timer);
  }
}

function parseIcyMeta(bytes) {
  let text;
  try {
    // 歌名多为 UTF-8；不是合法 UTF-8（老 Latin-1 台）再按字节拼
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    text = '';
    for (const b of bytes) text += String.fromCharCode(b);
  }
  text = text.replace(/\0+$/, '');
  const m = text.match(/StreamTitle='((?:\\.|[^'\\])*)'/);
  if (!m) return null;
  const t = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  try {
    return decodeURIComponent(t).trim() || null;
  } catch (e) {
    return t.trim() || null;
  }
}

/* ---------- Media Session ---------- */

function setMetadata() {
  if (!('mediaSession' in navigator)) return;
  if (!current) {
    navigator.mediaSession.metadata = null;
    return;
  }
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song || current.name,
    artist: song ? current.name : (current.tags || ''),
    album: current.country || '',
  });
}

function bindMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.setActionHandler('play', () => resumePlayback());
    navigator.mediaSession.setActionHandler('pause', () => activeEl.pause());
    navigator.mediaSession.setActionHandler('stop', () => stopPlayback());
  } catch (e) { /* 个别 action 不支持就算了 */ }
}

/* ---------- 状态与消息 ---------- */

function stopPlayback() {
  clearTimeout(retryTimer);
  clearTimeout(hlsRetryTimer);
  stopIcyLoop();
  teardownHls();
  clearSrc(audioMain);
  clearSrc(audioPlain);
  song = null;
  error = null;
  mode = null;
  loadedOk = false;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = null;
    try { navigator.mediaSession.playbackState = 'none'; } catch (e) { /* */ }
  }
  broadcast();
}

// 播放键/系统媒体键共用的恢复逻辑
function resumePlayback() {
  if (!current) return Promise.resolve(state());
  error = null;
  const dead = !activeEl.src || activeEl.error;
  if (activeEl.paused && dead) {
    // 冷恢复/失败恢复：走完整的新播放路径（重置 retried 等状态）
    return playStation(current);
  }
  if (activeEl.paused) {
    playActive();
    startIcyLoop(current);
  }
  return Promise.resolve(state());
}

function state() {
  return {
    playing: !!activeEl.src && !activeEl.paused && !activeEl.ended,
    buffering: !!activeEl.src && activeEl.readyState < 3 && !activeEl.paused,
    current,
    volume: activeEl.volume,
    error,
    song,
    mode,
    analyserOn: analyserOn && activeEl === audioMain,
  };
}

function broadcast() {
  // popup 可能没开，没监听者时这个 Promise 会 reject，吞掉即可
  browser.runtime.sendMessage({ type: 'changed', state: state() }).catch(() => {});
}

browser.runtime.onMessage.addListener((msg) => {
  switch (msg.type) {
    case 'play':
      return playStation(msg.station);
    case 'toggle':
      if (activeEl.src && !activeEl.paused) {
        activeEl.pause();
        return Promise.resolve(state());
      }
      return resumePlayback();
    case 'stop':
      stopPlayback();
      return Promise.resolve(state());
    case 'volume': {
      setVolume(msg.value);
      browser.storage.local.set({ volume: activeEl.volume });
      return Promise.resolve(state());
    }
    case 'icy-reset': // 用户刚授予/撤回可选权限
      if (current && current.url && (activeEl.src || mode === 'hls')) startIcyLoop(current);
      return Promise.resolve(state());
    case 'state':
      return Promise.resolve(state());
    default:
      return undefined;
  }
});
