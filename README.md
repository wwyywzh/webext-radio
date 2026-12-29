# Radio（Firefox 网络收音机扩展）

一个独立于任何应用的网络收音机 Firefox 扩展：Radio Browser 在线搜索、预设电台、固定收藏、后台持续播放。灵感来自 Hermes Desktop 的内置 Radio 插件，但完全脱离 Hermes 使用。

## 功能

- **后台播放**：唯一的 `<audio>` 住在持久 background 页里，关掉 popup 音乐不断；Firefox 不会挂起正在放音频的 background 页
- **预设电台**：Nightride FM、Radio Paradise（主频道/Mellow）、SomaFM Groove Salad / Drone Zone，全部 HTTPS 直流（无 HLS 依赖）
- **在线搜索**：[Radio Browser](https://www.radio-browser.info) 公开 API，按票数排序，三个官方镜像自动回退
- **固定收藏**：☆ 一键置顶，存本地 `storage.local`（最多 50 个）
- **系统媒体键**：Media Session API，键盘播放/暂停/停止、Windows 系统媒体弹窗直接可用
- **断流自动重连**：流中断/失败自动重试一次，状态在 popup 里如实显示
- **记住上次**：上次播放的电台和音量，重新打开后停留（不自动出声）

## 隐私

- 搜索词只发给 Radio Browser 镜像；音频直连电台广播服务器
- 无账号、无遥测、无分析；本地只存固定电台、音量、上次电台
- 网络流量遵循 Firefox 自身的代理设置（含 PAC / SOCKS）

## 安装

### 方式一：临时加载（开发/试用）

1. Firefox 打开 `about:debugging#/runtime/this-firefox`
2. 「临时载入附加组件」→ 选本仓库的 `manifest.json`
3. 工具栏出现 Radio 图标（可右键固定到菜单栏）

注意：临时加载重启 Firefox 后失效。

### 方式二：AMO 自助签名（永久使用，无需上架）

```sh
npm install -g web-ext   # 或使用 npx
# 在 addons.mozilla.org 注册 → 拿 API key（https://addons.mozilla.org/developers/）
web-ext sign --api-key=你的KEY --api-secret=你的SECRET --channel=unlisted
```

签名产物在 `./web-ext-artifacts/*.xpi`，双击安装进 Firefox，永久生效。

## 开发

```sh
web-ext run              # 用临时 profile 启动带插件的 Firefox
web-ext lint             # 附加组件规范检查
```

## 结构

```
manifest.json     MV2 清单（Firefox 115+）
background.js     持久后台页：<audio> 播放、Media Session、自动重连
popup/            工具栏弹出：搜索、电台列表、固定、音量、播放控制
icons/            图标
```

## 已知边界（v0.1）

- 不支持 HLS（.m3u8）流；搜索结果里这类电台会播放失败，后续可加 hls.js
- 不解析 ICY 元数据（当前歌名），只显示电台信息
- 波形为播放状态指示条，非真实电平表

## License

MIT
