"""Self-contained, lazy-loaded HubertFA ONNX runtime for LyricAligner Server.

Derived from HubertFA (Apache-2.0, https://github.com/wolfgitpr/HubertFA).
Safe to import when no model weights are installed; dictionaries and ONNX
session load lazily on demand and hot-reload when model files change.
"""
import json
import re
import threading
from pathlib import Path

import numpy as np
import onnxruntime as ort
from pypinyin import lazy_pinyin

from hfa_tools.decoder import AlignmentDecoder
from hfa_tools.g2p import DictionaryG2P

ALIGN_VERSION = '3'

_LOCK = threading.Lock()
_ROOT = Path(__file__).resolve().parent / 'data'
_LOADED_MODEL_MTIME = None
_LOADED_VOCAB_MTIME = None

VOCAB = {}
DICTS = {}
session = None
dec = None

try:
    import sudachipy
    _JA_DICT = sudachipy.Dictionary()
    _JA_MODE = sudachipy.SplitMode.A
    _JA_TOKENIZER = (
        _JA_DICT.tokenizer(_JA_MODE)
        if hasattr(_JA_DICT, 'tokenizer')
        else _JA_DICT.create(_JA_MODE)
    )
except Exception:
    _JA_TOKENIZER = None


def init_root(data_dir: Path):
    """Point the runtime at a data directory without requiring models to exist."""
    global _ROOT, _LOADED_MODEL_MTIME, _LOADED_VOCAB_MTIME, VOCAB, DICTS, session, dec
    with _LOCK:
        _ROOT = Path(data_dir)
        _LOADED_MODEL_MTIME = None
        _LOADED_VOCAB_MTIME = None
        VOCAB = {}
        DICTS = {}
        session = None
        dec = None


def _model_dir() -> Path:
    return _ROOT / '1218_hfa_model_new_dict'


def reload_model():
    """Clear cached model/dict state so next call reloads from disk."""
    global _LOADED_MODEL_MTIME, _LOADED_VOCAB_MTIME, session, dec
    with _LOCK:
        _LOADED_MODEL_MTIME = None
        _LOADED_VOCAB_MTIME = None
        session = None
        dec = None


def ensure_loaded(load_session: bool = True) -> bool:
    """Lazily load dictionaries (and optionally ONNX session). Returns True if ready."""
    global _LOADED_MODEL_MTIME, _LOADED_VOCAB_MTIME, VOCAB, DICTS, session, dec
    model = _model_dir()
    vocab_path = model / 'vocab.json'
    onnx_path = model / 'model.onnx'

    if not vocab_path.is_file():
        return False

    try:
        vocab_mtime = vocab_path.stat().st_mtime_ns
    except OSError:
        return False

    with _LOCK:
        if _LOADED_VOCAB_MTIME != vocab_mtime or not DICTS:
            try:
                v = json.loads(vocab_path.read_text('utf-8'))
                dicts = {
                    lang: DictionaryG2P(lang, model / rel_path).dictionary
                    for lang, rel_path in v['dictionaries'].items()
                    if (model / rel_path).is_file()
                }
                VOCAB = v['vocab']
                DICTS = dicts
                _LOADED_VOCAB_MTIME = vocab_mtime
                # Force decoder refresh if vocab changed
                dec = AlignmentDecoder(vocab=v, sample_rate=44100, hop_size=441)
            except Exception:
                return False

        if not load_session:
            return bool(DICTS)

        if not onnx_path.is_file():
            return False

        try:
            onnx_mtime = onnx_path.stat().st_mtime_ns
        except OSError:
            return False

        if session is not None and dec is not None and _LOADED_MODEL_MTIME == onnx_mtime:
            return True

        try:
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 4
            session = ort.InferenceSession(str(onnx_path), opts, providers=['CPUExecutionProvider'])
            if dec is None:
                v = json.loads(vocab_path.read_text('utf-8'))
                dec = AlignmentDecoder(vocab=v, sample_rate=44100, hop_size=441)
            _LOADED_MODEL_MTIME = onnx_mtime
            return True
        except Exception:
            session = None
            _LOADED_MODEL_MTIME = None
            return False


def is_ready() -> bool:
    model = _model_dir()
    return (model / 'vocab.json').is_file() and (model / 'model.onnx').is_file()


