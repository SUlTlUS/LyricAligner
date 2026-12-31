"""Multi-engine forced alignment router: HubertFA, SOFA, Sherpa-ONNX, WhisperX."""
import importlib.util
import json
import os
import re
import threading
from pathlib import Path

import numpy as np
import onnxruntime as ort
from scipy.signal import resample_poly

from separator import VocalSeparator

DEFAULT_CONFIG = {
    'port': 19764,
    'engine': 'auto',
    'primarySingingEngine': 'hubertfa',
    'vocalSeparation': False,
    'vocalModel': '',
    'autoFallbackMultilingual': True,
    'autoFallbackRap': True,
    'fallbackEngine': 'sherpa',
    'hideTrayIcon': False,
}

VALID_ENGINES = ('auto', 'hubertfa', 'sofa', 'sherpa', 'whisperx')
VALID_PRIMARY = ('hubertfa', 'sofa')
VALID_FALLBACK = ('sherpa', 'whisperx')

# Tokenize Latin-extended (English/French), Korean Hangul, Japanese kana, and CJK characters.
_MULTILANG_TOKEN_RE = re.compile(
    r"[A-Za-z\u00C0-\u024F]+(?:'[A-Za-z\u00C0-\u024F]+)*"
    r"|[\u3040-\u30ff][ゃゅょぁぃぅぇぉゎャュョァィゥェォヮっッー]*"
    r"|[\uac00-\ud7af]"
    r"|[\u3400-\u9fff]"
)
_CJK_OR_HANGUL_RE = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]')
_LATIN_WORD_RE = re.compile(r"[A-Za-z\u00C0-\u024F]+(?:'[A-Za-z\u00C0-\u024F]+)*")


def is_rap_line(text, length_ms):
    """Detect high-density rapid lyric lines (rap / fast singing)."""
    if not text or not length_ms or length_ms < 800:
        return False
    dur_sec = max(0.8, float(length_ms) / 1000.0)
    words = _LATIN_WORD_RE.findall(text)
    cjk_chars = _CJK_OR_HANGUL_RE.findall(text)
    words_per_sec = len(words) / dur_sec
    cjk_per_sec = len(cjk_chars) / dur_sec
    return words_per_sec >= 4.2 or cjk_per_sec >= 6.8


def _norm_token(s):
    return re.sub(r"[^a-z0-9\u00c0-\u024f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+", '', str(s or '').lower())


def align_recognized_to_lyric(text, rec_tokens, offset_ms, dur_ms):
    """Project recognized ASR word/char timestamps onto target lyric tokens via monotonic DP."""
    lyric_tokens = [
        (m.start(), m.end(), m.group(0), _norm_token(m.group(0)))
        for m in _MULTILANG_TOKEN_RE.finditer(str(text or ''))
    ]
    if not lyric_tokens or dur_ms <= 0:
        return []
    max_end = int(offset_ms) + int(dur_ms)
    n = len(lyric_tokens)

    cleaned_rec = []
    for item in rec_tokens or []:
        rt = _norm_token(item.get('text', ''))
        rs = int(item.get('start_ms', offset_ms))
        re_ = int(item.get('end_ms', rs + 50))
        if not rt:
            continue
        rs = max(int(offset_ms), min(rs, max_end - 1))
        re_ = max(rs + 1, min(re_, max_end))
        cleaned_rec.append((rt, rs, re_))

    m = len(cleaned_rec)
    matched = []
    if m > 0:
        dp = [[0.0] * (m + 1) for _ in range(n + 1)]
        pick = [[0] * (m + 1) for _ in range(n + 1)]
        for i in range(1, n + 1):
            lt = lyric_tokens[i - 1][3]
            rel_i = (i - 1) / max(1, n)
            for j in range(1, m + 1):
                best = dp[i - 1][j]
                direction = 1  # skip lyric
                if dp[i][j - 1] > best:
                    best = dp[i][j - 1]
                    direction = 2  # skip rec
                rt = cleaned_rec[j - 1][0]
                if lt and rt and (lt == rt or (len(lt) >= 2 and len(rt) >= 2 and (lt in rt or rt in lt))):
                    rel_j = (j - 1) / max(1, m)
                    bonus = 10.0 if lt == rt else 6.0
                    score = dp[i - 1][j - 1] + bonus - abs(rel_i - rel_j) * 0.5
                    if score > best:
                        best = score
                        direction = 3  # match
                dp[i][j] = best
                pick[i][j] = direction
        i, j = n, m
        while i > 0 and j > 0:
            d = pick[i][j]
            if d == 3:
                matched.append((i - 1, j - 1))
                i -= 1
                j -= 1
            elif d == 1:
                i -= 1
            else:
                j -= 1
        matched.reverse()

    assigned = [None] * n
    for li, rj in matched:
        _, rs, re_ = cleaned_rec[rj]
        assigned[li] = (rs, re_)

    # Interpolate any unmatched spans between anchored timestamps.
    bounds = [(-1, int(offset_ms), int(offset_ms))]
    for li, rj in matched:
        _, rs, re_ = cleaned_rec[rj]
        bounds.append((li, rs, re_))
    bounds.append((n, max_end, max_end))

    for b in range(len(bounds) - 1):
        i0, _, end0 = bounds[b]
        i1, start1, _ = bounds[b + 1]
        gap_count = i1 - i0 - 1
        if gap_count <= 0:
            continue
        span_start = end0
        span_end = max(span_start + gap_count, start1)
        step = (span_end - span_start) / gap_count
        for k in range(gap_count):
            a = int(round(span_start + k * step))
            b_ms = int(round(span_start + (k + 1) * step))
            assigned[i0 + 1 + k] = (a, max(a + 1, b_ms))

    out = []
    prev_end = int(offset_ms)
    for idx, (sc, ec, surf, _) in enumerate(lyric_tokens):
        a, b_ms = assigned[idx]
        remaining = n - idx
        a = max(prev_end, min(int(a), max_end - remaining))
        b_ms = max(a + 1, min(int(b_ms), max_end - (remaining - 1)))
        prev_end = b_ms
        out.append({
            'text': surf,
            'start_ms': a,
            'end_ms': b_ms,
            'start_char': sc,
            'end_char': ec,
        })
    return out


