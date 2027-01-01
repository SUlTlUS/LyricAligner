# Models (CC BY-NC-SA 4.0)

> **License Notice**: The model files in this directory are **NOT** covered by the repository root's MIT License.
> They are redistributed separately under **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)**:
> https://creativecommons.org/licenses/by-nc-sa/4.0/

## Attribution & Changes

- **Upstream source**: [cwuom/neri-lyric-alignment](https://github.com/cwuom/neri-lyric-alignment) (`lyric-alignment-v3`, `nla-t-v3.pte`)
- **Upstream license**: CC BY-NC-SA 4.0 (Attribution required, Non-Commercial use only, ShareAlike)
- **Changes made**: Converted from ExecuTorch `.pte` format to ONNX FP32 (`nla-t-v3-fp32.onnx`) and dynamically quantized INT8 (`nla-t-v3-int8.onnx`) using [SUlTlUS/pte-to-onnx](https://github.com/SUlTlUS/pte-to-onnx).

## Files

| File | Precision | Size (bytes) | SHA-256 |
| --- | --- | ---: | --- |
| `nla-t-v3-int8.onnx` | Dynamic INT8 | 2,275,112 | `45ED7A6B759DEFB6A9ADE3F361EA6ABD82B4AA1C283AEE58AA46890163D0B04D` |
| `nla-t-v3-fp32.onnx` | FP32 | 7,470,583 | `2C60DD79C93581600B33BBC6684D9CA32E87824773BF1DCDC160B670FC523663` |

## Usage

For in-process BetterNCM alignment, place `nla-t-v3-int8.onnx` (recommended for size and speed) together with `nla-pron-v3.bin` and `onnxruntime-web` runtime files into BetterNCM's `LyricAligner-models/` directory, or import `nla-t-v3-int8.onnx` directly from the plugin settings panel.

> **Redistribution Note**: These ONNX weights are **NonCommercial only** (CC BY-NC-SA 4.0). `nla-pron-v3.bin` is not included in this repository; anyone bundling or redistributing `nla-pron-v3.bin` alongside these models must also include upstream [`nla-NOTICE.txt`](https://github.com/cwuom/NeriPlayer/releases/download/lyric-alignment-v3/nla-NOTICE.txt) (SHA-256: `40e0a08363b68a79d689d2f4a877c320c5c748049e05de54b23573cdf55e5eab`).