_KANA_DIGRAPHS = {
    'キャ': 'kya', 'キュ': 'kyu', 'キョ': 'kyo', 'キェ': 'kye', 'キィ': 'kyi',
    'シャ': 'sha', 'シュ': 'shu', 'ショ': 'sho', 'シェ': 'she', 'シィ': 'shi',
    'チャ': 'cha', 'チュ': 'chu', 'チョ': 'cho', 'チェ': 'che', 'チィ': 'chi',
    'ニャ': 'nya', 'ニュ': 'nyu', 'ニョ': 'nyo', 'ニェ': 'nye', 'ニィ': 'nyi',
    'ヒャ': 'hya', 'ヒュ': 'hyu', 'ヒョ': 'hyo', 'ヒェ': 'hye', 'ヒィ': 'hyi',
    'ミャ': 'mya', 'ミュ': 'myu', 'ミョ': 'myo', 'ミェ': 'mye', 'ミィ': 'myi',
    'リャ': 'rya', 'リュ': 'ryu', 'リョ': 'ryo', 'リェ': 'rye', 'リィ': 'ryi',
    'ギャ': 'gya', 'ギュ': 'gyu', 'ギョ': 'gyo', 'ギェ': 'gye', 'ギィ': 'gyi',
    'ジャ': 'ja', 'ジュ': 'ju', 'ジョ': 'jo', 'ジェ': 'je', 'ジィ': 'ji',
    'ヂャ': 'ja', 'ヂュ': 'ju', 'ヂョ': 'jo', 'ヂェ': 'je', 'ヂィ': 'ji',
    'ビャ': 'bya', 'ビュ': 'byu', 'ビョ': 'byo', 'ビェ': 'bye', 'ビィ': 'byi',
    'ピャ': 'pya', 'ピュ': 'pyu', 'ピョ': 'pyo', 'ピェ': 'pye', 'ピィ': 'pyi',
    'ティ': 'ti', 'トゥ': 'tu', 'テュ': 'tyu', 'ディ': 'di', 'ドゥ': 'du', 'デュ': 'dyu',
    'ファ': 'fa', 'フィ': 'fi', 'フェ': 'fe', 'フォ': 'fo', 'フュ': 'fyu',
    'ウィ': 'wi', 'ウェ': 'we', 'ウォ': 'wo', 'ヴァ': 'va', 'ヴィ': 'vi', 'ヴ': 'vu', 'ヴェ': 've', 'ヴォ': 'vo',
    'ツァ': 'tsa', 'ツィ': 'tsi', 'ツェ': 'tse', 'ツォ': 'tso',
    'クァ': 'kwa', 'クィ': 'kwi', 'クェ': 'kwe', 'クォ': 'kwo',
    'グァ': 'gwa', 'グィ': 'gwi', 'グェ': 'gwe', 'グォ': 'gwo',
    'イェ': 'ye',
}
_KANA_SINGLES = {
    'ア': 'a', 'イ': 'i', 'ウ': 'u', 'エ': 'e', 'オ': 'o',
    'カ': 'ka', 'キ': 'ki', 'ク': 'ku', 'ケ': 'ke', 'コ': 'ko',
    'サ': 'sa', 'シ': 'shi', 'ス': 'su', 'セ': 'se', 'ソ': 'so',
    'タ': 'ta', 'チ': 'chi', 'ツ': 'tsu', 'テ': 'te', 'ト': 'to',
    'ナ': 'na', 'ニ': 'ni', 'ヌ': 'nu', 'ネ': 'ne', 'ノ': 'no',
    'ハ': 'ha', 'ヒ': 'hi', 'フ': 'fu', 'ヘ': 'he', 'ホ': 'ho',
    'マ': 'ma', 'ミ': 'mi', 'ム': 'mu', 'メ': 'me', 'モ': 'mo',
    'ヤ': 'ya', 'ユ': 'yu', 'ヨ': 'yo',
    'ラ': 'ra', 'リ': 'ri', 'ル': 'ru', 'レ': 're', 'ロ': 'ro',
    'ワ': 'wa', 'ヰ': 'i', 'ヱ': 'e', 'ヲ': 'o', 'ン': 'n',
    'ガ': 'ga', 'ギ': 'gi', 'グ': 'gu', 'ゲ': 'ge', 'ゴ': 'go',
    'ザ': 'za', 'ジ': 'ji', 'ズ': 'zu', 'ゼ': 'ze', 'ゾ': 'zo',
    'ダ': 'da', 'ヂ': 'ji', 'ヅ': 'zu', 'デ': 'de', 'ド': 'do',
    'バ': 'ba', 'ビ': 'bi', 'ブ': 'bu', 'ベ': 'be', 'ボ': 'bo',
    'パ': 'pa', 'ピ': 'pi', 'プ': 'pu', 'ペ': 'pe', 'ポ': 'po',
    'ヴ': 'vu', 'ヵ': 'ka', 'ヶ': 'ke',
    'ァ': 'a', 'ィ': 'i', 'ゥ': 'u', 'ェ': 'e', 'ォ': 'o',
    'ャ': 'ya', 'ュ': 'yu', 'ョ': 'yo', 'ヮ': 'wa',
}
_KANA_SMALL = set('ゃゅょぁぃぅぇぉゎャュョァィゥェォヮっッー')
_KANA_ONLY_RE = re.compile(r'^[\u3040-\u30ffー]+$')
_HAS_KANA_RE = re.compile(r'[\u3040-\u30ff]')
_TOKEN_RE = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*|[\u3040-\u30ff\u3400-\u9fff々〆ヵヶー]+")
_EN_WORD_RE = re.compile(r"^[A-Za-z]+(?:'[A-Za-z]+)*$")