def _ctc_viterbi_decode(logits, token_indices, offset_ms, dur_ms):
    """Simple monotonic CTC forced alignment fallback for SOFA models."""
    probs = logits
    if probs.ndim == 3:
        probs = probs[0]
    t_steps, _ = probs.shape
    if t_steps <= 0 or not token_indices:
        return []
    # Softmax in log space per frame.
    shifted = probs - np.max(probs, axis=1, keepdims=True)
    log_p = shifted - np.log(np.sum(np.exp(shifted), axis=1, keepdims=True) + 1e-12)
    expanded = [0]
    for tok in token_indices:
        expanded.append(tok)
        expanded.append(0)
    s_len = len(expanded)
    neg_inf = -1e18
    dp = np.full((t_steps, s_len), neg_inf, dtype=np.float64)
    back = np.zeros((t_steps, s_len), dtype=np.int32)
    dp[0, 0] = log_p[0, expanded[0]]
    if s_len > 1:
        dp[0, 1] = log_p[0, expanded[1]]
    for t in range(1, t_steps):
        for s in range(s_len):
            best = dp[t - 1, s]
            prev = s
            if s > 0 and dp[t - 1, s - 1] > best:
                best = dp[t - 1, s - 1]
                prev = s - 1
            if s > 1 and expanded[s] != 0 and expanded[s] != expanded[s - 2] and dp[t - 1, s - 2] > best:
                best = dp[t - 1, s - 2]
                prev = s - 2
            dp[t, s] = best + log_p[t, expanded[s]]
            back[t, s] = prev
    end_s = s_len - 1 if dp[t_steps - 1, s_len - 1] >= dp[t_steps - 1, max(0, s_len - 2)] else max(0, s_len - 2)
    path = [0] * t_steps
    cur = end_s
    for t in range(t_steps - 1, -1, -1):
        path[t] = cur
        cur = int(back[t, cur])
    spans = []
    ms_per_frame = dur_ms / max(1, t_steps)
    for k in range(len(token_indices)):
        state_idx = 2 * k + 1
        frames = [t for t, st in enumerate(path) if st == state_idx]
        if frames:
            a = int(round(offset_ms + frames[0] * ms_per_frame))
            b = int(round(offset_ms + (frames[-1] + 1) * ms_per_frame))
        else:
            frac_a = k / len(token_indices)
            frac_b = (k + 1) / len(token_indices)
            a = int(round(offset_ms + frac_a * dur_ms))
            b = int(round(offset_ms + frac_b * dur_ms))
        spans.append((a, max(a + 1, b)))
    return spans


