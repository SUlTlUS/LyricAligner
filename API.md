# LyricAligner API 文档

本文档面向需要与 **LyricAligner** 集成的第三方 BetterNCM 插件开发者，涵盖：
1. 全局 JS Bridge API（`window.rnpLyricAlignerBridge`）
2. 自定义 DOM 事件（`lyricaligner:*`）
3. 通用模式（API 拦截）数据结构与 `amllRaw` 双版本协议
4. 本地对齐服务端 HTTP API（默认 `http://127.0.0.1:19764`）

---

## 1. 概览与版本契约

LyricAligner 加载完成后会在全局挂载 `window.rnpLyricAlignerBridge`，并派发 `lyricaligner:ready` 事件。

- `version`：插件语义版本号（当前 `0.4.3`）
- `apiVersion`：协议主版本号（当前 `1`）
- `minServerVersion`：兼容的最低本地服务端版本

```js
function whenLyricAlignerReady(cb) {
	if (window.rnpLyricAlignerBridge) {
		cb(window.rnpLyricAlignerBridge);
		return;
	}
	document.addEventListener('lyricaligner:ready', () => {
		if (window.rnpLyricAlignerBridge) cb(window.rnpLyricAlignerBridge);
	}, { once: true });
}
```

---

## 2. 自定义事件（Custom Events）

所有事件均使用 `new CustomEvent(name, { detail, bubbles: true })` 在 `document` 上派发（无 `document` 时回退到 `window`）。监听 `document` 或 `window` 均可收到。

所有事件的 `detail` 都会携带公共字段：

```ts
interface BaseEventDetail {
	version: string;     // 插件版本号，如 "0.4.3"
	apiVersion: number;  // API 主版本，当前为 1
	timestamp: number;   // Date.now() 毫秒时间戳
}
```

> 兼容性说明：切换影响歌词结果的配置或清空缓存时，插件仍会继续派发历史事件 `rnp-lyric-format-changed`；新接入插件请优先监听下述 `lyricaligner:*` 标准事件。

### 2.1 `lyricaligner:ready`

插件初始化完成且 `window.rnpLyricAlignerBridge` 可用时触发。

```ts
interface ReadyEventDetail extends BaseEventDetail {
	config: PublicConfig;
}
```

### 2.2 `lyricaligner:config-changed`

用户在设置面板或通过 Bridge API 修改配置时触发。

```ts
interface ConfigChangedDetail extends BaseEventDetail {
	key:
		| 'enabled'
		| 'interceptApi'
		| 'autoBestLyrics'
		| 'enSyllables'
		| 'bestMatchPriority'
		| 'priorityOrder'
		| 'prealignNext'
		| 'endpoint';
	value: boolean | string | string[];
	shouldReloadLyrics: boolean; // 为 true 时建议清空自身歌词缓存并重拉当前歌曲
	config: PublicConfig;
}
```

`PublicConfig` 结构：

```ts
interface PublicConfig {
	enabled: boolean;
	interceptApi: boolean;
	autoBestLyrics: boolean;
	enSyllables: boolean;
	bestMatchPriority: 'official' | 'amll' | 'qq' | 'kugou';
	priorityOrder: string[];
	amllEnabled: boolean;
	crossPlatformEnabled: boolean;
	prealignNext: boolean;
	endpoint: string;
}
```

**第三方歌词插件接入示例（响应配置切换实时刷新）：**

```js
document.addEventListener('lyricaligner:config-changed', (event) => {
	const { key, shouldReloadLyrics } = event.detail || {};
	if (!shouldReloadLyrics) return;
	// 1. 清空本插件的内存歌词缓存（避免重新命中旧结果）
	myLyricCache.clear();
	// 2. 重新请求当前播放歌曲的歌词接口
	reloadCurrentTrackLyrics();
});
```

### 2.3 `lyricaligner:cache-cleared`

本地缓存被清理（手动清除旧版缓存、清空全部缓存、或服务端控制台反向删除同步）时触发。

```ts
interface CacheClearedDetail extends BaseEventDetail {
	scope: 'all' | 'legacy' | 'keys';
	removed?: number;            // scope === 'legacy' 时提供
	keys?: string[];             // scope === 'keys' 时提供
	shouldReloadLyrics: boolean; // 固定为 true
}
```