def prefix_phones(lang, phones):
    out = []
    for ph in phones:
        if ph in ('SP', 'AP') or ph in VOCAB:
            out.append(ph)
        else:
            key = f'{lang}/{ph}'
            if key in VOCAB:
                out.append(key)
    return out


def _to_katakana(s):
    out = []
    for ch in s:
        code = ord(ch)
        if 0x3041 <= code <= 0x3096:
            out.append(chr(code + 0x60))
        else:
            out.append(ch)
    return ''.join(out)


def _lookup_ja_key(key):
    ja_dict = DICTS.get('ja', {})
    if key in ja_dict:
        return prefix_phones('ja', ja_dict[key])
    if key == 'fyu' and 'fu' in ja_dict and 'yu' in ja_dict:
        return prefix_phones('ja', ja_dict['fu'] + ja_dict['yu'])
    return []


def kana_to_ja_morae(kana_str):
    kata = _to_katakana(kana_str)
    i = 0
    n = len(kata)
    morae = []
    prev_vowel = ''
    while i < n:
        ch = kata[i]
        if ch == 'ッ':
            if morae and VOCAB.get('cl') is not None:
                morae.append(('ッ', ['cl']))
            i += 1
            continue
        if ch == 'ー':
            if prev_vowel and prev_vowel in DICTS.get('ja', {}):
                morae.append(('ー', prefix_phones('ja', DICTS['ja'][prev_vowel])))
            i += 1
            continue
        if i + 1 < n and kata[i:i + 2] in _KANA_DIGRAPHS:
            key = kata[i:i + 2]
            roma = _KANA_DIGRAPHS[key]
            phs = _lookup_ja_key(roma)
            if phs:
                morae.append((key, phs))
                last_ph = phs[-1].split('/')[-1]
                prev_vowel = last_ph if last_ph in ('a', 'i', 'u', 'e', 'o') else ''
            i += 2
            continue
        if ch in _KANA_SINGLES:
            roma = _KANA_SINGLES[ch]
            phs = _lookup_ja_key(roma)
            if phs:
                morae.append((ch, phs))
                last_ph = phs[-1].split('/')[-1]
                prev_vowel = last_ph if last_ph in ('a', 'i', 'u', 'e', 'o') else ''
        i += 1
    return morae


def _mora_phones(kana_str):
    phs = []
    for _, p in kana_to_ja_morae(kana_str):
        phs.extend(p)
    while phs and phs[0] == 'cl':
        phs.pop(0)
    while phs and phs[-1] == 'cl':
        phs.pop()
    return phs


def _split_kana_chunks(surface, base_offset):
    chunks = []
    i = 0
    n = len(surface)
    while i < n:
        start = i
        i += 1
        while i < n and surface[i] in _KANA_SMALL:
            i += 1
        piece = surface[start:i]
        phs = _mora_phones(piece)
        if phs:
            chunks.append((base_offset + start, base_offset + i, piece, phs))
    return chunks


def _lookup_en_word(word):
    en_dict = DICTS.get('en', {})
    lower = word.lower()
    if lower in en_dict:
        return prefix_phones('en', en_dict[lower])
    stripped = lower.strip("'")
    if stripped in en_dict:
        return prefix_phones('en', en_dict[stripped])
    if stripped.endswith("'s") and len(stripped) > 2:
        base = stripped[:-2]
        if base in en_dict:
            return prefix_phones('en', en_dict[base] + ['z'])
    return []


