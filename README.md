# LyricAligner

![GitHub Release](https://img.shields.io/github/v/release/SUlTlUS/LyricAligner)
![NCM Version](https://img.shields.io/badge/NCM-%3E%3D%203.1.11-e60026)
![BetterNCM](https://img.shields.io/badge/BetterNCM-%3E%3D%201.0.0-4c9aff)
![License](https://img.shields.io/badge/License-MIT-green)

面向新版网易云音乐（3.x）的逐字歌词生成 [BetterNCM](https://github.com/MicroCBer/BetterNCM) 插件。为缺少官方逐字歌词的**在线播放与本地未加密音频**生成逐字时间轴，内置纯前端音素时长预测、AMLL TTML 开源逐字歌词库与可自定义来源优先级，并支持连接可选的本地引擎进行更准确的生成。

## 主要特性

### 纯前端音素预测（零延迟 · 离线可用）
- **开箱即用**：无需安装 Python 或启动本地服务，即可为在线和本地歌曲提供零延迟逐字高亮。
- **中文**：覆盖 `U+4E00..U+9FA5` 全部 20,902 字的拼音长韵母 / 零声母位图，权重与后端保持一致。
- **英文**：精简 CMUdict 高频 / 不规则词权重表与音节估算。
- **日文**：优先使用网易云罗马音歌词（`romanLyric`）做单调锚点对齐分配汉字音拍；缺少罗马音且本地服务在线时，按需向 `/predict` 借用 SudachiPy 补齐，离线时静默回退。
- **韩语 / 法语**：内置韩文收音与复合元音分解、法语音节权重规则。
- **间奏安全时长估算**：对间奏前后的歌词行限制预测发声时长，避免高亮跨间奏拉伸或压缩。
- **清晰来源标识**：底部「歌词来源」会明确区分 **`LyricAligner(音素)`**、**`LyricAligner(模型)`**、**`LyricAligner(模型) / LyricAligner(音素)`** 与 **`LyricAligner(模型 · 旧版缓存)`**。

### 歌词来源与优先级
- **内置 AMLL TTML 歌词库**：自动查询并解析开源逐字歌词库，命中时跳过本地推理。
- **纯前端跨平台逐字回退（酷狗 KRC / QQ QRC）**：按歌名 / 歌手 / 时长匹配并纯前端解密 **酷狗 KRC**（XOR + zlib）与 **QQ 音乐 QRC**（3DES + zlib），无需启动本地服务端即可补全更多现成逐字歌词（独立 MIT 实现）。
- **自定义优先级顺序**：支持在设置中自由调整 **官方逐字 / AMLL / 酷狗 KRC / QQ QRC / LyricAligner** 的先后顺序，支持上移/下移与一键恢复默认；高优先级来源已提供逐字歌词时不再重复推理。
- **通用歌词 API 拦截模式（可选）**：开启后拦截 `/api/song/lyric(/v1)` 与 `/api/cloud/lyric/get`，为网易云原生歌词页及其他支持官方接口的歌词插件注入逐字歌词（保留翻译与罗马音，不覆盖官方逐字歌词）。
- **首次使用引导**：首次安装启用时自动弹出使用引导窗口，之后可在设置中点击「使用引导」随时重新打开。

### 本地多引擎对齐服务端（可选）
- **真实歌声强制对齐**：连接本地服务后，可对在线播放缓冲与本地未加密音频执行逐字强制对齐，支持**中文、英文、日文、韩语、法语及高速说唱**。
- **HubertFA**：默认主引擎，支持中 / 英 / 日歌唱逐字对齐。
- **人声分离前置（可选）**：支持 **MDX-Net / Mel-Band-RoFormer ONNX**（不限语种，适合摇滚、电音、重鼓点曲目）。
- **实验性与计划支持引擎**：**SOFA**（实验性，暂需已导出 ONNX）、**Sherpa-ONNX**（实验性，需另装依赖）、**WhisperX**（计划支持，需另装依赖）。
- **系统托盘与 Web 控制台**：提供托盘常驻、自定义运行端口（默认 `19764`）、Web 控制台（`http://127.0.0.1:<端口>/`）、一键导入/下载模型并热加载生效。
- **版本兼容、环境自检与应用内更新**：通过 `version.json` 统一管理插件与服务端版本及 `API v1` 兼容范围，控制台实时显示 Python 环境、依赖状态与已连接插件兼容性；服务端控制台支持一键检查并下载更新。

### 缓存、过滤与防回跳
- **四级缓存优先级**：**当前 `v4` 缓存 > 同歌重复句等比复用 > 旧版缓存 > 前端音素预测**。
- **自动清理与管理**：写入新版 `v4` 缓存后自动清理该曲旧版缓存；设置页提供「清除旧版缓存」与「清空全部缓存」。
- **防回跳更新**：对齐结果回写时跳过当前正在演唱的行，避免高亮中途跳变；音素预测结果不写入持久缓存。
- **非歌词信息过滤**：自动跳过作词 / 作曲 / 编曲等制作署名、`by` 署名、纯音乐 / 版权 / 平台声明、括号段落标记及开头 `歌名 - 歌手` 标题行。
- **下一首本地歌曲预对齐**（默认开启）：播放空闲时预先对齐队列下一首未加密本地音频并写入内存缓存。

## 安装与要求

### 运行要求
- **网易云音乐**：`>= 3.1.11`（仅支持 3.x）
- **BetterNCM**：`>= 1.0.0`
- **依赖插件**：[NCM Tweaks](https://github.com/eepytofu/ncm-tweaks)（`ncm-tweaks`，修复歌词同步偏移）
- **本地对齐服务端（可选）**：Windows 64 位（免安装绿色版）或 Python `>= 3.10, < 3.13`（源码运行）
- **FFmpeg（可选）**：**在线播放无需 FFmpeg**；仅在本地未加密音频文件对齐时需要安装并加入系统 `PATH`

### 方式一：BetterNCM 插件商店（推荐）
1. 安装并启用 [BetterNCM](https://github.com/MicroCBer/BetterNCM)。
2. 打开插件商店，搜索 **LyricAligner** 并安装。

### 方式二：手动安装
1. 前往 [GitHub Releases](https://github.com/SUlTlUS/LyricAligner/releases) 下载最新版本的 `LyricAligner-*.plugin`。
2. 将 `.plugin` 文件放入 BetterNCM 的 `plugins` 目录。
3. 重启网易云音乐即可生效。仅使用纯前端音素预测与 AMLL 歌词库时，无需启动本地服务。

### 可选：启动本地对齐服务端
- **Windows 安装包（推荐）**：前往 [GitHub Releases](https://github.com/SUlTlUS/LyricAligner/releases) 下载 `LyricAlignerServer-win-Setup.exe`，按向导完成安装（支持 Velopack 增量自动更新）。
- **绿色免安装版**：前往 [GitHub Releases](https://github.com/SUlTlUS/LyricAligner/releases) 下载 `LyricAlignerServer-win-Portable.zip`，解压后双击运行 `LyricAlignerServer.exe`（重复启动会自动唤起控制台）。
- **源码运行**：安装 Python `>= 3.10, < 3.13`，执行 `pip install -r server/requirements.txt`（如需日文汉字读音拆分，可另装 `sudachipy` 与 `sudachidict-core`），然后运行 `server/start.ps1`。
- 首次启动且未安装模型时，会自动打开 Web 控制台，点击 **「导入 / 下载模型」** 获取 HubertFA 或人声分离模型即可热加载生效。

## 在线与本地音频说明

- **在线模式**：仅处理客户端正常播放时提供的 `AudioData` 缓冲（48 kHz 双声道 Int16），结合 `AudioData.pts` 切分歌词行后送至本机 `127.0.0.1` `/pcm`，**音频不落盘，不读取或解密 `.uc`**。
- **本地模式**：仅读取网易云音乐识别为 `trackFileType === 'local'` 且未加密（`!encryptFile`）的音频文件，不解密 `.ncm` 等加密文件。

## 本地开发与构建

```powershell
# 运行插件回归测试
npm test

# 构建 dist/ 并打包 LyricAligner-<version>.plugin
npm run build

# 运行服务端单元测试
python server/test_engines.py

# 打包 Windows 服务端绿色版（输出至 server/dist/LyricAlignerServer-win64.zip）
.\server\build_exe.ps1
```

## 致谢与协议

- **LyricAligner** 插件与服务端代码基于 **MIT License** 开源，详见 [LICENSE](LICENSE)；版本契约见 [version.json](version.json)，第三方组件与源码来源声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
- **预训练模型权重**：本插件与服务端**不包含也不再分发任何预训练模型权重**（包括 HubertFA、SOFA、UVR/MDX-Net、Mel-Band-RoFormer、Sherpa-ONNX、WhisperX）。

本项目在开发过程中参考或使用了以下优秀开源项目与依赖：
- [BetterNCM](https://github.com/MicroCBer/BetterNCM)
- [amll-dev/applemusic-like-lyrics](https://github.com/amll-dev/applemusic-like-lyrics)（AMLL TTML DB）
- [wolfgitpr/HubertFA](https://github.com/wolfgitpr/HubertFA)（Apache-2.0）
- [UVR / MDX-Net](https://github.com/Anjok07/ultimatevocalremovergui)（MIT）
- [qiuqiao/SOFA](https://github.com/qiuqiao/SOFA)（实验性，协议见上游仓库）
- [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（Apache-2.0，实验性）
- [m-bain/whisperX](https://github.com/m-bain/whisperX) / [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper)（BSD / MIT，计划支持）
- SudachiPy / sudachidict_core（Apache-2.0）、ONNX Runtime（MIT）、NumPy / SciPy（BSD）、pypinyin（MIT）
- FFmpeg（仅在本地音频文件对齐时通过系统 `PATH` 外部调用，遵循其原项目 LGPL/GPL 协议）