### 2.4 `lyricaligner:lyrics-updated`

`alignLyrics()` 产生新歌词结果时（包括 AMLLDB、QQ QRC、酷狗 KRC、纯前端音素预测、本地模型渐进/最终对齐）触发。

```ts
interface LyricsUpdatedDetail extends BaseEventDetail {
	songId: string;
	source: LyricSource | null;
	payload: AlignedLyricPayload;
}
```

---

## 3. 通用模式（API 拦截）数据结构

当用户开启 **「启用 LyricAligner」** 与 **「拦截网易云底层歌词 API（通用模式）」** 后，插件会拦截 `window.fetch` 与 `XMLHttpRequest` 对以下路由的响应：

- `/api/song/lyric`、`/api/song/lyric/v1`（含 `/eapi/`、`/weapi/` 前缀）
- `/api/cloud/lyric/get`

> 注意：对于 `XMLHttpRequest`，由于 `responseText` / `response` 读取是同步的，拦截器只会同步应用已命中的内存缓存候选，并在后台预热未缓存源；`fetch` 则会并发检索并支持偏好源高置信度早停。

### 3.1 注入后的标准字段

```ts
interface LyricPayload {
	yrc?: { version?: number; lyric: string };     // 逐字歌词（已将词内半角 '(' 转义为全角 '（' 以兼容 liblyric）
	lrc?: { version?: number; lyric: string } | string;
	tlyric?: { version?: number; lyric: string };  // 翻译
	romalrc?: { version?: number; lyric: string }; // 罗马音
	source?: {
		name: string;             // 如 "AMLL TTML DB" / "QQ QRC" / "酷狗 KRC" / "LyricAligner(模型)" / "LyricAligner(音素)"
		externalAligner?: boolean;
		apiIntercepted?: boolean;
		predicted?: boolean;
		legacyCache?: boolean;
	};
	amllRaw?: AmllRawPayload;     // 仅 AMLLDB 来源附带（同体双版本）
}
```

### 3.2 `amllRaw` 同体双版本结构

AMLLDB 来源会同时输出兼容原生与通用插件的标准降级字段（`yrc` / `lrc` / `tlyric` / `romalrc`），并在 `amllRaw` 中保留完整的对唱与多语言翻译信息：

```ts
interface AmllRawPayload {
	yrc: { version: number; lyric: string };
	lrc?: { version: number; lyric: string };
	tlyric?: { version: number; lyric: string };
	romalrc?: { version: number; lyric: string };
	tlyricByLang?: Record<string, string>; // 按语言代码归档的翻译 LRC
	duetEntries?: Array<{
		time: number;
		agent: string;
		text: string;
		isDuet?: boolean;
		words?: Array<{ time: number; duration: number; word: string }>;
	}>;
	duetTimes?: number[];
	amllMetaComplete: boolean;
}
```

支持对唱或多语译文的插件可直接检测 `data.amllRaw?.amllMetaComplete` 并优先消费 `amllRaw`；普通插件直接忽略 `amllRaw` 即可无痛兼容。

---

## 4. JS Bridge API 参考（`window.rnpLyricAlignerBridge`）

### 4.1 元信息与配置 / 事件

| 成员 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `version` | `string` | 插件版本号 |
| `apiVersion` | `number` | API 主版本号（`1`） |
| `minServerVersion` | `string` | 最低兼容服务端版本 |
| `EVENTS` | `Readonly<Record<string, string>>` | 事件名常量（`READY` / `CONFIG_CHANGED` / `CACHE_CLEARED` / `LYRICS_UPDATED`） |
| `getConfig()` | `() => PublicConfig` | 读取当前公开配置快照 |
| `getPriorityOrder()` | `() => string[]` | 获取旧版顺序列表（`['official', 'amll', 'kugou', 'qq', 'aligner']` 的排列） |
| `setPriorityOrder(order)` | `(string[]) => string[]` | 设置顺序并触发 `lyricaligner:config-changed` |
| `isAutoBestEnabled()` | `() => boolean` | 是否启用「自动使用最佳歌词」 |
| `getBestMatchPriority()` | `() => 'official' \| 'amll' \| 'qq' \| 'kugou'` | 获取偏好歌词源 |
| `setBestMatchPriority(val)` | `(string) => void` | 设置偏好歌词源并触发 `lyricaligner:config-changed` |
| `getCompatibility()` | `() => ServerCompat \| null` | 获取最近一次服务端版本兼容评估结果 |
| `compareSemver(a, b)` | `(string, string) => -1 \| 0 \| 1` | 语义版本比较工具 |
| `evaluateServerCompat(data)` | `(object) => ServerCompat` | 评估服务端 `/health` 返回的兼容状态 |
| `showWelcomeModal(force?)` | `(boolean?) => boolean` | 打开首次使用引导弹窗 |

