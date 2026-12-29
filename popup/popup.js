'use strict';

/* Radio popup：预设 + 固定电台 + Radio Browser 搜索 + 频谱/歌名显示 */

const PRESETS = [
  {
    id: 'nightride',
    name: 'Nightride FM',
    url: 'https://stream.nightride.fm/nightride.mp3',
    codec: 'MP3', bitrate: 128, country: 'Synthwave',
    homepage: 'https://nightride.fm',
  },
  {
    id: 'rp-main',
    name: 'Radio Paradise',
    url: 'https://stream.radioparadise.com/mp3-128',
    codec: 'MP3', bitrate: 128, country: 'Eclectic Rock',
    homepage: 'https://radioparadise.com',
  },
  {
    id: 'rp-mellow',
    name: 'Radio Paradise Mellow',
    url: 'https://stream.radioparadise.com/mellow-128',
    codec: 'MP3', bitrate: 128, country: 'Mellow Mix',
    homepage: 'https://radioparadise.com',
  },
  {
    id: 'soma-groovesalad',
    name: 'SomaFM Groove Salad',
    url: 'https://ice1.somafm.com/groovesalad-128-mp3',
    codec: 'MP3', bitrate: 128, country: 'Downtempo',
    homepage: 'https://somafm.com/groovesalad/',
  },
  {
    id: 'soma-dronezone',
    name: 'SomaFM Drone Zone',
    url: 'https://ice1.somafm.com/dronezone-128-mp3',
    codec: 'MP3', bitrate: 128, country: 'Ambient',
    homepage: 'https://somafm.com/dronezone/',
  },
];

// Radio Browser 官方镜像，按序回退
const MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://nl1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];

const $ = (sel) => document.querySelector(sel);
const el = {
  now: $('#now'),
  npName: $('#np-name'),
  npSong: $('#np-song'),
  npSub: $('#np-sub'),
  npError: $('#np-error'),
  wave: $('#wave'),
  eq: $('#eq'),
  btnToggle: $('#btn-toggle'),
  btnStop: $('#btn-stop'),
  volume: $('#volume'),
  q: $('#q'),
  btnClear: $('#btn-clear'),
  listTitle: $('#list-title'),
  stations: $('#stations'),
  status: $('#status'),
  btnPerm: $('#btn-perm'),
};

let pins = [];          // storage.local.pins
let query = '';
let searchSeq = 0;
let lastState = null;

// 频谱
let levels = null;      // 最近一次电平数组
let lastLevelsAt = 0;   // 收到电平的时间；>600ms 没有就回退到状态条
const waveCtx = el.wave.getContext('2d');

init();

async function init() {
  const store = await browser.storage.local.get({ pins: [] });
  pins = store.pins;
  const st = await send({ type: 'state' });
  lastState = st;
  render(st);
  bindEvents();
  await renderPerm();
}

function send(msg) {
  return browser.runtime.sendMessage(msg);
}

function bindEvents() {
  el.btnToggle.addEventListener('click', async () => {
    render(await send({ type: 'toggle' }));
  });
  el.btnStop.addEventListener('click', async () => {
    render(await send({ type: 'stop' }));
  });
  el.volume.addEventListener('input', async () => {
    render(await send({ type: 'volume', value: el.volume.value / 100 }));
  });

  let timer = null;
  el.q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      query = el.q.value.trim();
      el.btnClear.classList.toggle('hidden', !query);
      if (query.length >= 2) {
        doSearch(query);
      } else {
        render(lastState);
      }
    }, 350);
  });
  el.btnClear.addEventListener('click', () => {
    el.q.value = '';
    query = '';
    el.btnClear.classList.add('hidden');
    render(lastState);
    el.q.focus();
  });

  // 后台推送
  browser.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'changed') {
      render(msg.state);
    } else if (msg.type === 'levels') {
      levels = msg.levels;
      lastLevelsAt = Date.now();
      drawWave();
    }
  });

  el.btnPerm.addEventListener('click', togglePerm);
}

/* ---------- 频谱 ---------- */

