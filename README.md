# LyricAligner

独立 BetterNCM 歌词逐字对齐插件（支持网易云音乐 `>= 3.1.11`）。自带纯前端音素时长预测（无需后端即可零延迟工作），连接本地回环对齐服务后可对**在线歌曲播放缓冲及本地未加密音频**执行真实歌声强制对齐，支持**中文、英文、日文、韩语、法语及高速说唱**。

## 快速开始

1. 安装 `LyricAligner-0.3.0.plugin`（仅含 `manifest.json`、`main.js`、`LICENSE`，不打包任何模型或 Python 环境）。仅使用前端音素预测时，无需启动本地服务。
2. 如需真实音频逐字对齐，支持两种方式启动服务端：
   - **绿色打包版（推荐普通用户）**：使用 `server/build_exe.ps1` 构建（PyInstaller `--onedir`），解压后双击 `LyricAlignerServer.exe`（重复启动会自动唤起控制台）。
   - **源码运行**：安装 Python `>=3.10,<3.13` 并执行 `pip install -r server/requirements.txt`（如需日文汉字读音拆分，可另装 `sudachipy` 与 `sudachidict-core`），然后双击或运行 `server/start.ps1`。
   - 首次未安装模型时会自动弹出控制台 `http://127.0.0.1:<端口>/`（默认 `19764`，支持自定义端口与托盘开机自启），点击 **「导入 / 下载模型」** 获取 HubertFA / 人声分离模型并热加载生效。
   - **在线播放无需 FFmpeg**；仅本地未加密音频文件对齐需要安装 `FFmpeg` 并加入系统 `PATH`。
3. 官方逐字歌词与 AMLL 逐字歌词始终优先且不重复推理；如需用于网易云原生歌词页或其他歌词插件，可在插件设置中开启 **「拦截网易云底层歌词 API（通用模式）」**（默认关闭，实时生效）。

## 核心特性

1. **纯前端音素预测（零延迟 · 离线可用）**：
   - **中文**：覆盖 `U+4E00..U+9FA5` 全部 20,902 字的拼音长韵母/零声母位图，权重与后端一致。
   - **英文**：精简 CMUdict 高频/不规则词权重表 + 音节估算。
   - **日文**：优先使用网易云罗马音歌词（`romanLyric`）做单调锚点对齐分配汉字音拍；缺少罗马音且后端在线时，按需向 `/predict` 借用 SudachiPy 补齐，离线静默回退。
   - **韩语 / 法语**：韩文收音/复合元音分解与法语音节权重规则。
   - 底部「歌词来源」会明确区分 **`LyricAligner(音素)`**、**`LyricAligner(模型) / LyricAligner(音素)`**、**`LyricAligner(模型)`** 与 **`LyricAligner(模型 · 旧版缓存)`**。
2. **四级缓存优先级与防回跳更新**：
   - 优先级：**当前 `v4` 缓存 > 同歌重复句等比复用 > 旧版缓存 > 前端音素预测**。
   - 新版 `v4` 缓存写入后自动清理该曲旧版缓存，设置页提供「清除旧版缓存」与「清空全部缓存」。
   - 更新时跳过当前正在演唱的行，防止高亮中途跳变；预测结果不写入持久缓存。
3. **非歌词信息过滤**：自动跳过作词/作曲/编曲等制作信息、`by` 署名、纯音乐/版权/平台声明、括号段落标记以及开头 `歌名 - 歌手` 标题行。
4. **队列下一首本地歌曲后台预对齐**（默认开启）：播放空闲时预先对齐队列下一首未加密本地音频并写入内存缓存。
5. **通用歌词 API 拦截模式（可选）**：开启后拦截 `/api/song/lyric(/v1)` 与 `/api/cloud/lyric/get`，按 **官方 YRC > AMLL TTML DB > 四级缓存/预测** 顺序注入逐字歌词（支持翻译与罗马音，不覆盖官方逐字歌词，命中 AMLL 则跳过本地推理）。
6. **版本契约与依赖自检**：通过 `version.json` 统一管理插件与服务端版本及 `API v1` 兼容范围，控制台「环境自检」自动检查 Python 版本与核心依赖（`server/requirements.txt`），并在服务状态中实时显示已连接插件的兼容性。
7. **多引擎与可选人声分离前置（服务端）**：
   - **HubertFA**（默认主引擎，中/英/日）
   - **MDX-Net / Mel-Band-RoFormer ONNX**（可选人声分离前置，不限语种，适合摇滚/电音/重鼓点；模型放入 `HubertFA/models/vocal/`）
   - **SOFA**（实验性，暂需已导出 ONNX）、**Sherpa-ONNX**（实验性，需另装依赖）、**WhisperX**（计划支持，需另装依赖）

## 在线与本地音频合规说明

- 在线模式只处理客户端正常播放时提供的 `AudioData` 缓冲（48 kHz 双声道 Int16），结合 `AudioData.pts` 切分歌词行后送至本机 `127.0.0.1` `/pcm`，**音频不落盘，不读取或解密 `.uc`**。
- 本地模式仅读取网易云音乐识别为 `trackFileType === 'local'` 且未加密（`!encryptFile`）的音频文件，不解密 `.ncm` 等加密文件。
- 仅监听本机回环地址 `127.0.0.1`，可在控制台「模型说明」弹窗查看各可选模型的官方下载地址。

## 开源协议与第三方声明

- **LyricAligner 插件与服务端代码**：**MIT License**，详见 [LICENSE](LICENSE)。版本契约见 [version.json](version.json)，Python 依赖见 [server/requirements.txt](server/requirements.txt)，第三方组件与源码来源声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
- **核心运行依赖**：**NumPy** / **SciPy**（BSD）、**ONNX Runtime**（MIT）、**pypinyin**（MIT）。
- **预训练模型权重**：本插件与服务端**不包含也不再分发任何预训练模型权重**（包括 HubertFA、SOFA、UVR/MDX-Net、Mel-Band-RoFormer、Sherpa-ONNX、WhisperX）。
- **可选上游项目与依赖**：
  - [wolfgitpr/HubertFA](https://github.com/wolfgitpr/HubertFA)：Apache-2.0
  - [qiuqiao/SOFA](https://github.com/qiuqiao/SOFA)：见上游仓库协议（实验性）
  - SudachiPy / sudachidict_core：Apache-2.0
  - [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)：Apache-2.0（实验性）
  - [m-bain/whisperX](https://github.com/m-bain/whisperX) / [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper)：BSD / MIT（计划支持）
  - [UVR / MDX-Net](https://github.com/Anjok07/ultimatevocalremovergui)：MIT
  - FFmpeg：由服务端通过系统 `PATH` 外部调用（启用 `-protocol_whitelist file`），遵循其原项目 LGPL/GPL 协议。

## 本地测试

- Python 单元测试：`python server/test_engines.py`
- 插件测试（需先启动本机服务以运行 `test-online.cjs`）：`node --test tests/test-online.cjs tests/test-pts.cjs tests/test-zero-delay.cjs`