### 4.2 逐字对齐与多源解析

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `alignLyrics(opts)` | `({ songId, lines, rawLyrics?, startLineIndex?, signal?, onUpdate? }) => Promise<LyricPayload \| null>` | 统一入口：根据配置执行最佳歌词匹配、纯前端音素预测或本地模型对齐 |
| `notifyExternalWordLyrics(songId, sourceName?)` | `(string \| number, string?) => void` | 通知 LyricAligner 外部已提供逐字歌词，中止该曲对齐任务 |
| `fetchAmllTtmlLyrics(songId, opts?)` | `(string \| number, { signal?, fetchImpl?, mirrors?, timeoutMs? }?) => Promise<LyricPayload \| null>` | 查询并解析 AMLL TTML 逐字歌词（附带 `amllRaw`） |
| `parseTtmlToYrcPayload(ttmlXml)` | `(string) => LyricPayload \| null` | 解析 TTML XML 字符串 |
| `fetchKugouKrcLyrics(meta, opts?)` | `(TrackMeta, opts?) => Promise<LyricPayload \| null>` | 纯前端搜索并解密酷狗 KRC 逐字歌词 |
| `parseKrcToYrcPayload(krcText)` | `(string) => LyricPayload \| null` | 解析已解密 KRC 文本 |
| `decryptKrcBytes(bytes)` | `(Uint8Array) => Promise<string>` | 解密 KRC 二进制（XOR + zlib） |
| `fetchQqQrcLyrics(meta, opts?)` | `(TrackMeta, opts?) => Promise<LyricPayload \| null>` | 纯前端搜索并解密 QQ 音乐 QRC 逐字歌词 |
| `parseQrcToYrcPayload(qrcRaw, opts?)` | `(string, { transText?, romaText? }?) => LyricPayload \| null` | 解析已解密 QRC 文本 |
| `decryptQrcHex(hexStr)` | `(string) => Promise<string>` | 解密 QQ QRC 十六进制密文（自定义 3DES + zlib） |
| `scoreWordLyricCandidate(sourceKey, payload, opts?)` | `(string, object, { matchScore? }?) => CandidateScore` | 计算单个逐字候选歌词的质量与高置信度评分 |
| `selectBestWordLyricCandidate(candidates, opts?)` | `(Array, { preferredSource?, priorityOrder? }?) => Candidate \| null` | 从多源候选中按偏好与评分选出最佳结果 |
| `scoreExternalTrackCandidate(meta, cand)` | `(TrackMeta, object) => number` | 对外部搜索歌曲候选进行标题/歌手/时长打分 |
| `injectYrcIntoApiResponse(url, data, opts?)` | `(string, object, { allowOverrideOfficial? }?) => { data, modified }` | 将缓存/音素预测逐字时间轴注入歌词接口 JSON |
| `predictLineAlignment(text, startMs, lengthMs, opts?)` | `(string, number, number, object?) => AlignedChar[]` | 单行纯前端音素加权预测 |
| `detectSongLanguage(lines)` | `(Array) => string` | 检测歌曲主要语种 |
| `isMetadataLyricLine(text, opts?)` | `(string, { idx?, timeMs? }?) => boolean` | 判断是否为作词/作曲等制作署名行 |
| `isRapLine(text, lengthMs)` | `(string, number) => boolean` | 判断是否为高速说唱行 |

### 4.3 可用性检测

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `checkLyricSourceAvailability(sourceKey, opts?)` | `('official' \| 'amll' \| 'kugou' \| 'qq' \| 'aligner', opts?) => Promise<SourceStatus>` | 检测单个歌词源连通性与延迟 |
| `checkAllLyricSourcesAvailability(opts?)` | `(opts?) => Promise<Record<string, SourceStatus>>` | 并发检测全部 5 个歌词源状态 |