def _lookup_zh_char(ch):
    zh_dict = DICTS.get('zh', {})
    py_list = lazy_pinyin(ch)
    if not py_list:
        return []
    py = py_list[0].lower()
    if py in zh_dict:
        return prefix_phones('zh', zh_dict[py])
    alt = py.replace('ü', 'v')
    if alt in zh_dict:
        return prefix_phones('zh', zh_dict[alt])
    return []


def _split_ja_morpheme(surf, reading, m_start):
    if not reading:
        return []
    surf_kata = _to_katakana(surf)
    read_kata = _to_katakana(reading)
    n = len(surf)
    rn = len(read_kata)

    prefix_len = 0
    r_start = 0
    while (prefix_len < n and r_start < rn
           and _HAS_KANA_RE.match(surf[prefix_len])
           and surf_kata[prefix_len] == read_kata[r_start]
           and (prefix_len + 1 == n or r_start + 1 < rn)):
        prefix_len += 1
        r_start += 1

    s_end = n
    r_end = rn
    while (s_end > prefix_len and r_end > r_start
           and _HAS_KANA_RE.match(surf[s_end - 1])
           and surf_kata[s_end - 1] == read_kata[r_end - 1]
           and (s_end - 1 == prefix_len or r_end - 1 > r_start)):
        s_end -= 1
        r_end -= 1

    tokens = []
    if prefix_len > 0:
        tokens.extend(_split_kana_chunks(surf[:prefix_len], m_start))

    core_surf = surf[prefix_len:s_end]
    core_read = read_kata[r_start:r_end]
    if core_surf:
        if len(core_surf) == 1:
            phs = _mora_phones(core_read)
            if phs:
                tokens.append((m_start + prefix_len, m_start + s_end, core_surf, phs))
        else:
            raw_morae = kana_to_ja_morae(core_read)
            mora_units = []
            for _, p in raw_morae:
                if p == ['cl']:
                    if mora_units:
                        mora_units[-1] = mora_units[-1] + p
                    continue
                if p:
                    mora_units.append(list(p))
            k = len(core_surf)
            m_count = len(mora_units)
            if m_count >= k:
                prev_end = 0
                for i in range(k):
                    s_i = prev_end
                    e_i = m_count if i == k - 1 else max(s_i + 1, min(m_count - (k - 1 - i), round((i + 1) * m_count / k)))
                    phs = []
                    for u in mora_units[s_i:e_i]:
                        phs.extend(u)
                    while phs and phs[0] == 'cl':
                        phs.pop(0)
                    while phs and phs[-1] == 'cl':
                        phs.pop()
                    if phs:
                        tokens.append((m_start + prefix_len + i, m_start + prefix_len + i + 1, core_surf[i], phs))
                    prev_end = e_i
            else:
                phs = _mora_phones(core_read)
                if phs:
                    tokens.append((m_start + prefix_len, m_start + s_end, core_surf, phs))

    if s_end < n:
        tokens.extend(_split_kana_chunks(surf[s_end:], m_start + s_end))

    if not tokens:
        phs = _mora_phones(reading)
        if phs:
            tokens.append((m_start, m_start + n, surf, phs))
    return tokens


def _tokenize_ja_span(span, span_start):
    tokens = []
    if _JA_TOKENIZER is not None:
        for m in _JA_TOKENIZER.tokenize(span):
            surf = m.surface()
            if not surf:
                continue
            m_start = span_start + m.begin()
            if _KANA_ONLY_RE.match(surf):
                tokens.extend(_split_kana_chunks(surf, m_start))
            else:
                tokens.extend(_split_ja_morpheme(surf, m.reading_form() or '', m_start))
        return tokens
    i = 0
    n = len(span)
    while i < n:
        if _HAS_KANA_RE.match(span[i]) or span[i] == 'ー':
            s = i
            while i < n and (_HAS_KANA_RE.match(span[i]) or span[i] == 'ー'):
                i += 1
            tokens.extend(_split_kana_chunks(span[s:i], span_start + s))
        else:
            i += 1
    return tokens


