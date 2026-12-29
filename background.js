'use strict';

/*
 * Radio — Firefox 扩展后台页（MV2 持久页）
 *
 * 播放：唯一 <audio> 住这里；本地 MP3/AAC 流直接播，.m3u8 走 hls.js(MSE)。
 * 波形：CORS 允许的电台用 AnalyserNode 取真实频谱；不允许的自动回退
 *       （去 crossOrigin 重试播放，popup 显示状态条而非电平）。
 * 歌名：Icecast ICY — 用带 Icy-MetaData 头的独立短连接读第一个元数据块即断开，
 *       每 60s 刷新。预设电台无需权限；任意电台需可选 <all_urls>（popup 里开）。
 * Firefox 不会挂起正在播放音频的 background page，无需 offscreen。
 */

/* global Hls */

const audio = document.createElement('audio');
audio.preload = 'none';
document.body.appendChild(audio);

let current = null;        // 当前/上次播放的电台
let error = null;          // 最近一次错误信息
let song = null;           // ICY 当前歌名
let mode = null;           // 'native' | 'hls'
let analyserOn = false;    // 真实电平是否可用（CORS 允许 + AudioContext 已跑）

let retryTimer = null;
let retried = false;          // 每次播放只自动重连一次
let corsFallbackUsed = false; // CORS 播放失败后已回退到无 CORS 模式

/* ---------- 初始化 ---------- */

init();

async function init() {
  const { lastStation, volume } = await browser.storage.local.get({
    lastStation: null,
    volume: 0.8,
  });
  if (lastStation && lastStation.url) current = lastStation;
  audio.volume = clampVolume(volume);
  bindAudioEvents();
  bindMediaSession();
  broadcast();
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0.8;
  return Math.min(1, Math.max(0, n));
}

/* ---------- 音频事件 ---------- */

function bindAudioEvents() {
  audio.addEventListener('playing', () => {
    error = null;
    ensureAnalyser();
    broadcast();
  });
  audio.addEventListener('pause', () => broadcast());
  audio.addEventListener('waiting', () => broadcast()); // 缓冲中
  audio.addEventListener('error', () => onAudioError());
  audio.addEventListener('stalled', () => {
    if (!audio.paused && mode === 'native' && !retried && !corsFallbackUsed) {
      reconnect('流中断，正在重连…');
    }
  });
}

function onAudioError() {
  if (!current) return;
  if (!audio.src && !hls) return;

  // 首选带 CORS 加载（为了真实波形）；服务器不允许 CORS 会在加载期报错。
  // 此时去掉 crossOrigin 重试一次——只是拿不到电平，播放不受影响。
  if (mode === 'native' && !corsFallbackUsed && audio.crossOrigin === 'anonymous') {
    corsFallbackUsed = true;
    analyserOn = false;
    attemptLoad(current, { cors: false });
    audio.play().catch(() => {});
    return;
  }

  // 原生解码不认识这个流：若它其实是 HLS（URL 不带 .m3u8），用 hls.js 再试一次
  if (!retried && mode === 'native' && audio.error &&
      audio.error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED &&
      window.Hls && Hls.isSupported()) {
    retried = true;
    error = '尝试以 HLS 模式播放…';
    broadcast();
    audio.removeAttribute('src');
    audio.load();
    startHls(current);
    return;
  }

  if (mode === 'hls') {
    playing_failed('HLS 流不可用');
    return;
  }
  playing_failed('无法连接电台流');
}

function playing_failed(msg) {
  if (retried) {
    error = msg.includes('重连') ? '重连失败' : msg;
    audio.pause();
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
      stopHls();
      startHls(current);
    } else {
      attemptLoad(current, { cors: audio.crossOrigin === 'anonymous' });
    }
    audio.play().catch(() => {
      error = '重连失败';
      broadcast();
    });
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
      stopHls();
      startHls(current);
    } else {
      attemptLoad(current, { cors: audio.crossOrigin === 'anonymous' });
    }
  }, 2000);
}

/* ---------- 播放 ---------- */

function isHlsUrl(u) {
  return /\.m3u8($|\?)/i.test(u);
}

function playStation(station) {
  clearTimeout(retryTimer);
  retried = false;
  corsFallbackUsed = false;
  error = null;
  song = null;
  current = station;

  stopHls();
  if (isHlsUrl(station.url) && window.Hls && Hls.isSupported()) {
    startHls(station);
  } else {
    attemptLoad(station, { cors: true });
  }
  audio.play().catch(() => {
    error = '播放被浏览器拦截，请再点一次播放';
    broadcast();
  });

  browser.storage.local.set({ lastStation: station });
  startIcyLoop(station);
  setMetadata();
  broadcast();
}

function attemptLoad(station, { cors }) {
  mode = 'native';
  if (cors) {
    audio.crossOrigin = 'anonymous';
  } else {
    audio.removeAttribute('crossorigin');
  }
  analyserOn = false; // 等 'playing' 事件里重建图
  audio.src = station.url;
}

/* ---------- HLS ---------- */

let hls = null;

function startHls(station) {
  mode = 'hls';
  if (!(window.Hls && Hls.isSupported())) {
    // 没有 MSE 就退回原生（旧浏览器场景，实际很难走到）
    attemptLoad(station, { cors: false });
    return;
  }
  hls = new Hls({ enableWorker: true });
  hls.on(Hls.Events.ERROR, (ev, data) => {
    if (data && data.fatal) {
      if (!retried) {
        retried = true;
        error = 'HLS 连接中断，正在重连…';
        broadcast();
        setTimeout(() => {
          if (hls) {
            stopHls();
            startHls(current || station);
            audio.play().catch(() => {});
          }
        }, 3000);
      } else {
        error = 'HLS 流不可用';
        broadcast();
      }
    }
  });
  hls.loadSource(station.url);
  hls.attachMedia(audio);
}

