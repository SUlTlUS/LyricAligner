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
  - **插件内一键下载与版本切换**：支持在设置页选择**轻量版（INT8，2.3 MB，推荐，速度快）**或**标准版（FP32，7.5 MB，精度略高）**，点击「下载 / 加载」自动获取模型、发音词典与 `onnxruntime-web` WASM 运行组件；优先走国内 CDN（`cdn.jsdmirror.com` / `registry.npmmirror.com` / `fastly.jsdelivr.net` / `gh-proxy`），失败时自动调用系统 `curl.exe` 兜底。
  - **本地离线包 / 手动导入**：也可将 `nla-t-v3-int8.onnx`（或 `nla-t-v3-fp32.onnx`）、`nla-pron-v3.bin`、`ort.min.js`、`ort-wasm-simd.wasm`、`ort-wasm.wasm` 放入 BetterNCM 数据目录的 `LyricAligner-models/`，或在设置页手动导入；下载后的模型分版本缓存于浏览器 `IndexedDB`。
- **模型格式说明**：插件源码按 MIT 许可发布；`models/` 目录附带由 [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment) 转换而来的 ONNX 权重，**单独遵循 CC BY-NC-SA 4.0 许可**（详见 [models/README.md](models/README.md)）。如需自行将 `.pte` 权重转换为 `.onnx`，请使用独立工具仓库 [SUlTlUS/pte-to-onnx](https://github.com/SUlTlUS/pte-to-onnx)。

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

## 在线与本地音频说明

- **在线模式**：仅处理客户端正常播放时提供的 `AudioData` 缓冲（48 kHz 双声道 Int16，插件内下混为单声道），结合 `AudioData.pts` 切分歌词行并在进程内推理，**音频不落盘，不读取或解密 `.uc`**。
- **本地模式**：仅读取网易云音乐识别为 `trackFileType === 'local'` 且未加密（`!encryptFile`）的音频文件，不解密 `.ncm` 等加密文件。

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
- **预训练模型权重**：`models/` 目录内的 `.onnx` 权重文件**不适用根目录 MIT License**，单独遵循上游 **CC BY-NC-SA 4.0** 协议，详见 [models/README.md](models/README.md)。

本项目参考或使用了以下优秀开源项目：
- [BetterNCM](https://github.com/MicroCBer/BetterNCM)
- [amll-dev/applemusic-like-lyrics](https://github.com/amll-dev/applemusic-like-lyrics)（AMLL TTML DB）
- [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime)（`onnxruntime-web`，MIT）
- [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment)（外部模型权重生态，遵循其上游 CC BY-NC-SA 4.0 等许可协议）
- [SUlTlUS/pte-to-onnx](https://github.com/SUlTlUS/pte-to-onnx)（独立的 `.pte` 转 `.onnx` 工具）
