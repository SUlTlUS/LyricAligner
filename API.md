# LyricAligner API 文档

本文档面向需要与 **LyricAligner** 集成的第三方 BetterNCM 插件开发者，涵盖：
1. 全局 JS Bridge API（`window.rnpLyricAlignerBridge`）
2. 自定义 DOM 事件（`lyricaligner:*`）
3. 通用模式（API 拦截）数据结构与 `amllRaw` 双版本协议
4. 端侧 Neri ONNX WASM 引擎接口（`window.rnpLyricAlignerBridge.neri`）

---

## 1. 概览与版本契约

LyricAligner 加载完成后会在全局挂载 `window.rnpLyricAlignerBridge`，并派发 `lyricaligner:ready` 事件。

- `version`：插件语义版本号（当前 `1.0.0`）
- `apiVersion`：协议主版本号（当前 `1`）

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
	version: string;     // 插件版本号，如 "1.0.0"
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
		| 'localOnnxEnabled'
		| 'localOnnxVariant';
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
	localOnnxEnabled: boolean;
	localOnnxVariant: 'int8' | 'fp32';
}
```

**第三方歌词插件接入示例（响应配置切换实时刷新）：**

```js
document.addEventListener('lyricaligner:config-changed', (event) => {
	const { shouldReloadLyrics } = event.detail || {};
	if (!shouldReloadLyrics) return;
	myLyricCache.clear();
	reloadCurrentTrackLyrics();
});
```

### 2.3 `lyricaligner:cache-cleared`

本地对齐缓存被清理（按分类清理、单曲删除、清除旧版缓存或清空全部缓存）时触发。

```ts
interface CacheClearedDetail extends BaseEventDetail {
	scope: 'all' | 'online' | 'local' | 'legacy' | 'keys';
	removed?: number;            // scope 为 'online' | 'local' | 'legacy' | 'all' 时可能提供
	keys?: string[];             // scope === 'keys' 时提供
	shouldReloadLyrics: boolean; // 固定为 true
}
```

### 2.4 `lyricaligner:lyrics-updated`

`alignLyrics()` 产生新歌词结果时（包括 AMLLDB、QQ QRC、酷狗 KRC、纯前端音素预测、端侧 ONNX 模型渐进/最终对齐）触发。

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
		name: string;             // 如 "AMLL TTML DB" / "QQ QRC" / "酷狗 KRC" / "LyricAligner(端侧)" / "LyricAligner(模型)" / "LyricAligner(音素)"
		externalAligner?: boolean;
		apiIntercepted?: boolean;
		predicted?: boolean;
		legacyCache?: boolean;
	};
	amllRaw?: AmllRawPayload;     // 仅 AMLLDB 来源附带（同体双版本）
}
```

### 3.2 `amllRaw` 同体双版本结构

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
| `EVENTS` | `Readonly<Record<string, string>>` | 事件名常量（`READY` / `CONFIG_CHANGED` / `CACHE_CLEARED` / `LYRICS_UPDATED`） |
| `getConfig()` | `() => PublicConfig` | 读取当前公开配置快照 |
| `getPriorityOrder()` | `() => string[]` | 获取顺序列表（`['official', 'amll', 'kugou', 'qq', 'aligner']` 的排列） |
| `setPriorityOrder(order)` | `(string[]) => string[]` | 设置顺序并触发 `lyricaligner:config-changed` |
| `isAutoBestEnabled()` | `() => boolean` | 是否启用「自动使用最佳歌词」 |
| `getBestMatchPriority()` | `() => 'official' \| 'amll' \| 'qq' \| 'kugou'` | 获取偏好歌词源 |
| `setBestMatchPriority(val)` | `(string) => void` | 设置偏好歌词源并触发 `lyricaligner:config-changed` |
| `showWelcomeModal(force?)` | `(boolean?) => boolean` | 打开首次使用引导弹窗 |