function stopHls() {
  if (hls) {
    try { hls.destroy(); } catch (e) { /* 已销毁 */ }
    hls = null;
  }
  if (mode === 'hls') {
    audio.removeAttribute('src');
    try { audio.load(); } catch (e) { /* 空 src */ }
  }
  mode = null;
}

/* ---------- 真实电平（AnalyserNode）---------- */

let audioCtx = null;
let analyser = null;
let levelsTimer = null;

function ensureAnalyser() {
  if (analyser || !window.AudioContext) return;
  try {
    audioCtx = audioCtx || new AudioContext();
    // MediaElementSource 一旦接入，声音只走 WebAudio——context 未运行会静音，
    // 所以必须确认 running 之后才接入。
    if (audioCtx.state !== 'running') {
      audioCtx.resume();
      if (audioCtx.state !== 'running') return;
    }
    const src = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64; // 32 bins
    analyser.smoothingTimeConstant = 0.75;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    analyserOn = true;
    levelsTimer = setInterval(sampleLevels, 120);
    broadcast();
  } catch (e) {
    analyserOn = false;
  }
}

function sampleLevels() {
  if (!analyser) return;
  if (audioCtx.state !== 'running') {
    audioCtx.resume().catch(() => {});
    return;
  }
  const bins = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(bins);
  // 32 bins → 14 根条（低频多分几组，简单线性合并）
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
  // popup 没开时发送会 reject，吞掉
  browser.runtime.sendMessage({ type: 'levels', levels }).catch(() => {});
}

/* ---------- ICY 歌名 ---------- */

let icyTimer = null;
let icyActive = false;
let icyFails = 0; // 连续失败 2 次就停，等权限变化或换台再试

function startIcyLoop(station) {
  stopIcyLoop();
  if (mode === 'hls') return; // HLS 的元数据在 EXT-X/ID3 里，v0.2 不解析
  icyActive = true;
  icyFails = 0;
  const tick = async () => {
    if (!icyActive || !current || current.url !== station.url || mode === 'hls') return;
    const title = await readFirstIcyTitle(station.url);
    if (!icyActive || !current || current.url !== station.url) return;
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
async function readFirstIcyTitle(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { 'Icy-MetaData': '1' },
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok || !res.body) return null;
    const metaInt = parseInt(res.headers.get('icy-metaint') || '', 10);
    if (!metaInt || metaInt < 16 || metaInt > 131072) return null;

    const reader = res.body.getReader();
    let audioLeft = metaInt;
    let needLen = true;
    let metaLen = 0;
    let metaBuf = null;
    let metaOff = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) return null;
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
            ctrl.abort();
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
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  s = s.replace(/\0+$/, '');
  const m = s.match(/StreamTitle='([^']*)'/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).trim() || null;
  } catch (e) {
    return m[1].trim() || null;
  }
}

/* ---------- Media Session ---------- */

function setMetadata() {
  if (!('mediaSession' in navigator) || !current) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song || current.name,
    artist: song ? current.name : (current.tags || ''),
    album: current.country || '',
  });
}

function bindMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.setActionHandler('play', () => audio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('stop', () => stopPlayback());
  } catch (e) { /* 个别 action 不支持就算了 */ }
}

/* ---------- 状态与消息 ---------- */

function stopPlayback() {
  clearTimeout(retryTimer);
  stopIcyLoop();
  stopHls();
  audio.pause();
  audio.removeAttribute('src');
  try { audio.load(); } catch (e) { /* 空 src */ }
  song = null;
  error = null;
  mode = null;
  broadcast();
}

function state() {
  return {
    playing: !!audio.src && !audio.paused && !audio.ended,
    buffering: !!audio.src && audio.readyState < 3 && !audio.paused,
    current,
    volume: audio.volume,
    error,
    song,
    mode,
    analyserOn,
  };
}

function broadcast() {
  // popup 可能没开，没监听者时这个 Promise 会 reject，吞掉即可
  browser.runtime.sendMessage({ type: 'changed', state: state() }).catch(() => {});
}

browser.runtime.onMessage.addListener((msg) => {
  switch (msg.type) {
    case 'play':
      playStation(msg.station);
      return Promise.resolve(state());
    case 'toggle':
      if (!audio.paused) {
        audio.pause();
      } else {
        error = null;
        if (!audio.src && current) {
          // 冷恢复：按上次模式重建
          if (isHlsUrl(current.url) && window.Hls && Hls.isSupported()) {
            startHls(current);
          } else {
            attemptLoad(current, { cors: !corsFallbackUsed });
          }
        }
        audio.play().catch(() => {
          error = '播放失败：流不可用';
          broadcast();
        });
        startIcyLoop(current);
      }
      return Promise.resolve(state());
    case 'stop':
      stopPlayback();
      return Promise.resolve(state());
    case 'volume': {
      audio.volume = clampVolume(msg.value);
      browser.storage.local.set({ volume: audio.volume });
      return Promise.resolve(state());
    }
    case 'icy-reset': // 用户刚授予/撤回可选权限
      icyFails = 0;
      if (current && current.url && (audio.src || mode === 'hls')) startIcyLoop(current);
      return Promise.resolve(state());
    case 'state':
      return Promise.resolve(state());
    default:
      return undefined;
  }
});
