"""Local model import, safe archive extraction, and official upstream downloader."""
import os
import shutil
import sys
import tarfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ALLOWED_MODEL_EXTS = ('.onnx', '.json', '.txt', '.yaml', '.yml')
ALLOWED_ARCHIVE_EXTS = ('.zip', '.tar.bz2', '.tar.gz', '.tgz')
ALLOWED_UPLOAD_EXTS = ALLOWED_MODEL_EXTS + ALLOWED_ARCHIVE_EXTS
ALLOWED_DOWNLOAD_HOSTS = {
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'huggingface.co',
    'hf-mirror.com',
}
GITHUB_DOWNLOAD_HOSTS = {
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
}
DOWNLOAD_MIRRORS = [
    {'id': 'auto', 'label': '自动（优先国内加速，失败回退直连）', 'prefix': ''},
    {'id': 'gh-proxy.org', 'label': '国内镜像 · gh-proxy.org', 'prefix': 'https://gh-proxy.org/'},
    {'id': 'gh-proxy.com', 'label': '国内镜像 · gh-proxy.com', 'prefix': 'https://gh-proxy.com/'},
    {'id': 'hk.gh-proxy.com', 'label': '国内镜像 · hk.gh-proxy.com', 'prefix': 'https://hk.gh-proxy.com/'},
    {'id': 'ghproxy.net', 'label': '国内镜像 · ghproxy.net', 'prefix': 'https://ghproxy.net/'},
    {'id': 'direct', 'label': '官方直连（不使用国内代理）', 'prefix': ''},
]
_MIRROR_MAP = {m['id']: m for m in DOWNLOAD_MIRRORS}
MAX_IMPORT_BYTES = int(1.5 * 1024 * 1024 * 1024)  # 1.5 GB
CHUNK_SIZE = 256 * 1024

MODEL_PRESETS = [
    {
        'id': 'vocal-kim2',
        'target': 'vocal',
        'label': 'Kim_Vocal_2 (MDX-Net)',
        'filename': 'Kim_Vocal_2.onnx',
        'sizeLabel': '63.7 MB',
        'desc': 'UVR 官方人声分离模型，轻量高效，适合去伴奏提取干声',
        'url': 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx',
    },
    {
        'id': 'vocal-vocft',
        'target': 'vocal',
        'label': 'UVR-MDX-NET-Voc_FT',
        'filename': 'UVR-MDX-NET-Voc_FT.onnx',
        'sizeLabel': '63.7 MB',
        'desc': 'UVR 微调版人声分离模型，对部分混响/和声表现更干净',
        'url': 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Voc_FT.onnx',
    },
    {
        'id': 'sherpa-sensevoice',
        'target': 'sherpa',
        'label': 'SenseVoice INT8 (Sherpa-ONNX)',
        'filename': 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
        'sizeLabel': '155.5 MB',
        'desc': '轻量多语种（中/英/日/韩/粤），下载后自动解压模型与 tokens.txt',
        'url': 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
    },
    {
        'id': 'hubertfa-v007',
        'target': 'hubertfa',
        'label': 'HubertFA v0.0.7 (1218_hfa_model_new_dict)',
        'filename': '1218_hfa_model_new_dict.zip',
        'sizeLabel': '244.7 MB',
        'desc': '官方 v0.0.7 歌唱对齐模型包（含 model.onnx 与词典），下载后自动解压',
        'url': 'https://github.com/wolfgitpr/HubertFA/releases/download/v0.0.7/1218_hfa_model_new_dict.zip',
    },
]

TARGET_LABELS = {
    'hubertfa': 'HubertFA（默认歌唱引擎）',
    'sofa': 'SOFA（歌唱对齐）',
    'vocal': '人声分离前置（MDX-Net / Mel-Band-RoFormer）',
    'sherpa': 'Sherpa-ONNX（多语种 / 说唱）',
}


def _match_ext(filename: str, exts) -> str:
    lower = filename.lower()
    for ext in sorted(exts, key=len, reverse=True):
        if lower.endswith(ext):
            return ext
    return ''


def validate_filename(filename: str, allowed_exts=ALLOWED_UPLOAD_EXTS) -> str:
    raw = str(filename or '').strip()
    if not raw or '/' in raw or '\\' in raw or '..' in raw or raw.startswith('.'):
        raise ValueError('无效文件名')
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError('文件名含非法字符')
    if not _match_ext(raw, allowed_exts):
        raise ValueError('不支持的文件类型')
    return raw