_EN_SYLLABLE_EXCEPTIONS = {
    'beautiful': ('beau', 'ti', 'ful'),
    'tomorrow': ('to', 'mor', 'row'),
    'forever': ('for', 'ev', 'er'),
    'together': ('to', 'geth', 'er'),
    'remember': ('re', 'mem', 'ber'),
    'everything': ('ev', 'ery', 'thing'),
    'everyone': ('ev', 'ery', 'one'),
    'every': ('ev', 'ery'),
    'someone': ('some', 'one'),
    'something': ('some', 'thing'),
    'nothing': ('noth', 'ing'),
    'tonight': ('to', 'night'),
    'today': ('to', 'day'),
    'yesterday': ('yes', 'ter', 'day'),
    'heaven': ('heav', 'en'),
    'heavenly': ('heav', 'en', 'ly'),
    'people': ('peo', 'ple'),
    'memory': ('mem', 'o', 'ry'),
    'memories': ('mem', 'o', 'ries'),
    'melody': ('mel', 'o', 'dy'),
    'lonely': ('lone', 'ly'),
    'only': ('on', 'ly'),
    'always': ('al', 'ways'),
    'away': ('a', 'way'),
    'again': ('a', 'gain'),
    'against': ('a', 'gainst'),
    'because': ('be', 'cause'),
    'before': ('be', 'fore'),
    'behind': ('be', 'hind'),
    'between': ('be', 'tween'),
    'beyond': ('be', 'yond'),
    'already': ('al', 'read', 'y'),
    'another': ('an', 'oth', 'er'),
    'wonderful': ('won', 'der', 'ful'),
    'emotion': ('e', 'mo', 'tion'),
    'universe': ('u', 'ni', 'verse'),
    'paradise': ('par', 'a', 'dise'),
    'disappear': ('dis', 'ap', 'pear'),
    'running': ('run', 'ning'),
    'falling': ('fall', 'ing'),
    'dreaming': ('dream', 'ing'),
    'believing': ('be', 'liev', 'ing'),
    'believe': ('be', 'lieve'),
    'feeling': ('feel', 'ing'),
    'feelings': ('feel', 'ings'),
    'holding': ('hold', 'ing'),
    'calling': ('call', 'ing'),
    'waiting': ('wait', 'ing'),
    'starlight': ('star', 'light'),
    'moonlight': ('moon', 'light'),
    'sunlight': ('sun', 'light'),
    'midnight': ('mid', 'night'),
    'daylight': ('day', 'light'),
    'heartbeat': ('heart', 'beat'),
    'goodbye': ('good', 'bye'),
    'anyway': ('an', 'y', 'way'),
    'anything': ('an', 'y', 'thing'),
    'anywhere': ('an', 'y', 'where'),
    'never': ('nev', 'er'),
    'ever': ('ev', 'er'),
    'over': ('o', 'ver'),
    'under': ('un', 'der'),
    'better': ('bet', 'ter'),
    'summer': ('sum', 'mer'),
    'winter': ('win', 'ter'),
    'river': ('riv', 'er'),
    'silver': ('sil', 'ver'),
    'shadow': ('shad', 'ow'),
    'window': ('win', 'dow'),
    'follow': ('fol', 'low'),
    'sorrow': ('sor', 'row'),
    'flower': ('flow', 'er'),
    'power': ('pow', 'er'),
    'water': ('wa', 'ter'),
    'little': ('lit', 'tle'),
    'bottle': ('bot', 'tle'),
    'battle': ('bat', 'tle'),
    'happy': ('hap', 'py'),
    'sorry': ('sor', 'ry'),
    'story': ('sto', 'ry'),
    'glory': ('glo', 'ry'),
    'baby': ('ba', 'by'),
    'maybe': ('may', 'be'),
    'music': ('mu', 'sic'),
    'magic': ('mag', 'ic'),
    'broken': ('bro', 'ken'),
    'open': ('o', 'pen'),
    'eternity': ('e', 'ter', 'ni', 'ty'),
    'infinity': ('in', 'fin', 'i', 'ty'),
    'reality': ('re', 'al', 'i', 'ty'),
    'harmony': ('har', 'mo', 'ny'),
    'symphony': ('sym', 'pho', 'ny'),
    'destiny': ('des', 'ti', 'ny'),
    'history': ('his', 'to', 'ry'),
    'mystery': ('mys', 'te', 'ry'),
    'silence': ('si', 'lence'),
    'diamond': ('di', 'a', 'mond'),
    'angel': ('an', 'gel'),
    'stranger': ('stran', 'ger'),
    'danger': ('dan', 'ger'),
    'rainbow': ('rain', 'bow'),
    'sunshine': ('sun', 'shine'),
    'morning': ('morn', 'ing'),
    'evening': ('eve', 'ning'),
    'thousand': ('thou', 'sand'),
    'million': ('mil', 'lion'),
    'second': ('sec', 'ond'),
    'minute': ('min', 'ute'),
    'moment': ('mo', 'ment'),
    'promise': ('prom', 'ise'),
    'without': ('with', 'out'),
    'within': ('with', 'in'),
    'around': ('a', 'round'),
    'along': ('a', 'long'),
    'alone': ('a', 'lone'),
    'alive': ('a', 'live'),
    'awake': ('a', 'wake'),
    'about': ('a', 'bout'),
    'above': ('a', 'bove'),
    'across': ('a', 'cross'),
    'after': ('af', 'ter'),
    'until': ('un', 'til'),
    'into': ('in', 'to'),
    'onto': ('on', 'to'),
    'upon': ('u', 'pon'),
}
_EN_ONSET_3 = {'str', 'spr', 'scr', 'thr', 'shr'}
_EN_ONSET_2 = {
    'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'fl', 'fr', 'gh', 'gl', 'gr',
    'ph', 'pl', 'pr', 'sc', 'sh', 'sk', 'sl', 'sm', 'sn', 'sp', 'st',
    'sw', 'th', 'tr', 'tw', 'wh', 'wr',
}


