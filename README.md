# LyricAligner

![GitHub Release](https://img.shields.io/github/v/release/SUlTlUS/LyricAligner)
![NCM Version](https://img.shields.io/badge/NCM-%3E%3D%203.1.11-e60026)
![BetterNCM](https://img.shields.io/badge/BetterNCM-%3E%3D%201.0.0-4c9aff)
![License](https://img.shields.io/badge/License-MIT-green)

面向新版网易云音乐（3.x）的纯单端逐字歌词 [BetterNCM](https://github.com/MicroCBer/BetterNCM) 插件。无需安装 Python、FFmpeg 或任何外部服务端，即可在客户端进程内为缺少官方逐字歌词的**在线播放与本地未加密音频**生成逐字时间轴。

## 主要特性

### 端侧 ONNX WASM 单端对齐（免服务端）
- **进程内纯 JS 推理管线**：独立 MIT 实现 16 kHz 单声道重采样、512 点 FFT 与 80 维 HTK Log-Mel 特征提取、`NPR1` 发音表解析、标准 CTC Viterbi 强制对齐与 RMS 响度归一化，通过 `onnxruntime-web`（WASM 单线程）直接在网易云内运行。
- **在线与本地双模式**：
  - **在线播放**：处理客户端播放回调 `AudioData`（自动下混为单声道 48 kHz），结合 `AudioData.pts` 按行实时对齐并增量写回。
  - **本地未加密音频**：通过 `AudioContext` 解码完整音频文件，使用 20s 滑窗一次性完成整曲对齐。
- **模型与发音表加载**：
  - **已内置运行时（完全离线加载）**：插件包已内置 `onnxruntime-web@1.17.3`（`vendor/ort.min.js` 与 `vendor/ort-wasm-simd.wasm`），不再从远程下载或 `eval` / `new Function` 执行任何 JS/WASM，也不使用 `cmd /c curl.exe` 兜底。
  - **按需手动下载与 SHA-256 校验**：启动时**不会**自动联网下载模型。点击设置页「下载 / 加载」后，才从固定 commit SHA（`f59edd8`）或官方 Release 下载所选模型（**轻量版 INT8 2.3 MB** / **标准版 FP32 7.5 MB**）与发音词典（`nla-pron-v3.bin` **4.0 MB**），默认源强制校验内置 SHA-256，校验失败即拒绝且不回退至未校验内容。
  - **本地离线包 / 手动导入**：也可将 `nla-t-v3-int8.onnx`（或 `nla-t-v3-fp32.onnx`）与 `nla-pron-v3.bin` 放入 BetterNCM 数据目录的 `LyricAligner-models/`，或在设置页手动导入；下载后的模型分版本缓存于浏览器 `IndexedDB`（`lyric-aligner-onnx-cache`，v2 版本化键）。
- **模型格式与许可说明**：插件源码（含 `src/neri/` 独立 clean-room MIT 实现）按 MIT 许可发布；`models/` 目录附带由 [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment)（上游代码为 GPL-3.0，模型权重为 CC BY-NC-SA 4.0）转换而来的 ONNX 权重，**单独遵循 CC BY-NC-SA 4.0 许可（仅限非商用）**（详见 [models/README.md](models/README.md)）。分发 `nla-pron-v3.bin` 时应按上游要求附带 `nla-NOTICE.txt`。如需自行将 `.pte` 权重转换为 `.onnx`，请使用独立工具仓库 [SUlTlUS/pte-to-onnx](https://github.com/SUlTlUS/pte-to-onnx)。

### 纯前端音素预测（零延迟 · 离线可用）
- **开箱即用**：即使未加载端侧 ONNX 模型，也能为在线和本地歌曲提供零延迟逐字高亮。
- **中文**：覆盖 `U+4E00..U+9FA5` 全部 20,902 字的拼音长韵母 / 零声母位图。
- **英文**：精简 CMUdict 高频 / 不规则词权重表与音节拆分估算。
- **日文**：使用网易云罗马音歌词（`romanLyric`）做单调锚点对齐分配汉字音拍；缺少罗马音时自动回退至默认权重。
- **韩语 / 法语**：内置韩文收音与复合元音分解、法语音节权重规则。
- **间奏安全时长估算与音频包络校准**：限制间奏前后歌词行的预测发声时长；在线播放时若端侧模型未就绪或失败，会利用实时音频包络对预测结果做自适应校准。
- **清晰来源标识**：底部「歌词来源」会区分 **`LyricAligner(端侧)`**、**`LyricAligner(模型)`**、**`LyricAligner(模型) / LyricAligner(音素)`**、**`LyricAligner(模型 · 旧版缓存)`** 与 **`LyricAligner(音素)`**。

### 歌词来源与智能匹配
- **自动使用最佳歌词（默认开启）**：并发检索 **网易云音乐 / AMLLDB / QQ 音乐 / 酷狗音乐** 的逐字歌词，基于匹配度、逐字有效性、翻译/罗马音/对唱信息自动评分选优；当**歌词匹配优先级**指定的偏好源达到高置信度匹配时立即采用并中止其余慢请求。
- **歌词匹配优先级**：在多个歌词源均存在高置信度匹配时，优先采用所选来源（**网易云音乐** / **AMLLDB** / **QQ 音乐** / **酷狗音乐**）。
- **歌词源可用性检测**：实时检测各在线歌词源的连通性与延迟，以及端侧 ONNX 模型的就绪状态。
- **AMLLDB 同体双版本输出**：同时输出兼容原生与通用插件的标准降级 `yrc` / `lrc` / `tlyric` / `romalrc` 字段，以及保留完整对唱与多语言翻译信息的 `amllRaw` 字段。
- **纯前端跨平台逐字解密（QQ QRC / 酷狗 KRC）**：按歌名 / 歌手 / 时长匹配并纯前端解密 **QQ 音乐 QRC**（自定义 3DES + zlib）与 **酷狗 KRC**（XOR + zlib），自动转义 YRC 词内半角括号 `(` 以兼容 `liblyric` 解析。
- **通用歌词 API 拦截模式（可选）**：开启后拦截 `fetch` 与 `XMLHttpRequest` 的 `/api/song/lyric(/v1)` 与 `/api/cloud/lyric/get`，按当前智能匹配策略注入逐字歌词（保留翻译、罗马音与网易云 JSON 制作署名行）。
- **首次使用引导**：首次安装启用时自动弹出引导窗口，之后可在设置页点击「使用引导」重新打开。

### 缓存、同歌复用与防回跳
- **四级缓存优先级**：**当前 `v5` 缓存 > 同歌重复句等比复用 > 旧版缓存 > 前端音素预测**。
- **宽松同歌副歌复用**：某句歌词第一次唱完并完成对齐后，会自动将其相对时间比例投影到后续相同歌词行；匹配时**忽略标点、符号、大小写与空格差异**，并精确重映射字符偏移。
- **插件端分类缓存管理**：设置页右栏「状态与缓存」支持按**全部 / 在线 / 本地 / 旧版**分类筛选、关键词搜索、单曲删除、第三方与内存缓存清理及批量清理。
- **自动清理与防回跳**：写入新版 `v5` 缓存后自动清理该曲旧版缓存；对齐结果回写时跳过当前正在演唱的行，避免高亮中途跳变；音素预测结果不写入持久缓存。
- **非歌词信息过滤**：自动跳过作词 / 作曲 / 编曲等制作署名、`by` 署名、纯音乐 / 版权 / 平台声明、括号段落标记及开头 `歌名 - 歌手` 标题行。

## 安装与要求

### 运行要求
- **网易云音乐**：`>= 3.1.11`（仅支持 3.x）
- **BetterNCM**：`>= 1.0.0`
- **依赖插件**：[NCM Tweaks](https://github.com/eepytofu/ncm-tweaks)（`ncm-tweaks`，修复歌词同步偏移）

### 方式一：BetterNCM 插件商店（推荐）
1. 安装并启用 [BetterNCM](https://github.com/MicroCBer/BetterNCM)。
2. 打开插件商店，搜索 **LyricAligner** 并安装。

### 方式二：手动安装
1. 前往 [GitHub Releases](https://github.com/SUlTlUS/LyricAligner/releases) 下载最新版本的 `LyricAligner-*.plugin`。
2. 将 `.plugin` 文件放入 BetterNCM 的 `plugins` 目录。
3. 重启网易云音乐即可生效。

## 在线与本地音频说明及隐私披露

- **在线模式（流式与可选预缓存对齐）**：
  - 开启「开启缓存对齐」且模型已就绪时，会尝试读取网易云缓存目录（仅使用手动配置路径、网易云运行时 `Storage.cacheDir` / `setting.storageCachePath`、`LOCALAPPDATA` 或 `betterncm.app.getDataPath()`，**不扫描全部用户目录**）中已完成（`.idx` 标记 `t: true`）的 `.uc` 音频并在内存中 XOR `0xA3` 解密后于后台 Web Worker 执行整首对齐。
  - 未命中预缓存或关闭「开启缓存对齐」时，仅处理客户端正常播放时提供的 `AudioData` 缓冲（48 kHz 双声道 Int16，插件内下混为单声道），结合 `AudioData.pts` 切分歌词行并在进程内推理，音频不落盘。
- **本地模式**：仅读取网易云音乐识别为 `trackFileType === 'local'` 且未加密（`!encryptFile`）的音频文件，不解密 `.ncm` 等加密文件。
- **第三方歌词源外发字段（均默认开启，首次引导显式告知，可在设置页左栏随时关闭）**：
  - **AMLL 歌词库**（`amlldb.bikonoo.com` / `amll.mirror.dimeta.top` / `raw.githubusercontent.com`）：仅发送**数字歌曲 ID**（不含账号凭据、音频或本地路径）。
  - **QQ 音乐**（`c.y.qq.com`）：仅发送**歌名 + 第一艺人**（固定常量 `uin: '0'`，无 cookie）。
  - **酷狗音乐**（`lyrics.kugou.com`）：仅发送**歌名 + 第一艺人 + 时长（ms）**。
- **本地数据存储**：生成的逐字时间轴缓存于本地 `IndexedDB`（`lyric-aligner-timings-db`，默认上限 500 首，可在设置页调整为 200–5000 首，超出时按最久未使用（LRU）自动淘汰），包含歌名、艺人、`songId`、逐行歌词文本（`lineTexts`）与时间戳，仅用于本地复用与分类管理，不会上传至任何第三方；可在设置页右栏「状态与缓存」随时查看或清空。
- **模型下载（仅在用户手动点击「下载 / 加载」时触发）**：默认通过 `cdn.jsdmirror.com` / `fastly.jsdelivr.net` / `gh-proxy.*` / `raw.githubusercontent.com` / `github.com` 拉取固定 commit `f59edd8` 的 ONNX 模型（INT8 约 2.3 MB / FP32 约 7.5 MB）与 `nla-pron-v3.bin`（约 4.0 MB），下载后强制校验 SHA-256。

## 本地开发与构建

项目为**零 npm 依赖**纯 Node.js 构建，第三方插件开发者可参阅 [API.md](API.md) 了解 `window.rnpLyricAlignerBridge`、自定义事件（`lyricaligner:*`）与 `amllRaw` 双版本数据结构。

```powershell
# 运行回归与单元测试
npm test

# 语法检查、打包 dist/ 并生成 LyricAligner-<version>.plugin
npm run build
```

## 致谢与协议

- **LyricAligner** 基于 **MIT License** 开源，详见 [LICENSE](LICENSE)；版本契约见 [version.json](version.json)，第三方组件与生态声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
- **Clean-room MIT 依据**：上游 [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment) 源码采用 GPL-3.0；本仓库 `src/neri/` 未复制、移植或派生其 GPL-3.0 源码，仅依据公开的音频信号处理算法（16 kHz 重采样、512 点 FFT、80 维 HTK Log-Mel）、标准 CTC Viterbi 强制对齐数学公式以及 `NPR1` 二进制数据布局规范以纯 JS 独立编写，因此插件源码按 MIT 许可发布。
- **预训练模型权重非商用限制**：`models/` 目录下的 `nla-t-v3-int8.onnx` 与 `nla-t-v3-fp32.onnx`（转换自上游 `nla-t-v3.pte`）**不适用根目录 MIT License**，单独遵循 **CC BY-NC-SA 4.0** 协议——须保留上游署名、**仅限非商业用途（NonCommercial，禁止用于任何商业产品或盈利服务）**、二次分发须以相同协议共享（详见 [models/README.md](models/README.md)）。
- **发音词典（`nla-pron-v3.bin`）与 `nla-NOTICE.txt`**：本仓库及 `.plugin` 安装包均不内置或再分发 `nla-pron-v3.bin`，仅在用户手动点击「下载 / 加载」时从上游 Release 获取并校验 SHA-256（`4dc5fb94d7d2d56cf6fe17abac1a05d048e936a04ee8e3ca57706a7baae10c56`）。如任何人自行打包或再分发 `nla-pron-v3.bin`，必须按上游要求随附 [`nla-NOTICE.txt`](https://github.com/cwuom/NeriPlayer/releases/download/lyric-alignment-v3/nla-NOTICE.txt)（SHA-256：`40e0a08363b68a79d689d2f4a877c320c5c748049e05de54b23573cdf55e5eab`）。

本项目参考或使用了以下优秀开源项目：
- [BetterNCM](https://github.com/MicroCBer/BetterNCM)
- [amll-dev/applemusic-like-lyrics](https://github.com/amll-dev/applemusic-like-lyrics)（AMLL TTML DB）
- [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime)（`onnxruntime-web`，MIT）
- [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment)（外部模型权重生态，遵循其上游 CC BY-NC-SA 4.0 等许可协议）
- [SUlTlUS/pte-to-onnx](https://github.com/SUlTlUS/pte-to-onnx)（独立的 `.pte` 转 `.onnx` 工具）