def validate_download_url(url: str) -> str:
    parsed = urllib.parse.urlparse(str(url or '').strip())
    if parsed.scheme != 'https':
        raise ValueError('仅支持 https:// 官方下载链接')
    host = (parsed.hostname or '').lower()
    if host not in ALLOWED_DOWNLOAD_HOSTS:
        raise ValueError(f'不允许的下载域名：{host or "空"}')
    return urllib.parse.urlunparse(parsed)


def build_download_candidates(safe_url: str, mirror_id: str = 'auto') -> list:
    mid = str(mirror_id or '').strip() or 'auto'
    if mid not in _MIRROR_MAP:
        raise ValueError('未知下载线路')
    parsed = urllib.parse.urlparse(safe_url)
    host = (parsed.hostname or '').lower()

    if host in GITHUB_DOWNLOAD_HOSTS:
        if mid == 'direct':
            return [('官方直连', safe_url)]
        if mid == 'auto':
            out = [(m['id'], m['prefix'] + safe_url) for m in DOWNLOAD_MIRRORS if m['prefix']]
            out.append(('官方直连', safe_url))
            return out
        m = _MIRROR_MAP[mid]
        return [(m['id'], m['prefix'] + safe_url)]

    if host == 'huggingface.co':
        if mid == 'direct':
            return [('官方直连', safe_url)]
        hf_mirror_url = urllib.parse.urlunparse(parsed._replace(netloc='hf-mirror.com'))
        return [('hf-mirror.com', hf_mirror_url), ('官方直连', safe_url)]

    return [('直连', safe_url)]


def _is_safe_member_name(name: str) -> bool:
    if not name or name.startswith('/') or name.startswith('\\') or ':' in name:
        return False
    norm = name.replace('\\', '/')
    parts = norm.split('/')
    return all(part not in ('..', '') or part == '' for part in parts) and '..' not in parts