### 4.2 逐字对齐与多源解析

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `alignLyrics(opts)` | `({ songId, lines, rawLyrics?, startLineIndex?, signal?, onUpdate? }) => Promise<LyricPayload \| null>` | 统一入口：根据配置执行最佳歌词匹配、纯前端音素预测或端侧 ONNX 模型对齐 |
| `notifyExternalWordLyrics(songId, sourceName?)` | `(string \| number, string?) => void` | 通知 LyricAligner 外部已提供逐字歌词，中止该曲对齐任务 |
| `fetchAmllTtmlLyrics(songId, opts?)` | `(string \| number, { signal?, fetchImpl?, mirrors?, timeoutMs? }?) => Promise<LyricPayload \| null>` | 查询并解析 AMLL TTML 逐字歌词（附带 `amllRaw`） |
| `parseTtmlToYrcPayload(ttmlXml)` | `(string) => LyricPayload \| null` | 解析 TTML XML 字符串 |
| `fetchKugouKrcLyrics(meta, opts?)` | `(TrackMeta, opts?) => Promise<LyricPayload \| null>` | 纯前端搜索并解密酷狗 KRC 逐字歌词 |
| `parseKrcToYrcPayload(krcText)` | `(string) => LyricPayload \| null` | 解析已解密 KRC 文本 |
| `decryptKrcBytes(bytes)` | `(Uint8Array) => Promise<string>` | 解密 KRC 二进制（XOR + zlib） |
| `fetchQqQrcLyrics(meta, opts?)` | `(TrackMeta, opts?) => Promise<LyricPayload \| null>` | 纯前端搜索并解密 QQ 音乐 QRC 逐字歌词 |
| `parseQrcToYrcPayload(qrcRaw, opts?)` | `(string, { transText?, romaText? }?) => LyricPayload \| null` | 解析已解密 QRC 文本 |
| `decryptQrcHex(hexStr)` | `(string) => Promise<string>` | 解密 QQ QRC 十六进制密文（自定义 3DES + zlib） |
| `des3QrcTransform(data, encrypt?)` | `(Uint8Array, boolean?) => Uint8Array` | QQ QRC 3DES 底层变换 |
| `bytesToHex(bytes)` | `(Uint8Array) => string` | 字节数组转十六进制字符串 |
| `scoreWordLyricCandidate(sourceKey, payload, opts?)` | `(string, object, { matchScore? }?) => CandidateScore` | 计算单个逐字候选歌词的质量与高置信度评分 |
| `selectBestWordLyricCandidate(candidates, opts?)` | `(Array, { preferredSource?, priorityOrder? }?) => Candidate \| null` | 从多源候选中按偏好与评分选出最佳结果 |
| `resolveBestWordLyric(opts)` | `({ songId, rawLyrics?, hasOfficialYrc?, signal? }) => Promise<Winner \| null>` | 并发检索各歌词源并返回最佳结果（支持早停） |
| `scoreExternalTrackCandidate(meta, cand)` | `(TrackMeta, object) => number` | 对外部搜索歌曲候选进行标题/歌手/时长打分 |
| `injectYrcIntoApiResponse(url, data, opts?)` | `(string, object, { allowOverrideOfficial? }?) => { data, modified }` | 将缓存/音素预测逐字时间轴注入歌词接口 JSON |
| `predictLineAlignment(text, startMs, lengthMs, opts?)` | `(string, number, number, object?) => AlignedChar[]` | 单行纯前端音素加权预测 |
| `estimateLocalTempos(jobs, lang)` | `(Array, string) => Map<number, number>` | 估算歌曲各行的局部语速（ms/weight） |
| `calibrateLineWithAudioEnvelope(samples, start, length, spans, sampleRate?)` | `(Int16Array \| Float32Array, number, number, AlignedChar[], number?) => AlignedChar[] \| null` | 使用人声频段能量包络校准预测时间轴 |
| `splitEnglishWordToSyllables(word)` | `(string) => string[]` | 英文单词音节拆分 |
| `detectSongLanguage(lines)` | `(Array) => string` | 检测歌曲主要语种 |
| `isMetadataLyricLine(text, opts?)` | `(string, { idx?, timeMs?, songName?, artist? }?) => boolean` | 判断是否为作词/作曲等制作署名行 |
| `isRapLine(text, lengthMs)` | `(string, number) => boolean` | 判断是否为高速说唱行 |

### 4.3 可用性检测

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `checkLyricSourceAvailability(sourceKey, opts?)` | `('official' \| 'amll' \| 'kugou' \| 'qq' \| 'aligner', opts?) => Promise<SourceStatus>` | 检测单个歌词源连通性与延迟或端侧模型状态 |
| `checkAllLyricSourcesAvailability(opts?)` | `(opts?) => Promise<Record<string, SourceStatus>>` | 并发检测全部 5 个歌词源状态 |