def split_en_word_to_syllables(word: str):
    if not word or len(word) < 4 or not _EN_WORD_RE.match(word):
        return [word]
    lower = word.lower()
    if lower in _EN_SYLLABLE_EXCEPTIONS:
        template = _EN_SYLLABLE_EXCEPTIONS[lower]
        if ''.join(template) == lower:
            out = []
            pos = 0
            for seg in template:
                out.append(word[pos:pos + len(seg)])
                pos += len(seg)
            return out or [word]
    if "'" in lower and lower.index("'") < 5:
        return [word]
    core = re.sub(r"'[a-z]*$", '', lower)
    nuclei = [(m.start(), m.end()) for m in re.finditer(r'[aeiouy]+', core)]
    if len(nuclei) > 1:
        ls, le = nuclei[-1]
        if (len(core) > 3 and le == len(core) and core[ls] == 'e' and le - ls == 1
                and not re.search(r'(?:le|ee|oe|ye)$', core)):
            nuclei.pop()
        elif len(core) > 4 and re.search(r'[^td]ed$', core) and ls == len(core) - 2:
            nuclei.pop()
        elif len(core) > 4 and re.search(r'[^sxzch]es$', core) and ls == len(core) - 2:
            nuclei.pop()
    if len(nuclei) <= 1:
        return [word]
    cuts = [0]
    for i in range(len(nuclei) - 1):
        cs, ce = nuclei[i][1], nuclei[i + 1][0]
        clen = ce - cs
        cut = cs
        if clen >= 2:
            cluster = core[cs:ce]
            if clen >= 3 and cluster[-3:] in _EN_ONSET_3:
                cut = ce - 3
            elif cluster[-2:] in _EN_ONSET_2:
                cut = ce - 2
            else:
                cut = ce - 1
        if cuts[-1] < cut < len(word):
            cuts.append(cut)
    cuts.append(len(word))
    parts = [word[cuts[i]:cuts[i + 1]] for i in range(len(cuts) - 1) if cuts[i + 1] > cuts[i]]
    return parts or [word]


def _is_en_vowel_phone(ph: str) -> bool:
    base = ph.split('/', 1)[1] if '/' in ph else ph
    base = re.sub(r'\d+$', '', base.lower())
    return base in _EN_VOWELS or base in _EN_DIPHTHONGS


def _split_en_phonemes_to_syllables(phs):
    vowels = [i for i, p in enumerate(phs) if _is_en_vowel_phone(p)]
    if len(vowels) <= 1:
        return [list(phs)] if phs else []
    cuts = [0]
    for i in range(len(vowels) - 1):
        cs, ce = vowels[i] + 1, vowels[i + 1]
        clen = ce - cs
        if clen == 0:
            cut = cs
        elif clen == 1:
            cut = cs
        else:
            cut = ce - 1
        cuts.append(cut)
    cuts.append(len(phs))
    return [list(phs[cuts[i]:cuts[i + 1]]) for i in range(len(cuts) - 1) if cuts[i + 1] > cuts[i]]


