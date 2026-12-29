'use strict';

/*
 * Radio — Firefox 扩展后台页（MV2 持久页）
 * 唯一的 <audio> 元素住在这里：popup 关掉音乐也不断。
 * Firefox 对正在播放音频的 background page 不会挂起，无需 offscreen。
 */

const audio = document.createElement('audio');
audio.preload = 'none';
document.body.appendChild(audio);

let current = null;        // 当前/上次播放的电台
let error = null;          // 最近一次错误信息
let retryTimer = null;
let retried = false;       // 每个电台只自动重连一次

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

function bindAudioEvents() {
  audio.addEventListener('playing', () => {
    error = null;
    broadcast();
  });
  audio.addEventListener('pause', () => broadcast());
  audio.addEventListener('waiting', () => broadcast()); // 缓冲中
  audio.addEventListener('error', () => {
    if (!audio.src || !current) return;
    playing_failed('无法连接电台流');
  });
  audio.addEventListener('stalled', () => {
    if (!audio.paused && !retried) playing_failed('流中断，正在重连…');
  });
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
    audio.src = current.url;
    audio.play().catch(() => {
      error = '重连失败';
      broadcast();
    });
  }, 4000);
}

function setMetadata() {
  if (!('mediaSession' in navigator) || !current) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: current.name,
    artist: current.tags || '',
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

function playStation(station) {
  clearTimeout(retryTimer);
  retried = false;
  error = null;
  current = station;
  audio.src = station.url;
  setMetadata();
  audio.play().catch((e) => {
    error = '播放被浏览器拦截，请再点一次播放';
    broadcast();
  });
  browser.storage.local.set({ lastStation: station });
}

function stopPlayback() {
  clearTimeout(retryTimer);
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  error = null;
  broadcast();
}

function state() {
  return {
    playing: !!audio.src && !audio.paused && !audio.ended,
    buffering: !!audio.src && audio.readyState < 3 && !audio.paused,
    current,
    volume: audio.volume,
    error,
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
        if (!audio.src && current) audio.src = current.url;
        error = null;
        audio.play().catch(() => {
          error = '播放失败：流不可用';
          broadcast();
        });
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
    case 'state':
      return Promise.resolve(state());
    default:
      return undefined;
  }
});