class EngineManager:
    """Coordinates vocal separation, config persistence, and multi-engine alignment."""

    def __init__(self, root: Path, align_module):
        self.root = Path(root)
        self._align_mod = align_module
        self.models_root = self.root / 'models'
        self.sofa_dir = self.models_root / 'sofa'
        self.sherpa_dir = self.models_root / 'sherpa'
        self.whisper_dir = self.models_root / 'whisper'
        for d in (self.sofa_dir, self.sherpa_dir, self.whisper_dir):
            d.mkdir(parents=True, exist_ok=True)
        self.separator = VocalSeparator(self.models_root / 'vocal')
        self.config_path = self.root / 'engine_config.json'
        self._lock = threading.Lock()
        self._sofa_cache = None
        self._sherpa_recognizer = None
        self._whisper_model = None
        self._config = dict(DEFAULT_CONFIG)
        self._load_config()

    def _load_config(self):
        try:
            if not self.config_path.is_file():
                return
            raw = json.loads(self.config_path.read_text('utf-8'))
            if isinstance(raw, dict):
                self._apply_config_dict(raw)
        except Exception:
            pass

    def _apply_config_dict(self, patch):
        if 'port' in patch:
            try:
                p = int(patch['port'])
                if 1024 <= p <= 65535:
                    self._config['port'] = p
            except (TypeError, ValueError):
                pass
        if patch.get('engine') in VALID_ENGINES:
            self._config['engine'] = patch['engine']
        if patch.get('primarySingingEngine') in VALID_PRIMARY:
            self._config['primarySingingEngine'] = patch['primarySingingEngine']
        if patch.get('fallbackEngine') in VALID_FALLBACK:
            self._config['fallbackEngine'] = patch['fallbackEngine']
        if 'vocalSeparation' in patch:
            self._config['vocalSeparation'] = bool(patch['vocalSeparation'])
        if 'vocalModel' in patch and isinstance(patch['vocalModel'], str):
            self._config['vocalModel'] = patch['vocalModel'].strip()[:120]
        if 'autoFallbackMultilingual' in patch:
            self._config['autoFallbackMultilingual'] = bool(patch['autoFallbackMultilingual'])
        if 'autoFallbackRap' in patch:
            self._config['autoFallbackRap'] = bool(patch['autoFallbackRap'])
        if 'hideTrayIcon' in patch:
            self._config['hideTrayIcon'] = bool(patch['hideTrayIcon'])

    def _save_config_locked(self):
        try:
            tmp = self.config_path.with_suffix('.tmp')
            tmp.write_text(json.dumps(self._config, ensure_ascii=False, indent=2), 'utf-8')
            os.replace(tmp, self.config_path)
        except Exception:
            pass

    def get_config(self):
        with self._lock:
            return dict(self._config)

    def update_config(self, patch):
        if not isinstance(patch, dict):
            return self.get_config()
        with self._lock:
            self._apply_config_dict(patch)
            self._save_config_locked()
            return dict(self._config)

    def _sofa_files(self):
        onnx_files = sorted(self.sofa_dir.glob('*.onnx'))
        vocab_file = self.sofa_dir / 'vocab.json'
        return onnx_files, vocab_file

    def _sherpa_files(self):
        onnx_files = sorted(self.sherpa_dir.glob('*.onnx'))
        tokens_file = self.sherpa_dir / 'tokens.txt'
        return onnx_files, tokens_file

    def _has_pkg(self, name):
        try:
            return importlib.util.find_spec(name) is not None
        except Exception:
            return False

    def engine_statuses(self):
        sofa_onnx, sofa_vocab = self._sofa_files()
        sofa_ready = bool(sofa_onnx and sofa_vocab.is_file())

        sherpa_pkg = self._has_pkg('sherpa_onnx')
        sherpa_onnx, sherpa_tokens = self._sherpa_files()
        sherpa_ready = bool(sherpa_pkg and sherpa_onnx and sherpa_tokens.is_file())

        whisperx_pkg = self._has_pkg('whisperx')
        faster_pkg = self._has_pkg('faster_whisper')
        whisper_ready = bool(whisperx_pkg or faster_pkg)

        if sofa_ready:
            sofa_detail = f'{sofa_onnx[0].name}'
        elif not sofa_onnx and not sofa_vocab.is_file():
            sofa_detail = '请放入 *.onnx 与 vocab.json 到 models/sofa/'
        elif not sofa_onnx:
            sofa_detail = '缺少 *.onnx（models/sofa/）'
        else:
            sofa_detail = '缺少 vocab.json（models/sofa/）'

        if sherpa_ready:
            sherpa_detail = f'{sherpa_onnx[0].name}'
        elif not sherpa_pkg:
            sherpa_detail = '未安装 sherpa-onnx（可选）'
        else:
            sherpa_detail = '请放入 *.onnx 与 tokens.txt 到 models/sherpa/'

        if whisperx_pkg:
            whisper_detail = 'whisperx 已就绪'
        elif faster_pkg:
            whisper_detail = 'faster-whisper 已就绪'
        else:
            whisper_detail = '未安装 whisperx / faster-whisper（可选）'

        hfa_model = self.root / '1218_hfa_model_new_dict' / 'model.onnx'
        hfa_ready = hfa_model.is_file()
        hfa_detail = '本地模型已就绪' if hfa_ready else '请从官方下载 model.onnx 到 1218_hfa_model_new_dict/'

        return {
            'hubertfa': {
                'id': 'hubertfa',
                'label': 'HubertFA',
                'ready': hfa_ready,
                'languages': ['zh', 'en', 'ja'],
                'detail': hfa_detail,
                'modelsDir': str(self.root / '1218_hfa_model_new_dict'),
            },
            'sofa': {
                'id': 'sofa',
                'label': 'SOFA',
                'ready': sofa_ready,
                'languages': ['zh', 'en', 'ja', 'ko', 'fr'],
                'detail': sofa_detail,
                'modelsDir': str(self.sofa_dir),
            },
            'sherpa': {
                'id': 'sherpa',
                'label': 'Sherpa-ONNX',
                'ready': sherpa_ready,
                'languages': ['zh', 'en', 'ja', 'ko', 'fr'],
                'detail': sherpa_detail,
                'modelsDir': str(self.sherpa_dir),
            },
            'whisperx': {
                'id': 'whisperx',
                'label': 'WhisperX',
                'ready': whisper_ready,
                'languages': ['zh', 'en', 'ja', 'ko', 'fr'],
                'detail': whisper_detail,
                'modelsDir': str(self.whisper_dir),
            },
        }

    def status(self):
        cfg = self.get_config()
        return {
            'engineConfig': cfg,
            'engines': self.engine_statuses(),
            'vocalSeparator': self.separator.status(cfg.get('vocalModel', '')),
        }

    def resolve_engine(self, lang='zh', text='', length_ms=0, is_rap=False):
        cfg = self.get_config()
        statuses = self.engine_statuses()
        mode = cfg['engine']
        multilang_need = lang in ('ko', 'fr')
        rap_need = bool(is_rap) or is_rap_line(text, length_ms)

        def pick_ready(preferred, order):
            if statuses.get(preferred, {}).get('ready'):
                return preferred
            for name in order:
                if statuses.get(name, {}).get('ready'):
                    return name
            return 'hubertfa'

        if mode != 'auto':
            if statuses.get(mode, {}).get('ready'):
                return mode
            if lang in ('zh', 'en', 'ja', 'auto'):
                return 'hubertfa'
            return mode

        if multilang_need or rap_need:
            fb = cfg['fallbackEngine']
            other = 'whisperx' if fb == 'sherpa' else 'sherpa'
            if statuses.get(fb, {}).get('ready'):
                return fb
            if statuses.get(other, {}).get('ready'):
                return other
            if lang in ('ko', 'fr') and statuses.get('sofa', {}).get('ready'):
                return 'sofa'
            return pick_ready(cfg['primarySingingEngine'], ('hubertfa',))

        return pick_ready(cfg['primarySingingEngine'], ('hubertfa',))

    def _run_sofa(self, wave, text, offset_ms, lang):
        sofa_onnx, sofa_vocab = self._sofa_files()
        if not sofa_onnx or not sofa_vocab.is_file():
            raise RuntimeError('SOFA model or vocab.json missing')
        with self._lock:
            if self._sofa_cache is None or self._sofa_cache['name'] != sofa_onnx[0].name:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = 4
                session = ort.InferenceSession(str(sofa_onnx[0]), opts, providers=['CPUExecutionProvider'])
                vocab_data = json.loads(sofa_vocab.read_text('utf-8'))
                self._sofa_cache = {
                    'name': sofa_onnx[0].name,
                    'session': session,
                    'vocab_data': vocab_data,
                }
            entry = self._sofa_cache

        session = entry['session']
        inp = session.get_inputs()[0]
        dur_sec = len(wave) / 44100.0
        dur_ms = int(round(dur_sec * 1000))
        if len(inp.shape) == 3:
            # Mel-spectrogram input [1, n_mels, T]
            import librosa
            n_mels = inp.shape[1] if isinstance(inp.shape[1], int) and inp.shape[1] > 0 else 128
            mel = librosa.feature.melspectrogram(y=wave, sr=44100, n_fft=2048, hop_length=512, n_mels=n_mels)
            feat = np.log(np.maximum(mel, 1e-6))[None, :, :].astype(np.float32)
            outputs = session.run(None, {inp.name: feat})
        else:
            outputs = session.run(None, {inp.name: wave[None, :].astype(np.float32)})

        vocab_data = entry['vocab_data']
        vocab_map = vocab_data.get('vocab', vocab_data) if isinstance(vocab_data, dict) else {}
        tokens = self._align_mod.tokenize_line(text, lang_hint=lang)
        if not tokens:
            return []

        if len(outputs) >= 2 and isinstance(vocab_data, dict) and 'vocab' in vocab_data:
            from tools.decoder import AlignmentDecoder
            dec = AlignmentDecoder(vocab=vocab_data, sample_rate=44100, hop_size=441)
            ph_seq = ['SP']
            ph_idx_to_word = [-1]
            word_seq = []
            kept = []
            for sc, ec, surf, phs in tokens:
                w_idx = len(word_seq)
                word_seq.append(surf)
                kept.append((sc, ec, surf))
                for ph in phs:
                    ph_seq.append(ph)
                    ph_idx_to_word.append(w_idx)
                if ph_seq[-1] != 'SP':
                    ph_seq.append('SP')
                    ph_idx_to_word.append(-1)
            res, _ = dec.decode(
                ph_frame_logits=outputs[0],
                ph_edge_logits=outputs[1],
                wav_length=dur_sec,
                ph_seq=ph_seq,
                word_seq=word_seq,
                ph_idx_to_word_idx=ph_idx_to_word,
            )
            out = []
            prev_end = int(offset_ms)
            max_end = int(offset_ms) + dur_ms
            for (sc, ec, surf), w in zip(kept, res):
                a = max(prev_end, min(int(round(w.start * 1000)) + int(offset_ms), max_end - 1))
                b = max(a + 1, min(int(round(min(w.end, dur_sec) * 1000)) + int(offset_ms), max_end))
                prev_end = b
                out.append({'text': surf, 'start_ms': a, 'end_ms': b, 'start_char': sc, 'end_char': ec})
            return out

        # CTC fallback decoding
        idx_seq = []
        for _, _, _, phs in tokens:
            first = phs[0] if phs else ''
            tok_id = vocab_map.get(first, vocab_map.get(first.split('/')[-1], 0))
            idx_seq.append(int(tok_id))
        spans = _ctc_viterbi_decode(outputs[0], idx_seq, int(offset_ms), max(1, dur_ms))
        return [
            {'text': surf, 'start_ms': a, 'end_ms': b, 'start_char': sc, 'end_char': ec}
            for (sc, ec, surf, _), (a, b) in zip(tokens, spans)
        ]

    def _run_sherpa(self, wave, text, offset_ms, lang):
        import sherpa_onnx
        onnx_files, tokens_file = self._sherpa_files()
        if not onnx_files or not tokens_file.is_file():
            raise RuntimeError('Sherpa-ONNX model or tokens.txt missing')
        with self._lock:
            if self._sherpa_recognizer is None:
                model_path = str(onnx_files[0])
                tokens_path = str(tokens_file)
                if hasattr(sherpa_onnx.OfflineRecognizer, 'from_sense_voice'):
                    self._sherpa_recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                        model=model_path,
                        tokens=tokens_path,
                        language='' if lang == 'auto' else lang,
                        use_itn=False,
                    )
                elif hasattr(sherpa_onnx.OfflineRecognizer, 'from_paraformer'):
                    self._sherpa_recognizer = sherpa_onnx.OfflineRecognizer.from_paraformer(
                        paraformer=model_path,
                        tokens=tokens_path,
                    )
                else:
                    raise RuntimeError('Unsupported sherpa_onnx recognizer API')
            recognizer = self._sherpa_recognizer

        audio_16k = resample_poly(wave.astype(np.float32), 160, 441).astype(np.float32)
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, audio_16k)
        recognizer.decode_stream(stream)
        res = stream.result
        rec_tokens = []
        raw_tokens = getattr(res, 'tokens', []) or []
        raw_ts = getattr(res, 'timestamps', []) or []
        dur_ms = int(round(len(wave) / 44100.0 * 1000))
        for i, tok in enumerate(raw_tokens):
            t_start = int(round((float(raw_ts[i]) if i < len(raw_ts) else 0.0) * 1000)) + int(offset_ms)
            t_end = (
                int(round(float(raw_ts[i + 1]) * 1000)) + int(offset_ms)
                if i + 1 < len(raw_ts)
                else int(offset_ms) + dur_ms
            )
            rec_tokens.append({'text': tok, 'start_ms': t_start, 'end_ms': max(t_start + 1, t_end)})
        return align_recognized_to_lyric(text, rec_tokens, int(offset_ms), dur_ms)

    def _run_whisperx(self, wave, text, offset_ms, lang):
        audio_16k = resample_poly(wave.astype(np.float32), 160, 441).astype(np.float32)
        dur_ms = int(round(len(wave) / 44100.0 * 1000))
        language = None if lang == 'auto' else lang
        rec_tokens = []
        if self._has_pkg('whisperx'):
            import whisperx
            with self._lock:
                if self._whisper_model is None:
                    self._whisper_model = whisperx.load_model('base', 'cpu', compute_type='int8', download_root=str(self.whisper_dir))
                model = self._whisper_model
            result = model.transcribe(audio_16k, language=language)
            align_lang = result.get('language') or language or 'en'
            model_a, meta = whisperx.load_align_model(language_code=align_lang, device='cpu', model_dir=str(self.whisper_dir))
            aligned = whisperx.align(result['segments'], model_a, meta, audio_16k, 'cpu')
            for seg in aligned.get('segments', []):
                for w in seg.get('words', []):
                    if 'start' in w and 'end' in w:
                        rec_tokens.append({
                            'text': w.get('word', ''),
                            'start_ms': int(round(w['start'] * 1000)) + int(offset_ms),
                            'end_ms': int(round(w['end'] * 1000)) + int(offset_ms),
                        })
        else:
            from faster_whisper import WhisperModel
            with self._lock:
                if self._whisper_model is None:
                    self._whisper_model = WhisperModel('base', device='cpu', compute_type='int8', download_root=str(self.whisper_dir))
                model = self._whisper_model
            segments, _ = model.transcribe(audio_16k, language=language, word_timestamps=True)
            for seg in segments:
                for w in seg.words or []:
                    rec_tokens.append({
                        'text': w.word,
                        'start_ms': int(round(w.start * 1000)) + int(offset_ms),
                        'end_ms': int(round(w.end * 1000)) + int(offset_ms),
                    })
        return align_recognized_to_lyric(text, rec_tokens, int(offset_ms), dur_ms)

    def align_audio(self, wave_44k_mono, text, offset_ms, length_ms, lang='zh', is_rap=False, en_syllables=True):
        """Optionally separate vocals, route to the selected engine, and align.

        Returns (tokens, used_engine, vocal_used).
        """
        cfg = self.get_config()
        wave = np.asarray(wave_44k_mono, dtype=np.float32).reshape(-1)
        vocal_used = False
        if cfg['vocalSeparation'] and self.separator.list_models():
            wave, vocal_used = self.separator.separate_vocals(wave, cfg.get('vocalModel', ''))

        engine = self.resolve_engine(lang=lang, text=text, length_ms=length_ms, is_rap=is_rap)
        try:
            if engine == 'hubertfa':
                tokens = self._align_mod.align(
                    wave, text, int(offset_ms),
                    lang=lang if lang in ('zh', 'en', 'ja') else 'zh',
                    en_syllables=en_syllables,
                )
            elif engine == 'sofa':
                tokens = self._run_sofa(wave, text, int(offset_ms), lang)
            elif engine == 'sherpa':
                tokens = self._run_sherpa(wave, text, int(offset_ms), lang)
            elif engine == 'whisperx':
                tokens = self._run_whisperx(wave, text, int(offset_ms), lang)
            else:
                engine = 'hubertfa'
                tokens = self._align_mod.align(
                    wave, text, int(offset_ms),
                    lang=lang if lang in ('zh', 'en', 'ja') else 'zh',
                    en_syllables=en_syllables,
                )
        except Exception:
            if engine != 'hubertfa' and lang in ('zh', 'en', 'ja', 'auto'):
                engine = 'hubertfa'
                tokens = self._align_mod.align(
                    wave, text, int(offset_ms),
                    lang=lang if lang in ('zh', 'en', 'ja') else 'zh',
                    en_syllables=en_syllables,
                )
            else:
                raise
        return tokens, engine, vocal_used