`SourceStatus` 示例：

```ts
interface SourceStatus {
	source: string;
	status: 'ok' | 'warn' | 'off' | 'disabled';
	label: string;      // 如 "可用 · 142ms" / "端侧模型就绪" / "仅音素预测" / "已关闭"
	latencyMs?: number;
	detail?: string;
}
```

### 4.4 缓存管理

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `getCacheStats()` | `() => { current: number; legacy: number; online: number; local: number; totalSongs: number; totalLines: number; totalBytes: number }` | 统计插件本地缓存分类数量、总行数与字节数 |
| `listCachedSongs()` | `() => CachedSongItem[]` | 列出所有已缓存歌曲条目（按 `updatedTs` 倒序） |
| `deleteCachedSong(songKey)` | `(string) => boolean` | 删除单条缓存并触发 `lyricaligner:cache-cleared`（`scope: 'keys'`） |
| `clearCacheByCategory(category)` | `('all' \| 'online' \| 'local' \| 'legacy') => number` | 按分类清理缓存并触发 `lyricaligner:cache-cleared` |
| `clearLegacyCache()` | `() => number` | 清除旧版 `timing-v*` 缓存并触发 `lyricaligner:cache-cleared`（`scope: 'legacy'`） |
| `clearCache()` | `() => void` | 清空全部内存与 `localStorage` 缓存并触发 `lyricaligner:cache-cleared`（`scope: 'all'`） |

---

## 5. 端侧 Neri ONNX WASM 引擎（`window.rnpLyricAlignerBridge.neri`）

| 成员 | 签名 / 类型 | 说明 |
| --- | --- | --- |
| `defaultNeriEngine` | `NeriEngine` | 全局默认端侧对齐引擎实例（`isReady()`, `configure()`, `alignLinePcm()`, `alignFullAudio()`） |
| `createNeriEngine(opts?)` | `(object?) => NeriEngine` | 创建独立的端侧对齐引擎实例 |
| `resampleTo16kMono(pcm, sampleRate, channels)` | `(TypedArray, number, number) => Float32Array` | 将 PCM 重采样并下混为 16 kHz 单声道 Float32 |
| `computeLogMelWindow(pcm16k)` | `(Float32Array) => Float32Array` | 计算 80×2000 维 HTK Log-Mel 特征窗口 |
| `parsePronBin(buffer)` | `(ArrayBuffer \| Uint8Array) => PronDict` | 解析 `NPR1`（`nla-pron-v3.bin`）发音表 |
| `ctcForceAlign(logProbs, units, opts?)` | `(Float32Array, Unit[], object?) => AlignedChar[]` | 标准 CTC Viterbi 强制对齐 |
| `getLocalOnnxStatus()` | `() => LocalOnnxStatus` | 读取端侧模型加载与缓存状态 |
| `subscribeLocalOnnxStatus(cb)` | `(fn) => () => void` | 订阅状态变更，返回取消订阅函数 |
| `refreshLocalOnnxCacheStatus()` | `() => Promise<LocalOnnxStatus>` | 刷新本地目录与 IndexedDB 模型缓存状态 |
| `importLocalOnnxAsset(kind, arrayBuffer)` | `('model' \| 'pron', ArrayBuffer) => Promise<LocalOnnxStatus>` | 导入 `.onnx` 模型或 `nla-pron-v3.bin` 发音表（双文件齐全且启用时自动初始化） |
| `initLocalOnnxEngine(opts?)` | `({ forceDownload?, ortUrl?, wasmPaths? }?) => Promise<boolean>` | 初始化 `onnxruntime-web` WASM 推理会话 |
| `clearLocalOnnxCache()` | `() => Promise<LocalOnnxStatus>` | 清空 IndexedDB 中的模型与发音表缓存并重置引擎 |
| `decodeAudioTo16kMono(arrayBuffer)` | `(ArrayBuffer \| Uint8Array) => Promise<Float32Array>` | 通过 `AudioContext` 解码完整音频为 16 kHz 单声道 |
| `buildMirrorDownloadUrls(rawUrl)` | `(string) => string[]` | 为 GitHub / Hugging Face 资源生成国内镜像回退 URL 列表 |