function drawWave() {
  // 电平断供超过 600ms → 不可用，回退状态条
  const fresh = Date.now() - lastLevelsAt < 600 && levels;
  el.wave.classList.toggle('hidden', !fresh);
  el.eq.classList.toggle('hidden', fresh);
  if (!fresh) return;

  const w = el.wave.width;
  const h = el.wave.height;
  waveCtx.clearRect(0, 0, w, h);
  const n = levels.length;
  const gap = 2;
  const bw = (w - gap * (n - 1)) / n;
  waveCtx.fillStyle = cssVar('--accent');
  for (let i = 0; i < n; i++) {
    const v = Math.max(2, Math.round((levels[i] / 255) * h));
    const x = i * (bw + gap);
    waveCtx.fillRect(x, h - v, bw, v);
  }
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/* ---------- 可选权限（全站歌名获取） ---------- */

function hasAllUrls() {
  return browser.permissions.contains({ origins: ['<all_urls>'] });
}

async function renderPerm() {
  const granted = await hasAllUrls();
  el.btnPerm.classList.toggle('granted', granted);
  el.btnPerm.textContent = granted
    ? '♪ 歌名显示：全站可用（点击撤回权限）'
    : '♪ 歌名显示：预设电台可用 · 点击启用全站（可选权限）';
}

async function togglePerm() {
  const granted = await hasAllUrls();
  try {
    if (granted) {
      await browser.permissions.remove({ origins: ['<all_urls>'] });
    } else {
      const ok = await browser.permissions.request({ origins: ['<all_urls>'] });
      if (!ok) return;
    }
  } catch (e) {
    return; // 用户在弹出的确认框里取消
  }
  await renderPerm();
  render(await send({ type: 'icy-reset' }));
}

/* ---------- 搜索 ---------- */

async function doSearch(q) {
  const seq = ++searchSeq;
  showStatus('搜索中…');
  try {
    const results = await apiSearch(q);
    if (seq !== searchSeq) return; // 已被更新的搜索覆盖
    if (query !== q) return;
    if (!results.length) {
      showStatus('没有找到电台');
      return;
    }
    hideStatus();
    el.listTitle.textContent = `搜索结果（${results.length}）`;
    renderList(results);
  } catch (e) {
    if (seq !== searchSeq) return;
    showStatus('Radio Browser 不可达，请检查网络/代理');
  }
}

async function apiSearch(q) {
  const path =
    `/json/stations/search?name=${encodeURIComponent(q)}` +
    `&limit=25&hidebroken=true&order=votes&reverse=true`;
  for (const base of MIRRORS) {
    try {
      const r = await fetch(base + path, { headers: { Accept: 'application/json' } });
      if (!r.ok) continue;
      const data = await r.json();
      return data.map(normalizeStation).filter((s) => s.url);
    } catch (e) {
      // 换下一个镜像
    }
  }
  throw new Error('all mirrors failed');
}

function normalizeStation(s) {
  return {
    id: s.stationuuid,
    name: (s.name || '').trim() || '未命名电台',
    url: s.url_resolved || s.url,
    codec: s.codec || '',
    bitrate: s.bitrate || 0,
    country: s.country || '',
    tags: (s.tags || '').split(',').slice(0, 2).join(' · '),
    homepage: s.homepage || '',
  };
}

/* ---------- 列表渲染 ---------- */

function render(st) {
  lastState = st;

  // now playing
  if (st.current) {
    el.now.classList.remove('hidden');
    el.npName.textContent = st.current.name;
    const songText = st.mode === 'hls' ? null : st.song;
    el.npSong.classList.toggle('hidden', !songText);
    el.npSong.textContent = songText || '';
    const bits = [st.current.codec, st.current.bitrate ? `${st.current.bitrate}k` : '', st.current.country]
      .filter(Boolean);
    if (st.mode === 'hls') bits.push('HLS');
    el.npSub.textContent = bits.join(' · ');
    el.npError.classList.toggle('hidden', !st.error);
    el.npError.textContent = st.error || '';
    const on = st.playing || st.buffering;
    el.eq.classList.toggle('on', on);
    if (!on) {
      // 停了就回退到静态指示，清掉画布
      lastLevelsAt = 0;
    }
    drawWave();
    el.btnToggle.textContent = st.playing ? '❚❚' : '▶';
    el.volume.value = Math.round(st.volume * 100);
  } else {
    el.now.classList.add('hidden');
  }

  // list
  if (query.length >= 2) return; // 搜索结果已在渲染中
  hideStatus();
  const items = [...pins, ...PRESETS.filter((p) => !pins.some((pin) => pin.url === p.url))];
  el.listTitle.textContent = items.length ? `电台（${items.length}）` : '';
  renderList(items);
}

function renderList(stations) {
  const cur = lastState && lastState.current;
  el.stations.textContent = '';
  for (const s of stations) {
    const li = document.createElement('li');
    if (cur && cur.url === s.url) li.classList.add('active');

    const main = document.createElement('div');
    main.className = 'st-main';
    const name = document.createElement('div');
    name.className = 'st-name';
    name.textContent = s.name;
    const meta = document.createElement('div');
    meta.className = 'st-meta';
    meta.textContent =
      [s.codec, s.bitrate ? `${s.bitrate}k` : '', s.country || s.tags]
        .filter(Boolean).join(' · ') || ' ';
    main.append(name, meta);

    const pin = document.createElement('button');
    pin.className = 'st-pin' + (isPinned(s) ? ' pinned' : '');
    pin.textContent = isPinned(s) ? '★' : '☆';
    pin.title = isPinned(s) ? '取消固定' : '固定到列表顶部';
    pin.addEventListener('click', (ev) => {
      ev.stopPropagation();
      togglePin(s);
    });

    li.append(main, pin);
    li.addEventListener('click', async () => {
      render(await send({ type: 'play', station: s }));
    });
    el.stations.appendChild(li);
  }
}

function isPinned(s) {
  return pins.some((p) => p.url === s.url);
}

async function togglePin(s) {
  if (isPinned(s)) {
    pins = pins.filter((p) => p.url !== s.url);
  } else {
    pins.unshift(s);
    if (pins.length > 50) pins = pins.slice(0, 50);
  }
  await browser.storage.local.set({ pins });
  render(lastState);
}

/* ---------- 状态提示 ---------- */

function showStatus(text) {
  el.status.textContent = text;
  el.status.classList.remove('hidden');
  el.stations.textContent = '';
  el.listTitle.textContent = '';
}

function hideStatus() {
  el.status.classList.add('hidden');
}