def _align_en_word_syllables(span: str, span_start: int, phs):
    ortho = split_en_word_to_syllables(span)
    if len(ortho) <= 1:
        return [(span_start, span_start + len(span), span, phs)]
    ph_syls = _split_en_phonemes_to_syllables(phs)
    if len(ph_syls) <= 1:
        return [(span_start, span_start + len(span), span, phs)]
    while len(ortho) > len(ph_syls):
        idx = min(range(len(ortho) - 1), key=lambda i: len(ortho[i]) + len(ortho[i + 1]))
        ortho[idx:idx + 2] = [ortho[idx] + ortho[idx + 1]]
    while len(ph_syls) > len(ortho):
        idx = min(range(len(ph_syls) - 1), key=lambda i: len(ph_syls[i]) + len(ph_syls[i + 1]))
        ph_syls[idx:idx + 2] = [ph_syls[idx] + ph_syls[idx + 1]]
    out = []
    pos = span_start
    for seg, seg_phs in zip(ortho, ph_syls):
        out.append((pos, pos + len(seg), seg, seg_phs))
        pos += len(seg)
    return out


def tokenize_line(txt, lang_hint='zh', en_syllables=True):
    normalized = txt.replace('’', "'").replace('‘', "'")
    tokens = []
    for m in _TOKEN_RE.finditer(normalized):
        span = m.group(0)
        span_start = m.start()
        if _EN_WORD_RE.match(span):
            phs = _lookup_en_word(span)
            if phs:
                if en_syllables:
                    tokens.extend(_align_en_word_syllables(span, span_start, phs))
                else:
                    tokens.append((span_start, m.end(), span, phs))
            continue
        if lang_hint == 'ja' or _HAS_KANA_RE.search(span):
            tokens.extend(_tokenize_ja_span(span, span_start))
            continue
        for idx, ch in enumerate(span):
            if '\u3400' <= ch <= '\u9fff':
                phs = _lookup_zh_char(ch)
                if phs:
                    tokens.append((span_start + idx, span_start + idx + 1, ch, phs))
    return tokens