`SourceStatus` 示例：

```ts
interface SourceStatus {
	source: string;
	status: 'ok' | 'warn' | 'off' | 'disabled';
	label: string;      // 如 "可用 · 142ms" / "仅音素（未连服务）" / "已关闭"
	latencyMs?: number;
	detail?: string;
}
```

### 4.4 缓存与服务端心跳同步

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `getCacheStats()` | `() => { current: number; legacy: number }` | 统计当前 `v4` 与旧版缓存条目数 |
| `clearLegacyCache()` | `() => number` | 清除旧版或 `alignVersion` 不匹配的缓存，并触发 `lyricaligner:cache-cleared` |
| `clearCache()` | `() => void` | 清空全部内存与 `localStorage` 模型缓存，并触发 `lyricaligner:cache-cleared` |
| `buildPluginCacheSnapshot()` | `() => CachedSong[]` | 构建用于同步到服务端的插件缓存快照 |
| `syncPluginCacheToServer(opts?)` | `({ force?, ackDeleteSeq? }?) => Promise<boolean>` | 主动将插件缓存快照推送到服务端内存 |
| `sendServerHeartbeat(force?)` | `(boolean?) => Promise<boolean>` | 向 `/health` 发送心跳并处理反向删除同步 |

---

## 5. 本地对齐服务端 HTTP API

默认监听地址：`http://127.0.0.1:19764`（仅限本机回环）。

### 通用请求头

- `X-LyricAligner-Plugin-Version`: 插件版本（可选，用于兼容检查）
- `X-LyricAligner-Api-Version`: `1`（可选）
- `X-RNP-Key`: 对齐接口鉴权令牌（启用鉴权时必传）

### 核心端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查、版本信息、引擎状态及 `pendingCacheDeletes` 反向删除队列 |
| `GET` | `/api/status` | 获取详细运行状态与插件连接情况 |
| `GET` / `POST` | `/api/config` | 读取 / 更新服务端配置（如 `engine`、`vocalSeparation`） |
| `GET` | `/api/models` | 列出已安装模型与下载状态 |
| `POST` | `/api/models/import` | 导入原版模型压缩包 |
| `POST` | `/api/models/download` | 下载指定模型 |
| `POST` | `/api/models/download/cancel` | 取消下载任务 |
| `POST` | `/api/models/delete` | 删除指定模型 |
| `POST` | `/api/models/open-dir` | 打开模型目录 |
| `GET` | `/api/latest-predict` | 获取最近一次音素预测诊断信息 |
| `GET` | `/api/song-cache` | 读取服务端内存中同步的插件歌词缓存列表 |
| `POST` | `/api/song-cache/delete` | 队列化删除缓存条目（通过下一次心跳同步回插件清理 `localStorage`） |
| `POST` | `/api/plugin-cache/sync` | 插件推送 `localStorage` 缓存快照至服务端内存（不落盘 `song_cache.json`） |
| `POST` | `/predict` | 借用服务端分词/读音能力进行预测（如日文无罗马音时按需调用 SudachiPy） |
| `POST` | `/line` | 单行本地音频文件强制对齐 |
| `POST` | `/pcm` | 在线播放 PCM 缓冲流式强制对齐 |
| `GET` | `/api/update/check` | 检查服务端更新 |
| `GET` | `/api/update/status` | 查询更新下载/应用进度 |
| `POST` | `/api/update/apply` | 应用服务端更新 |
| `POST` | `/api/restart` | 重启本地服务端 |

---

## 6. 第三方插件快速接入建议

- **方式 A（轻量接入，推荐给通用歌词插件）**：
  直接请求网易云 `/api/song/lyric/v1`；当用户开启通用模式时自动获得注入后的 `yrc`。同时监听 `lyricaligner:config-changed` 与 `lyricaligner:cache-cleared`，在 `event.detail.shouldReloadLyrics === true` 时清空本插件内存歌词缓存并重新拉取当前曲目即可实现实时切换。
- **方式 B（深度接入，支持对唱与渐进对齐）**：
  通过 `window.rnpLyricAlignerBridge.alignLyrics(...)` 直接获取歌词，并在回调或 `lyricaligner:lyrics-updated` 事件中处理 `payload.yrc` 与 `payload.amllRaw`（若存在且本插件支持对唱）。