def _safe_extract_archive(archive_path: Path, dest_dir: Path) -> list:
    """Extract only safe regular model/config files flattened into dest_dir."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    extracted = []
    lower = archive_path.name.lower()

    if lower.endswith('.zip'):
        with zipfile.ZipFile(archive_path, 'r') as zf:
            members = zf.infolist()
            for info in members:
                if info.is_dir():
                    continue
                if not _is_safe_member_name(info.filename):
                    raise ValueError(f'压缩包包含不安全路径: {info.filename}')
            for info in members:
                if info.is_dir():
                    continue
                base = Path(info.filename.replace('\\', '/')).name
                if not _match_ext(base, ALLOWED_MODEL_EXTS):
                    continue
                out_path = dest_dir / base
                with zf.open(info, 'r') as src, open(out_path, 'wb') as dst:
                    shutil.copyfileobj(src, dst, CHUNK_SIZE)
                extracted.append(base)
    elif lower.endswith(('.tar.bz2', '.tar.gz', '.tgz')):
        mode = 'r:bz2' if lower.endswith('.tar.bz2') else 'r:gz'
        with tarfile.open(archive_path, mode) as tf:
            members = tf.getmembers()
            for info in members:
                if not info.isfile():
                    continue
                if not _is_safe_member_name(info.name):
                    raise ValueError(f'压缩包包含不安全路径: {info.name}')
            for info in members:
                if not info.isfile():
                    continue
                base = Path(info.name.replace('\\', '/')).name
                if not _match_ext(base, ALLOWED_MODEL_EXTS):
                    continue
                src = tf.extractfile(info)
                if src is None:
                    continue
                out_path = dest_dir / base
                with src, open(out_path, 'wb') as dst:
                    shutil.copyfileobj(src, dst, CHUNK_SIZE)
                extracted.append(base)
    else:
        raise ValueError('不支持的压缩包格式')

    if not extracted:
        raise ValueError('压缩包内未找到模型或配置文件 (.onnx/.json/.txt)')
    return extracted


class ModelManager:
    """Manages local model directories, streaming imports, and background downloads."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.target_dirs = {
            'hubertfa': self.root / '1218_hfa_model_new_dict',
            'sofa': self.root / 'models' / 'sofa',
            'vocal': self.root / 'models' / 'vocal',
            'sherpa': self.root / 'models' / 'sherpa',
        }
        for d in self.target_dirs.values():
            d.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._cancel_event = threading.Event()
        self._thread = None
        self._dl = {
            'status': 'idle',  # idle | downloading | extracting | done | error | cancelled
            'presetId': '',
            'target': '',
            'filename': '',
            'mirror': '',
            'downloadedBytes': 0,
            'totalBytes': 0,
            'percent': 0.0,
            'speedKbps': 0.0,
            'error': '',
            'extracted': [],
        }

    def _resolve_target(self, target: str) -> Path:
        if target not in self.target_dirs:
            raise ValueError('未知目标引擎目录')
        d = self.target_dirs[target]
        d.mkdir(parents=True, exist_ok=True)
        return d

    def download_state(self) -> dict:
        with self._lock:
            return {**self._dl, 'extracted': list(self._dl['extracted'])}

    def _is_preset_installed(self, preset: dict, dest_dir: Path) -> bool:
        fname = str(preset.get('filename', ''))
        pid = str(preset.get('id', ''))
        try:
            if fname.lower().endswith('.onnx'):
                return (dest_dir / fname).is_file()
            if pid == 'hubertfa-v007':
                return (dest_dir / 'model.onnx').is_file()
            if pid == 'sherpa-sensevoice':
                return any(dest_dir.glob('*.onnx')) and (dest_dir / 'tokens.txt').is_file()
        except OSError:
            return False
        return False

    def list_state(self) -> dict:
        targets = []
        for tid, d in self.target_dirs.items():
            files = []
            try:
                for p in sorted(d.iterdir()):
                    if p.is_file() and _match_ext(p.name, ALLOWED_MODEL_EXTS):
                        files.append({'name': p.name, 'size': p.stat().st_size})
            except OSError:
                pass
            targets.append({
                'id': tid,
                'label': TARGET_LABELS[tid],
                'dir': str(d),
                'files': files,
            })
        presets = [
            {**p, 'installed': self._is_preset_installed(p, self.target_dirs[p['target']])}
            for p in MODEL_PRESETS
        ]
        return {
            'presets': presets,
            'targets': targets,
            'mirrors': [{'id': m['id'], 'label': m['label']} for m in DOWNLOAD_MIRRORS],
            'download': self.download_state(),
        }

    def import_stream(self, target: str, filename: str, rfile, content_length: int) -> dict:
        dest_dir = self._resolve_target(target)
        try:
            safe_name = validate_filename(filename, ALLOWED_ARCHIVE_EXTS)
        except ValueError:
            raise ValueError('仅支持导入原版模型压缩包（.zip / .tar.bz2 / .tar.gz / .tgz），禁止导入其他文件')
        if not 0 < content_length <= MAX_IMPORT_BYTES:
            raise ValueError('文件大小超出允许范围（最大 1.5 GB）')

        part_path = dest_dir / f'.import-{os.getpid()}-{int(time.time() * 1000)}.part'
        final_archive = dest_dir / safe_name
        extracted = []
        try:
            remaining = content_length
            with open(part_path, 'wb') as out:
                while remaining > 0:
                    chunk = rfile.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        raise ValueError('上传数据不完整')
                    out.write(chunk)
                    remaining -= len(chunk)

            os.replace(part_path, final_archive)
            extracted = _safe_extract_archive(final_archive, dest_dir)
            if target == 'hubertfa':
                lower_set = {f.lower() for f in extracted}
                if not ('model.onnx' in lower_set and 'vocab.json' in lower_set):
                    for f in extracted:
                        try:
                            (dest_dir / f).unlink(missing_ok=True)
                        except OSError:
                            pass
                    raise ValueError('压缩包内缺少 HubertFA 必需文件（model.onnx / vocab.json），请导入官方原版压缩包')
            try:
                final_archive.unlink(missing_ok=True)
            except OSError:
                pass
            return {'ok': True, 'target': target, 'files': extracted, 'extracted': True}
        except Exception:
            try:
                part_path.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                final_archive.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def start_download(self, target='', preset_id='', url='', filename='', mirror='auto') -> dict:
        preset = None
        if preset_id:
            preset = next((p for p in MODEL_PRESETS if p['id'] == preset_id), None)
            if preset is None:
                raise ValueError('未知预设模型')
            target = preset['target']
            url = preset['url']
            filename = preset['filename']

        dest_dir = self._resolve_target(target)
        safe_url = validate_download_url(url)
        candidates = build_download_candidates(safe_url, mirror)
        if not filename:
            filename = Path(urllib.parse.urlparse(safe_url).path).name
        safe_name = validate_filename(filename, ALLOWED_UPLOAD_EXTS)

        with self._lock:
            if self._dl['status'] in ('downloading', 'extracting'):
                raise ValueError('已有下载任务正在进行')
            self._cancel_event.clear()
            self._dl = {
                'status': 'downloading',
                'presetId': preset_id or '',
                'target': target,
                'filename': safe_name,
                'mirror': candidates[0][0],
                'downloadedBytes': 0,
                'totalBytes': 0,
                'percent': 0.0,
                'speedKbps': 0.0,
                'error': '',
                'extracted': [],
            }
            thread = threading.Thread(
                target=self._download_worker,
                args=(dest_dir, candidates, safe_name),
                daemon=True,
            )
            self._thread = thread
            thread.start()
            return dict(self._dl)

    def _download_worker(self, dest_dir: Path, candidates: list, filename: str):
        is_archive = bool(_match_ext(filename, ALLOWED_ARCHIVE_EXTS))
        part_path = dest_dir / f'.dl-{filename}.part'
        final_path = dest_dir / filename
        last_err = None
        for cand_label, cand_url in candidates:
            if self._cancel_event.is_set():
                try:
                    part_path.unlink(missing_ok=True)
                except OSError:
                    pass
                with self._lock:
                    self._dl['status'] = 'cancelled'
                    self._dl['error'] = '下载已取消'
                return
            t0 = time.monotonic()
            downloaded = 0
            with self._lock:
                self._dl['mirror'] = cand_label
                self._dl['downloadedBytes'] = 0
                self._dl['totalBytes'] = 0
                self._dl['percent'] = 0.0
                self._dl['speedKbps'] = 0.0
            try:
                req = urllib.request.Request(cand_url, headers={'User-Agent': 'LyricAligner/0.3.0'})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    total = int(resp.headers.get('Content-Length') or 0)
                    with self._lock:
                        self._dl['totalBytes'] = total
                    with open(part_path, 'wb') as out:
                        while True:
                            if self._cancel_event.is_set():
                                raise InterruptedError('已取消')
                            chunk = resp.read(CHUNK_SIZE)
                            if not chunk:
                                break
                            out.write(chunk)
                            downloaded += len(chunk)
                            elapsed = max(0.05, time.monotonic() - t0)
                            pct = (downloaded / total * 100.0) if total > 0 else 0.0
                            with self._lock:
                                self._dl['downloadedBytes'] = downloaded
                                self._dl['percent'] = round(min(99.9, pct), 1)
                                self._dl['speedKbps'] = round((downloaded / 1024.0) / elapsed, 1)

                os.replace(part_path, final_path)
                extracted = []
                if is_archive:
                    with self._lock:
                        self._dl['status'] = 'extracting'
                    extracted = _safe_extract_archive(final_path, dest_dir)
                    try:
                        final_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                with self._lock:
                    self._dl['status'] = 'done'
                    self._dl['percent'] = 100.0
                    self._dl['extracted'] = extracted
                return
            except InterruptedError:
                try:
                    part_path.unlink(missing_ok=True)
                except OSError:
                    pass
                with self._lock:
                    self._dl['status'] = 'cancelled'
                    self._dl['error'] = '下载已取消'
                return
            except Exception as err:
                last_err = err
                try:
                    part_path.unlink(missing_ok=True)
                except OSError:
                    pass
        with self._lock:
            self._dl['status'] = 'error'
            self._dl['error'] = str(last_err)[:180] if last_err is not None else '所有下载线路均失败'

    def cancel_download(self) -> dict:
        self._cancel_event.set()
        return self.download_state()

    def delete_file(self, target: str, filename: str) -> dict:
        dest_dir = self._resolve_target(target)
        safe_name = validate_filename(filename, ALLOWED_MODEL_EXTS)
        file_path = dest_dir / safe_name
        if file_path.is_file():
            file_path.unlink()
            return {'ok': True, 'deleted': safe_name}
        raise FileNotFoundError('文件不存在')

    def open_dir(self, target: str) -> dict:
        dest_dir = self._resolve_target(target)
        if sys.platform == 'win32':
            os.startfile(str(dest_dir))
        return {'ok': True, 'dir': str(dest_dir)}