def align(audio, txt, offset, lang='zh', en_syllables=True):
    if not ensure_loaded(load_session=True):
        raise RuntimeError('HubertFA model not installed')
    tokens = tokenize_line(txt, lang_hint=lang, en_syllables=en_syllables)
    if not tokens:
        return []
    ph_seq = ['SP']
    ph_idx_to_word_idx = [-1]
    word_seq = []
    kept_tokens = []
    prev_end_char = None
    for start_char, end_char, surf, phs in tokens:
        if not phs:
            continue
        if prev_end_char is not None and start_char > prev_end_char and ph_seq[-1] != 'SP':
            ph_seq.append('SP')
            ph_idx_to_word_idx.append(-1)
        w_idx = len(word_seq)
        word_seq.append(surf)
        kept_tokens.append((start_char, end_char, surf))
        for ph in phs:
            if ph == 'SP':
                if ph_seq[-1] != 'SP':
                    ph_seq.append('SP')
                    ph_idx_to_word_idx.append(-1)
                continue
            ph_seq.append(ph)
            ph_idx_to_word_idx.append(w_idx)
        prev_end_char = end_char
    if ph_seq[-1] != 'SP':
        ph_seq.append('SP')
        ph_idx_to_word_idx.append(-1)
    if not kept_tokens:
        return []
    dur = len(audio) / 44100
    if dur < 0.3 or dur > 35:
        raise ValueError('每段应为 0.3 至 35 秒，长音频请提供逐行 LRC')
    frames, edges = session.run(['ph_frame_logits', 'ph_edge_logits'], {'waveform': audio[None, :]})
    result, _ = dec.decode(
        ph_frame_logits=frames,
        ph_edge_logits=edges,
        wav_length=dur,
        ph_seq=ph_seq,
        word_seq=word_seq,
        ph_idx_to_word_idx=ph_idx_to_word_idx,
    )
    if len(result) != len(kept_tokens):
        raise ValueError('对齐失败 ' + txt)
    out = []
    prev_end = offset
    max_end = round(dur * 1000) + offset
    for (sc, ec, surf), w in zip(kept_tokens, result):
        a = round(w.start * 1000) + offset
        b = round(min(w.end, dur) * 1000) + offset
        a = max(prev_end, min(a, max_end - 1))
        b = max(a + 1, min(b, max_end))
        prev_end = b
        out.append(dict(text=surf, start_ms=a, end_ms=b, start_char=sc, end_char=ec))
    if out:
        out[-1]['end_ms'] = min(out[-1]['end_ms'], max_end)
        min_last = min(100, max(1, (max_end - offset) // max(2, len(out) + 1)))
        if out[-1]['end_ms'] - out[-1]['start_ms'] < min_last:
            out[-1]['start_ms'] = max(offset, out[-1]['end_ms'] - min_last)
        for i in range(len(out) - 2, -1, -1):
            if out[i]['end_ms'] > out[i + 1]['start_ms']:
                out[i]['end_ms'] = out[i + 1]['start_ms']
            if out[i]['start_ms'] >= out[i]['end_ms']:
                out[i]['start_ms'] = max(offset, out[i]['end_ms'] - 1)
    return out


_JA_VOWELS = {'a', 'i', 'u', 'e', 'o', 'N'}
_EN_DIPHTHONGS = {'aw', 'ay', 'ey', 'ow', 'oy'}
_EN_VOWELS = {'aa', 'ae', 'ah', 'ao', 'ax', 'eh', 'er', 'ih', 'iy', 'uh', 'uw'}
_ZH_LONG_FINALS = {'ang', 'eng', 'ing', 'ong', 'iang', 'iong', 'uang', 'ueng', 'ian', 'uan', 'iao', 'uai'}


def _token_phoneme_weight(phs):
    if not phs:
        return 1.0
    first = phs[0]
    if first.startswith('ja/') or first == 'cl':
        w = 0.0
        for p in phs:
            if p == 'cl':
                w += 0.45
            elif p.startswith('ja/'):
                w += 1.0 if p[3:] in _JA_VOWELS else 0.15
        return max(0.3, w)
    if first.startswith('en/'):
        w = 0.0
        for p in phs:
            if not p.startswith('en/'):
                continue
            sym = p[3:]
            if sym in _EN_DIPHTHONGS:
                w += 1.25
            elif sym in _EN_VOWELS:
                w += 1.0
            else:
                w += 0.28
        return max(0.4, w)
    if first.startswith('zh/'):
        w = 1.0
        if len(phs) > 1:
            w += 0.08
        if phs[-1][3:] in _ZH_LONG_FINALS:
            w += 0.18
        return w
    return 1.0


def predict_line(txt, offset, length, lang='zh', en_syllables=True):
    if length <= 0 or not txt:
        return []
    ensure_loaded(load_session=False)
    tokens = tokenize_line(txt, lang_hint=lang, en_syllables=en_syllables) if DICTS else []
    if not tokens:
        # Lightweight character fallback when dictionaries are not installed yet
        raw_tokens = [(m.start(), m.end(), m.group(0), []) for m in re.finditer(r"[A-Za-z]+(?:'[A-Za-z]+)*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]", txt)]
        tokens = raw_tokens
    if not tokens:
        return []
    weights = []
    for i, (sc, ec, surf, phs) in enumerate(tokens):
        w = _token_phoneme_weight(phs) if phs else 1.0
        gap_end = tokens[i + 1][0] if i + 1 < len(tokens) else len(txt)
        gap = txt[ec:gap_end]
        if re.search(r'[,，、;；]', gap):
            w += 0.45
        elif re.search(r'[.。!！?？…~～]', gap):
            w += 0.65
        elif re.search(r'\s', gap):
            w += 0.15
        weights.append(w)
    weights[-1] *= 1.35
    total_w = sum(weights) or 1.0
    max_vocal_ms = min(14000, round(max(2200, total_w * 380 * 1.45 + 600)))
    capped_len = min(length, max_vocal_ms)
    onset = min(80, round(capped_len * 0.04))
    effective_len = max(min(capped_len, 200), min(capped_len, round(capped_len * 0.94)))
    span_end_limit = offset + effective_len
    out = []
    acc = 0.0
    prev_end = offset + onset
    n = len(tokens)
    for i, ((sc, ec, surf, _), w) in enumerate(zip(tokens, weights)):
        start_ms = max(prev_end, round(offset + onset + (effective_len - onset) * (acc / total_w)))
        acc += w
        raw_end = span_end_limit if i == n - 1 else round(offset + onset + (effective_len - onset) * (acc / total_w))
        clamped_start = min(max(offset, span_end_limit - (n - i)), start_ms)
        clamped_end = max(clamped_start + 1, min(span_end_limit, raw_end))
        prev_end = clamped_end
        out.append(dict(text=surf, start_ms=clamped_start, end_ms=clamped_end, start_char=sc, end_char=ec))
    return out
