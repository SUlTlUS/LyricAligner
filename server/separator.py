"""Optional ONNX vocal separation frontend (MDX-Net & Mel-Band-RoFormer)."""
import threading
from pathlib import Path

import numpy as np
import onnxruntime as ort

_MDX_DIM_F_TO_NFFT = {
    2048: 4096,
    3072: 6144,
    3840: 7680,
}


def _stft_channel(signal, n_fft, hop, window):
    pad = n_fft // 2
    padded = np.pad(signal, (pad, pad), mode='reflect')
    if len(padded) < n_fft:
        padded = np.pad(padded, (0, n_fft - len(padded)), mode='constant')
    n_frames = 1 + (len(padded) - n_fft) // hop
    # Strided framing avoids copying large intermediate arrays.
    strides = (padded.strides[0] * hop, padded.strides[0])
    frames = np.lib.stride_tricks.as_strided(
        padded, shape=(n_frames, n_fft), strides=strides
    )
    windowed = frames * window[None, :]
    spec = np.fft.rfft(windowed, n=n_fft, axis=1)  # (n_frames, n_fft // 2 + 1)
    return spec.T.astype(np.complex64, copy=False)


def _istft_channel(spec, n_fft, hop, window, target_len):
    n_frames = spec.shape[1]
    out_len = n_fft + max(0, n_frames - 1) * hop
    out = np.zeros(out_len, dtype=np.float32)
    win_sq = np.zeros(out_len, dtype=np.float32)
    frames = np.fft.irfft(spec.T, n=n_fft, axis=1).astype(np.float32, copy=False)
    w_sq = (window * window).astype(np.float32, copy=False)
    for i in range(n_frames):
        pos = i * hop
        out[pos:pos + n_fft] += frames[i] * window
        win_sq[pos:pos + n_fft] += w_sq
    mask = win_sq > 1e-8
    out[mask] /= win_sq[mask]
    pad = n_fft // 2
    sliced = out[pad:pad + target_len]
    if len(sliced) < target_len:
        sliced = np.pad(sliced, (0, target_len - len(sliced)), mode='constant')
    return sliced


def _classify_input_shape(shape):
    """Classify an ONNX vocal-separation model as 'mdx' or 'roformer'."""
    if not isinstance(shape, (list, tuple)):
        return 'unknown', {}
    if len(shape) == 4:
        dim_f = shape[2] if isinstance(shape[2], int) and shape[2] > 0 else 3072
        dim_t = shape[3] if isinstance(shape[3], int) and shape[3] > 0 else 256
        n_fft = _MDX_DIM_F_TO_NFFT.get(dim_f, dim_f * 2)
        return 'mdx', {'dim_f': dim_f, 'dim_t': dim_t, 'n_fft': n_fft, 'hop': 1024}
    if len(shape) == 3:
        chunk_samples = shape[2] if isinstance(shape[2], int) and shape[2] > 0 else 44100 * 8
        return 'roformer', {'chunk_samples': chunk_samples}
    return 'unknown', {}


class VocalSeparator:
    """Lazy CPU ONNX Runtime vocal separator with graceful passthrough fallback."""

    def __init__(self, models_dir: Path):
        self.models_dir = Path(models_dir)
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._cached = None  # dict with name, session, kind, input_name, output_name, spec

    def list_models(self):
        try:
            self.models_dir.mkdir(parents=True, exist_ok=True)
            return sorted(p.name for p in self.models_dir.glob('*.onnx') if p.is_file())
        except OSError:
            return []

    def resolve_model_name(self, preferred=''):
        models = self.list_models()
        if not models:
            return ''
        if preferred and preferred in models:
            return preferred
        return models[0]

    def status(self, preferred=''):
        models = self.list_models()
        active = preferred if (preferred and preferred in models) else (models[0] if models else '')
        return {
            'ready': bool(models),
            'models': models,
            'activeModel': active,
            'modelsDir': str(self.models_dir),
            'supportedFormats': ['MDX-Net ONNX', 'Mel-Band-RoFormer ONNX'],
        }

    def _load_session(self, model_name):
        with self._lock:
            resolved = self.resolve_model_name(model_name)
            if not resolved:
                return None
            if self._cached and self._cached['name'] == resolved:
                return self._cached
            model_path = self.models_dir / resolved
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 4
            session = ort.InferenceSession(
                str(model_path), opts, providers=['CPUExecutionProvider']
            )
            inp = session.get_inputs()[0]
            out = session.get_outputs()[0]
            kind, spec = _classify_input_shape(inp.shape)
            if kind == 'unknown':
                raise ValueError(f'Unsupported vocal model input shape: {inp.shape}')
            self._cached = {
                'name': resolved,
                'session': session,
                'kind': kind,
                'input_name': inp.name,
                'output_name': out.name,
                'spec': spec,
            }
            return self._cached

    def _run_mdx(self, entry, stereo):
        spec = entry['spec']
        n_fft = spec['n_fft']
        hop = spec['hop']
        dim_f = spec['dim_f']
        dim_t = spec['dim_t']
        window = np.hanning(n_fft).astype(np.float32)

        spec_l = _stft_channel(stereo[0], n_fft, hop, window)
        spec_r = _stft_channel(stereo[1], n_fft, hop, window)
        total_f, total_t = spec_l.shape
        out_l = np.zeros_like(spec_l, dtype=np.complex64)
        out_r = np.zeros_like(spec_r, dtype=np.complex64)
        weights = np.zeros(total_t, dtype=np.float32)

        step = max(1, dim_t // 2)
        fade = np.hanning(dim_t).astype(np.float32)
        if np.max(fade) <= 0:
            fade = np.ones(dim_t, dtype=np.float32)
        # Ensure edge frames stay nonzero.
        fade = np.maximum(fade, 1e-3)

        starts = list(range(0, max(1, total_t - dim_t + 1), step))
        if starts[-1] + dim_t < total_t:
            starts.append(max(0, total_t - dim_t))

        use_f = min(dim_f, total_f)
        session = entry['session']
        inp_name = entry['input_name']
        out_name = entry['output_name']

        for s in starts:
            e = min(s + dim_t, total_t)
            seg_t = e - s
            buf = np.zeros((1, 4, dim_f, dim_t), dtype=np.float32)
            buf[0, 0, :use_f, :seg_t] = spec_l[:use_f, s:e].real
            buf[0, 1, :use_f, :seg_t] = spec_l[:use_f, s:e].imag
            buf[0, 2, :use_f, :seg_t] = spec_r[:use_f, s:e].real
            buf[0, 3, :use_f, :seg_t] = spec_r[:use_f, s:e].imag
            pred = session.run([out_name], {inp_name: buf})[0]
            w = fade[:seg_t]
            out_l[:use_f, s:e] += (pred[0, 0, :use_f, :seg_t] + 1j * pred[0, 1, :use_f, :seg_t]) * w[None, :]
            out_r[:use_f, s:e] += (pred[0, 2, :use_f, :seg_t] + 1j * pred[0, 3, :use_f, :seg_t]) * w[None, :]
            weights[s:e] += w

        mask = weights > 1e-8
        out_l[:, mask] /= weights[None, mask]
        out_r[:, mask] /= weights[None, mask]

        voc_l = _istft_channel(out_l, n_fft, hop, window, stereo.shape[1])
        voc_r = _istft_channel(out_r, n_fft, hop, window, stereo.shape[1])
        return np.stack([voc_l, voc_r], axis=0)

    def _run_roformer(self, entry, stereo):
        chunk = entry['spec']['chunk_samples']
        total = stereo.shape[1]
        out = np.zeros_like(stereo, dtype=np.float32)
        weights = np.zeros(total, dtype=np.float32)

        step = max(1, chunk // 2)
        fade = np.hanning(chunk).astype(np.float32)
        fade = np.maximum(fade, 1e-3)

        starts = list(range(0, max(1, total - chunk + 1), step))
        if starts[-1] + chunk < total:
            starts.append(max(0, total - chunk))

        session = entry['session']
        inp_name = entry['input_name']
        out_name = entry['output_name']

        for s in starts:
            e = min(s + chunk, total)
            seg_len = e - s
            buf = np.zeros((1, 2, chunk), dtype=np.float32)
            buf[0, :, :seg_len] = stereo[:, s:e]
            pred = session.run([out_name], {inp_name: buf})[0]
            w = fade[:seg_len]
            out[:, s:e] += pred[0, :, :seg_len] * w[None, :]
            weights[s:e] += w

        mask = weights > 1e-8
        out[:, mask] /= weights[None, mask]
        return out

    def separate_vocals(self, wave_44k_mono, model_name=''):
        """Separate vocals from a 44.1 kHz mono float32 array.

        Returns (audio_1d_float32, did_separate).
        """
        wave = np.asarray(wave_44k_mono, dtype=np.float32).reshape(-1)
        if wave.size == 0:
            return wave, False
        try:
            entry = self._load_session(model_name)
            if entry is None:
                return wave, False
            stereo = np.stack([wave, wave], axis=0)
            if entry['kind'] == 'mdx':
                voc_stereo = self._run_mdx(entry, stereo)
            else:
                voc_stereo = self._run_roformer(entry, stereo)
            mono = (0.5 * (voc_stereo[0] + voc_stereo[1])).astype(np.float32, copy=False)
            if mono.size != wave.size:
                if mono.size > wave.size:
                    mono = mono[:wave.size]
                else:
                    mono = np.pad(mono, (0, wave.size - mono.size), mode='constant')
            if not np.all(np.isfinite(mono)) or np.max(np.abs(mono)) < 1e-5:
                return wave, False
            return mono, True
        except Exception:
            return wave, False
