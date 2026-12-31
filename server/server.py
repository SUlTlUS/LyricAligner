"""Loopback only. Run with the adjacent HubertFA Python environment."""
import argparse
import importlib
import importlib.metadata as importlib_metadata
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections import OrderedDict, deque
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse
import urllib.request
import webbrowser

IS_FROZEN = bool(getattr(sys, 'frozen', False))
RESOURCE_DIR = Path(sys._MEIPASS) if IS_FROZEN else Path(__file__).resolve().parent
APP_DIR = Path(sys.executable).resolve().parent if IS_FROZEN else Path(__file__).resolve().parent
SERVER_DIR = RESOURCE_DIR
if str(RESOURCE_DIR) not in sys.path:
    sys.path.insert(0, str(RESOURCE_DIR))


def _is_velopack_install():
    return bool(IS_FROZEN and APP_DIR.name.lower() == 'current' and (APP_DIR.parent / 'Update.exe').is_file())


def _migrate_legacy_velopack_data(legacy_dir: Path, target_dir: Path):
    import shutil
    try:
        if not legacy_dir.is_dir() or legacy_dir.resolve() == target_dir.resolve():
            return
        for name in ('1218_hfa_model_new_dict', 'models', 'config.json'):
            src = legacy_dir / name
            dst = target_dir / name
            if src.is_file():
                if not dst.exists():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
            elif src.is_dir():
                for child in src.rglob('*'):
                    if not child.is_file():
                        continue
                    rel = child.relative_to(src)
                    out = dst / rel
                    if not out.exists():
                        out.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(child, out)
    except Exception:
        pass


def _resolve_data_dir():
    env_dir = os.environ.get('LYRIC_ALIGNER_DATA_DIR', '').strip()
    if env_dir:
        d = Path(env_dir).expanduser()
        d.mkdir(parents=True, exist_ok=True)
        return d
    if _is_velopack_install():
        roaming = os.environ.get('APPDATA', '').strip()
        base = Path(roaming) if roaming else (Path.home() / 'AppData' / 'Roaming')
        d = base / 'LyricAlignerServer'
        d.mkdir(parents=True, exist_ok=True)
        _migrate_legacy_velopack_data(APP_DIR.parent / 'data', d)
        return d
    if IS_FROZEN:
        d = APP_DIR / 'data'
    else:
        sibling = Path(__file__).resolve().parents[2] / 'HubertFA'
        d = sibling if sibling.is_dir() else (APP_DIR / 'data')
    d.mkdir(parents=True, exist_ok=True)
    return d


ROOT = _resolve_data_dir()
import align_runtime as _align_mod
_align_mod.init_root(ROOT)
from align_runtime import align, np, predict_line
from engines import EngineManager
from model_manager import ModelManager
from scipy.signal import resample_poly

VERSION_MANIFEST_PATH = (
    (RESOURCE_DIR / 'version.json')
    if (RESOURCE_DIR / 'version.json').is_file()
    else (APP_DIR.parent / 'version.json')
)


def _load_version_manifest():
    defaults = {
        'pluginVersion': '0.4.4',
        'serverVersion': '0.4.4',
        'apiVersion': 1,
        'minServerVersion': '0.3.0',
        'minPluginVersion': '0.3.0',
        'minApiVersion': 1,
        'maxApiVersion': 1,
        'pythonReq': '>=3.10,<3.13',
    }
    try:
        if VERSION_MANIFEST_PATH.is_file():
            raw = json.loads(VERSION_MANIFEST_PATH.read_text('utf-8'))
            if isinstance(raw, dict):
                defaults.update(raw)
    except Exception:
        pass
    return defaults


_VERSION_MANIFEST = _load_version_manifest()
SERVER_VERSION = str(_VERSION_MANIFEST.get('serverVersion', '0.4.4')).strip() or '0.4.4'
PLUGIN_VERSION = SERVER_VERSION
API_VERSION = int(_VERSION_MANIFEST.get('apiVersion', 1) or 1)
MIN_PLUGIN_VERSION = str(_VERSION_MANIFEST.get('minPluginVersion', '0.3.0')).strip() or '0.3.0'
MIN_API_VERSION = int(_VERSION_MANIFEST.get('minApiVersion', API_VERSION) or API_VERSION)
MAX_API_VERSION = int(_VERSION_MANIFEST.get('maxApiVersion', API_VERSION) or API_VERSION)
PYTHON_REQ = str(_VERSION_MANIFEST.get('pythonReq', '>=3.10,<3.13')).strip() or '>=3.10,<3.13'
ALIGN_VERSION = str(getattr(_align_mod, 'ALIGN_VERSION', '1'))
TOKEN = secrets.token_hex(32)
DEFAULT_PORT = 19764
SUPPORTED_LANGS = ('zh', 'ja', 'en', 'ko', 'fr', 'auto')
ALIGNABLE_TEXT_RE = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u1100-\u11ff\u3130-\u318fA-Za-z\u00C0-\u024F]')
UI_PATH = RESOURCE_DIR / 'ui.html'
ICON_PATH = RESOURCE_DIR / 'tray.ico'
engine_manager = EngineManager(ROOT, _align_mod)
model_manager = ModelManager(ROOT)


def _parse_valid_port(val):
    try:
        p = int(val)
        return p if 1024 <= p <= 65535 else None
    except (TypeError, ValueError):
        return None


def _resolve_startup_port(cli_port=None):
    for candidate in (cli_port, os.environ.get('LYRIC_ALIGNER_PORT'), engine_manager.get_config().get('port')):
        p = _parse_valid_port(candidate)
        if p is not None:
            return p
    return DEFAULT_PORT


PORT = _resolve_startup_port()
_ACTIVE_SERVER = None
_ACTIVE_TRAY_HWND = None
_ACTIVE_NO_TRAY = False
_ACTIVE_FOLLOW_PROCESS = ''


def _request_graceful_exit():
    if _ACTIVE_TRAY_HWND and sys.platform == 'win32':
        try:
            import ctypes
            ctypes.windll.user32.PostMessageW(_ACTIVE_TRAY_HWND, 0x0010, 0, 0)  # WM_CLOSE
            return
        except Exception:
            pass
    if _ACTIVE_SERVER is not None:
        threading.Thread(target=_ACTIVE_SERVER.shutdown, daemon=True).start()


def _is_process_running(exe_name: str) -> bool:
    target = str(exe_name or '').strip().lower()
    if not target:
        return True
    if sys.platform != 'win32':
        return True
    try:
        import ctypes
        from ctypes import wintypes

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ('dwSize', wintypes.DWORD),
                ('cntUsage', wintypes.DWORD),
                ('th32ProcessID', wintypes.DWORD),
                ('th32DefaultHeapID', ctypes.c_size_t),
                ('th32ModuleID', wintypes.DWORD),
                ('cntThreads', wintypes.DWORD),
                ('th32ParentProcessID', wintypes.DWORD),
                ('pcPriClassBase', wintypes.LONG),
                ('dwFlags', wintypes.DWORD),
                ('szExeFile', wintypes.WCHAR * 260),
            ]

        TH32CS_SNAPPROCESS = 0x00000002
        INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
        k32 = ctypes.windll.kernel32
        snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        if snap == INVALID_HANDLE_VALUE or not snap:
            return True
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = k32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                if entry.szExeFile.lower() == target:
                    return True
                ok = k32.Process32NextW(snap, ctypes.byref(entry))
            return False
        finally:
            k32.CloseHandle(snap)
    except Exception:
        return True


def _start_process_watcher(exe_name: str):
    target = str(exe_name or '').strip()
    if not target:
        return

    def _watch():
        missing = 0
        # Give target process time to settle on startup.
        time.sleep(5)
        while True:
            if _is_process_running(target):
                missing = 0
            else:
                missing += 1
                if missing >= 2:
                    _request_graceful_exit()
                    return
            time.sleep(5)

    threading.Thread(target=_watch, daemon=True, name='follow-process-watcher').start()


def _trigger_restart(target_port):
    def _do():
        time.sleep(0.35)
        if IS_FROZEN:
            cmd = [sys.executable, '--port', str(target_port)]
        else:
            cmd = [sys.executable, '-X', 'utf8', str(Path(__file__).resolve()), '--port', str(target_port)]
        if _ACTIVE_NO_TRAY or engine_manager.get_config().get('hideTrayIcon', False):
            cmd.append('--no-tray')
        if _ACTIVE_FOLLOW_PROCESS:
            cmd.extend(['--follow-process', _ACTIVE_FOLLOW_PROCESS])
        flags = 0
        if sys.platform == 'win32':
            flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0) | getattr(subprocess, 'DETACHED_PROCESS', 0)
        try:
            subprocess.Popen(
                cmd,
                cwd=str(APP_DIR),
                creationflags=flags,
                close_fds=True,
            )
        except Exception:
            pass
        _request_graceful_exit()

    threading.Thread(target=_do, daemon=True).start()


UPDATE_REPO = 'SUlTlUS/LyricAligner'
UPDATE_API_URL = f'https://api.github.com/repos/{UPDATE_REPO}/releases/latest'
UPDATE_WEB_LATEST_URL = f'https://github.com/{UPDATE_REPO}/releases/latest'
UPDATE_RAW_BASE_URL = f'https://raw.githubusercontent.com/{UPDATE_REPO}'
VELOPACK_FEED_URL = f'https://github.com/{UPDATE_REPO}/releases/latest/download/'
_UPDATE_ALLOWED_HOSTS = {
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'releases.githubusercontent.com',
}
_UPDATE_LOCK = threading.Lock()
_UPDATE_CACHE = {'checkedAt': 0.0, 'result': None}
_UPDATE_STATE = {
    'state': 'idle',
    'downloaded': 0,
    'total': 0,
    'percent': 0,
    'message': '',
    'targetVersion': '',
}


def _detect_install_mode():
    if _is_velopack_install():
        return 'velopack'
    if IS_FROZEN and (APP_DIR / 'unins000.exe').is_file():
        return 'installer'
    if IS_FROZEN:
        return 'portable'
    return 'source'


def _is_allowed_update_url(url):
    try:
        parsed = urlparse(str(url or '').strip())
        return parsed.scheme.lower() == 'https' and (parsed.hostname or '').lower() in _UPDATE_ALLOWED_HOSTS
    except Exception:
        return False


def _parse_release_info(release_data, current_version=None, install_mode=None):
    cur = str(current_version if current_version is not None else SERVER_VERSION).strip()
    mode = str(install_mode if install_mode is not None else _detect_install_mode()).strip()
    if not isinstance(release_data, dict):
        return {
            'ok': False,
            'error': '无效的发布信息',
            'currentVersion': cur,
            'installMode': mode,
        }
    tag = str(release_data.get('tag_name') or '').strip()
    latest = tag.lstrip('vV').strip()
    release_url = str(release_data.get('html_url') or f'https://github.com/{UPDATE_REPO}/releases').strip()
    notes = str(release_data.get('body') or '').strip()
    published_at = str(release_data.get('published_at') or '').strip()

    installer_asset = None
    zip_asset = None
    plugin_asset = None
    for item in (release_data.get('assets') or []):
        if not isinstance(item, dict):
            continue
        name = str(item.get('name') or '').strip()
        url = str(item.get('browser_download_url') or '').strip()
        size = int(item.get('size') or 0) if str(item.get('size') or '').isdigit() else 0
        if not name or not url:
            continue
        low = name.lower()
        info = {'name': name, 'url': url, 'size': size}
        if low.endswith('.exe') and ('setup' in low or 'installer' in low):
            if installer_asset is None or low.startswith('lyricalignerserver-win-setup') or low.startswith('lyricalignerserver-setup-'):
                installer_asset = info
        elif low in ('lyricalignerserver-win-portable.zip', 'lyricalignerserver-win64.zip'):
            if zip_asset is None or low == 'lyricalignerserver-win-portable.zip':
                zip_asset = info
        elif low.endswith('.plugin'):
            if plugin_asset is None or low.startswith('lyricaligner-'):
                plugin_asset = info

    has_update = bool(
        latest and _parse_semver(latest) is not None and _parse_semver(cur) is not None
        and _compare_semver(latest, cur) > 0
    )
    can_auto = (mode == 'velopack') or ((mode in ('installer', 'portable')) and bool(installer_asset and installer_asset.get('url')))
    return {
        'ok': True,
        'currentVersion': cur,
        'latestVersion': latest,
        'hasUpdate': has_update,
        'installMode': mode,
        'canAutoUpdate': can_auto,
        'releaseUrl': release_url,
        'notes': notes,
        'publishedAt': published_at,
        'installerAsset': installer_asset,
        'zipAsset': zip_asset,
        'pluginAsset': plugin_asset,
    }


def _format_whats_new_notes(whats_new_data, version):
    target = str(version or '').strip().lstrip('vV')
    if not target or not isinstance(whats_new_data, list):
        return ''
    entry = None
    for item in whats_new_data:
        if isinstance(item, dict) and str(item.get('version') or '').strip().lstrip('vV') == target:
            entry = item
            break
    if not entry or not isinstance(entry.get('changes'), list):
        return ''
    tag_map = {
        'add': '新增',
        'fix': '修复',
        'optimize': '优化',
        'remove': '移除',
        'revert': '回退',
    }
    lines = [f'## v{target}', '']
    for row in entry['changes']:
        if not isinstance(row, list) or len(row) < 2:
            continue
        kind = str(row[0] or '').strip()
        text = str(row[1] or '').strip()
        highlight = bool(row[2]) if len(row) > 2 else False
        if not text:
            continue
        label = tag_map.get(kind, kind)
        body = f'**{text}**' if highlight else text
        lines.append(f'- [{label}] {body}')
    return '\n'.join(lines) if len(lines) > 2 else ''


def _parse_expanded_assets_html(html_text, tag):
    if not html_text or not tag:
        return []
    prefix = f'/{UPDATE_REPO}/releases/download/{tag}/'
    pattern = re.compile(re.escape(prefix) + r'([^"\'<>\s?#]+)', re.IGNORECASE)
    assets = []
    seen = set()
    for m in pattern.finditer(html_text):
        raw_name = m.group(1)
        name = unquote(raw_name).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        assets.append({
            'name': name,
            'browser_download_url': f'https://github.com{prefix}{raw_name}',
            'size': 0,
        })
    return assets


def _fetch_release_via_web():
    headers = {'User-Agent': f'LyricAlignerServer/{SERVER_VERSION}'}
    req = urllib.request.Request(UPDATE_WEB_LATEST_URL, headers=headers, method='HEAD')
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            final_url = resp.geturl()
    except Exception:
        req = urllib.request.Request(UPDATE_WEB_LATEST_URL, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            final_url = resp.geturl()
    m = re.search(r'/releases/tag/([^/?#]+)', final_url or '')
    if not m:
        raise ValueError('仓库暂无正式发布')
    tag = unquote(m.group(1)).strip()
    version = tag.lstrip('vV').strip()

    assets = []
    assets_url = f'https://github.com/{UPDATE_REPO}/releases/expanded_assets/{tag}'
    req_assets = urllib.request.Request(assets_url, headers=headers)
    with urllib.request.urlopen(req_assets, timeout=10) as resp:
        html_text = resp.read(1024 * 1024).decode('utf-8', errors='replace')
    assets = _parse_expanded_assets_html(html_text, tag)

    notes = ''
    try:
        wn_url = f'{UPDATE_RAW_BASE_URL}/{tag}/src/whats-new.json'
        req_wn = urllib.request.Request(wn_url, headers=headers)
        with urllib.request.urlopen(req_wn, timeout=6) as resp:
            wn_data = json.loads(resp.read(512 * 1024).decode('utf-8'))
        notes = _format_whats_new_notes(wn_data, version)
    except Exception:
        pass

    return {
        'tag_name': tag,
        'html_url': final_url,
        'body': notes,
        'published_at': '',
        'assets': assets,
    }


def _friendly_update_error(exc):
    msg = str(exc or '').strip()
    low = msg.lower()
    if 'rate limit' in low or '403' in low or '429' in low:
        return 'GitHub 请求受限（rate limit），请稍后重试或点击「前往 Release 页面」手动查看'
    return msg[:180] or '网络异常'


def _check_for_update(force=False):
    now = time.time()
    with _UPDATE_LOCK:
        cached = _UPDATE_CACHE.get('result')
        if not force and cached and (now - _UPDATE_CACHE.get('checkedAt', 0.0) < 600.0):
            return cached
    last_exc = None
    data = None
    try:
        data = _fetch_release_via_web()
    except Exception as exc:
        last_exc = exc

    if data is None:
        req = urllib.request.Request(
            UPDATE_API_URL,
            headers={
                'User-Agent': f'LyricAlignerServer/{SERVER_VERSION}',
                'Accept': 'application/vnd.github+json',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read(2 * 1024 * 1024)
            data = json.loads(raw.decode('utf-8'))
        except Exception as exc:
            err_msg = _friendly_update_error(last_exc if (last_exc and '暂无正式发布' in str(last_exc)) else exc)
            return {
                'ok': False,
                'error': err_msg,
                'currentVersion': SERVER_VERSION,
                'installMode': _detect_install_mode(),
                'releaseUrl': f'https://github.com/{UPDATE_REPO}/releases',
            }

    result = _parse_release_info(data, SERVER_VERSION, _detect_install_mode())
    result['checkedAt'] = now
    if result.get('ok'):
        with _UPDATE_LOCK:
            _UPDATE_CACHE['checkedAt'] = now
            _UPDATE_CACHE['result'] = result
    return result


def _get_update_status():
    with _UPDATE_LOCK:
        return {
            'update': dict(_UPDATE_STATE),
            'latest': dict(_UPDATE_CACHE['result']) if isinstance(_UPDATE_CACHE.get('result'), dict) else None,
        }


def _normalize_proxy_url(raw_url):
    val = str(raw_url or '').strip()
    if not val:
        return ''
    if '://' not in val:
        val = f'http://{val}'
    return val


def _sync_system_proxy_env():
    """Sync OS/registry proxy settings into env vars for Rust/ureq-based Velopack."""
    try:
        proxies = urllib.request.getproxies() or {}
    except Exception:
        return
    if not isinstance(proxies, dict):
        return
    try:
        if not os.environ.get('HTTPS_PROXY') and not os.environ.get('https_proxy'):
            https_proxy = _normalize_proxy_url(proxies.get('https') or proxies.get('http'))
            if https_proxy:
                os.environ['HTTPS_PROXY'] = https_proxy
        if not os.environ.get('HTTP_PROXY') and not os.environ.get('http_proxy'):
            http_proxy = _normalize_proxy_url(proxies.get('http') or proxies.get('https'))
            if http_proxy:
                os.environ['HTTP_PROXY'] = http_proxy
    except Exception:
        pass


def _velopack_check_for_updates(vp_mod):
    _sync_system_proxy_env()
    source = vp_mod.HttpSource(VELOPACK_FEED_URL) if hasattr(vp_mod, 'HttpSource') else VELOPACK_FEED_URL
    mgr = vp_mod.UpdateManager(source)
    try:
        return mgr, mgr.check_for_updates()
    except Exception:
        if not hasattr(vp_mod, 'GithubSource'):
            raise
        fb_mgr = vp_mod.UpdateManager(vp_mod.GithubSource(f'https://github.com/{UPDATE_REPO}'))
        return fb_mgr, fb_mgr.check_for_updates()


def _start_self_update():
    if not IS_FROZEN:
        return 400, {'ok': False, 'error': '源码运行模式不支持一键覆盖更新，请使用 git pull 或下载安装包'}
    mode = _detect_install_mode()
    if mode == 'velopack':
        with _UPDATE_LOCK:
            if _UPDATE_STATE.get('state') in ('downloading', 'installing'):
                return 409, {'ok': False, 'error': '更新任务正在进行中', 'update': dict(_UPDATE_STATE)}
            _UPDATE_STATE.update({
                'state': 'downloading',
                'downloaded': 0,
                'total': 0,
                'percent': 0,
                'message': '正在检查并准备增量更新…',
                'targetVersion': '',
            })
            snapshot = dict(_UPDATE_STATE)

        def _vp_worker():
            try:
                import velopack as _vp
                mgr, upd_info = _velopack_check_for_updates(_vp)
                if upd_info is None:
                    with _UPDATE_LOCK:
                        _UPDATE_STATE.update({
                            'state': 'idle',
                            'percent': 100,
                            'message': '当前已是最新版本',
                        })
                    return

                target_ver = ''
                try:
                    t_rel = getattr(upd_info, 'TargetFullRelease', None) or getattr(upd_info, 'target_full_release', None)
                    target_ver = str(getattr(t_rel, 'Version', None) or getattr(t_rel, 'version', '') or '')
                except Exception:
                    pass

                def _on_progress(pct):
                    try:
                        p = int(max(0, min(100, int(pct))))
                    except Exception:
                        p = 0
                    with _UPDATE_LOCK:
                        _UPDATE_STATE.update({
                            'state': 'downloading',
                            'percent': p,
                            'targetVersion': target_ver,
                            'message': f'正在下载增量更新 v{target_ver}…' if target_ver else '正在下载增量更新…',
                        })

                with _UPDATE_LOCK:
                    _UPDATE_STATE.update({
                        'targetVersion': target_ver,
                        'message': f'正在下载增量更新 v{target_ver}…' if target_ver else '正在下载增量更新…',
                    })
                mgr.download_updates(upd_info, _on_progress)
                with _UPDATE_LOCK:
                    _UPDATE_STATE.update({
                        'state': 'installing',
                        'percent': 100,
                        'targetVersion': target_ver,
                        'message': '增量更新下载完成，正在应用并重启服务…',
                    })
                time.sleep(0.5)
                mgr.apply_updates_and_restart(upd_info)
            except Exception as exc:
                with _UPDATE_LOCK:
                    _UPDATE_STATE.update({
                        'state': 'error',
                        'message': f'增量更新失败：{str(exc)[:160]}',
                    })

        threading.Thread(target=_vp_worker, daemon=True).start()
        return 200, {'ok': True, 'update': snapshot}

    latest = _check_for_update(force=False)
    if not latest.get('ok'):
        return 422, {'ok': False, 'error': latest.get('error') or '无法获取最新版本信息'}
    asset = latest.get('installerAsset')
    if not asset or not asset.get('url'):
        return 422, {'ok': False, 'error': '最新发布未包含 Windows 安装包，请前往 Release 页面手动下载'}
    url = str(asset['url'])
    if not _is_allowed_update_url(url):
        return 422, {'ok': False, 'error': '更新下载地址不受信任'}
    target_ver = _sanitize_meta_str(latest.get('latestVersion') or '', 32) or 'latest'

    with _UPDATE_LOCK:
        if _UPDATE_STATE.get('state') in ('downloading', 'installing'):
            return 409, {'ok': False, 'error': '更新任务正在进行中', 'update': dict(_UPDATE_STATE)}
        _UPDATE_STATE.update({
            'state': 'downloading',
            'downloaded': 0,
            'total': int(asset.get('size') or 0),
            'percent': 0,
            'message': f'正在下载 v{target_ver} 安装包…',
            'targetVersion': target_ver,
        })
        snapshot = dict(_UPDATE_STATE)

    def _worker():
        safe_ver = re.sub(r'[^0-9A-Za-z._-]', '', target_ver) or 'latest'
        setup_path = Path(tempfile.gettempdir()) / f'LyricAlignerServer-Setup-{safe_ver}.exe'
        try:
            req = urllib.request.Request(
                url,
                headers={'User-Agent': f'LyricAlignerServer/{SERVER_VERSION}'},
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                if not _is_allowed_update_url(resp.geturl()):
                    raise ValueError('下载重定向目标不受信任')
                total = int(resp.headers.get('Content-Length') or asset.get('size') or 0)
                downloaded = 0
                with open(setup_path, 'wb') as fh:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        fh.write(chunk)
                        downloaded += len(chunk)
                        pct = int(min(100, round(downloaded * 100 / total))) if total > 0 else 0
                        with _UPDATE_LOCK:
                            _UPDATE_STATE.update({
                                'downloaded': downloaded,
                                'total': total,
                                'percent': pct,
                            })
            if not setup_path.is_file() or setup_path.stat().st_size < 2:
                raise ValueError('下载文件为空或损坏')
            with open(setup_path, 'rb') as fh:
                magic = fh.read(2)
            if magic != b'MZ':
                raise ValueError('下载文件不是有效的 Windows 安装程序')

            args = [str(setup_path), '/SP-', '/SILENT', '/CLOSEAPPLICATIONS'] if mode == 'installer' else [str(setup_path), '/CLOSEAPPLICATIONS']
            flags = 0
            if sys.platform == 'win32':
                flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0) | getattr(subprocess, 'DETACHED_PROCESS', 0)
            subprocess.Popen(args, cwd=str(setup_path.parent), creationflags=flags, close_fds=True)

            with _UPDATE_LOCK:
                _UPDATE_STATE.update({
                    'state': 'installing',
                    'percent': 100,
                    'message': '已启动安装程序，正在退出当前服务以完成升级…',
                })
            time.sleep(0.6)
            if _ACTIVE_TRAY_HWND and sys.platform == 'win32':
                try:
                    import ctypes
                    ctypes.windll.user32.PostMessageW(_ACTIVE_TRAY_HWND, 0x0010, 0, 0)
                    return
                except Exception:
                    pass
            if _ACTIVE_SERVER is not None:
                try:
                    _ACTIVE_SERVER.shutdown()
                except Exception:
                    pass
        except Exception as exc:
            try:
                if setup_path.is_file():
                    setup_path.unlink()
            except Exception:
                pass
            with _UPDATE_LOCK:
                _UPDATE_STATE.update({
                    'state': 'error',
                    'message': f'更新失败：{str(exc)[:160]}',
                })

    threading.Thread(target=_worker, daemon=True).start()
    return 200, {'ok': True, 'update': snapshot}


SONG_CACHE_PATH = ROOT / 'song_cache.json'
MAX_SONG_CACHES = 200
STARTED_AT = time.time()

_STATS_LOCK = threading.Lock()
_INFER_LOCK = threading.Lock()
_STATS = {
    'pcmCount': 0,
    'lineCount': 0,
    'predictCount': 0,
    'errorCount': 0,
}
_LATENCIES = deque(maxlen=50)
_RECENT_LOGS = deque(maxlen=30)
_SONG_CACHES = OrderedDict()
_CLIENT_INFO = None


def _parse_semver(ver):
    s = str(ver or '').strip().lstrip('vV')
    if not s:
        return None
    s = s.split('-', 1)[0].split('+', 1)[0]
    parts = s.split('.')
    if not all(p.isdigit() for p in parts[:3]) or not parts[0]:
        return None
    nums = [int(p) for p in parts[:3]]
    while len(nums) < 3:
        nums.append(0)
    return tuple(nums)


def _compare_semver(a, b):
    pa = _parse_semver(a)
    pb = _parse_semver(b)
    if pa is None or pb is None:
        return 0
    return (pa > pb) - (pa < pb)


def _parse_int_or_none(val):
    if val is None or str(val).strip() == '':
        return None
    try:
        return int(str(val).strip())
    except (TypeError, ValueError):
        return None


def _check_plugin_compat(plugin_version, api_version):
    pv = _sanitize_meta_str(plugin_version, 32)
    av = _parse_int_or_none(api_version)
    if av is not None:
        if av < MIN_API_VERSION:
            return {
                'compatible': False,
                'level': 'incompatible',
                'reason': f'插件 API v{av} 过旧，服务端支持 v{MIN_API_VERSION}–v{MAX_API_VERSION}，请升级插件',
            }
        if av > MAX_API_VERSION:
            return {
                'compatible': False,
                'level': 'incompatible',
                'reason': f'插件 API v{av} 过新，服务端支持 v{MIN_API_VERSION}–v{MAX_API_VERSION}，请升级服务端',
            }
    if pv and _parse_semver(pv) is not None and _compare_semver(pv, MIN_PLUGIN_VERSION) < 0:
        return {
            'compatible': False,
            'level': 'incompatible',
            'reason': f'插件版本 v{pv} 过旧，服务端要求 >= v{MIN_PLUGIN_VERSION}，请升级插件',
        }
    if not pv and av is None:
        return {
            'compatible': True,
            'level': 'warn',
            'reason': '未提供插件版本信息',
        }
    return {'compatible': True, 'level': 'ok', 'reason': ''}


CLIENT_OFFLINE_SEC = 65.0


def _format_connected_plugin(info, now=None):
    if not isinstance(info, dict):
        return None
    cur = time.time() if now is None else float(now)
    snap = dict(info)
    last_ts = float(snap.get('lastSeenTs') or 0.0)
    stale_sec = int(max(0.0, cur - last_ts)) if last_ts > 0 else 0
    snap['staleSec'] = stale_sec
    snap['online'] = (last_ts > 0) and ((cur - last_ts) <= CLIENT_OFFLINE_SEC)
    return snap


def _record_client_info(plugin_version, api_version):
    global _CLIENT_INFO
    pv = _sanitize_meta_str(plugin_version, 32)
    av = _parse_int_or_none(api_version)
    if not pv and av is None:
        return
    compat = _check_plugin_compat(pv, av)
    with _STATS_LOCK:
        _CLIENT_INFO = {
            'pluginVersion': pv or 'unknown',
            'apiVersion': av,
            'compatible': compat['compatible'],
            'level': compat['level'],
            'reason': compat['reason'],
            'lastSeen': time.strftime('%H:%M:%S'),
            'lastSeenTs': int(time.time()),
        }


def _dependency_checks():
    py_ver = f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}'
    py_ok = (3, 10) <= sys.version_info[:2] < (3, 13)
    specs = [
        ('numpy', '>=1.24,<2.0', False),
        ('scipy', '>=1.11,<2.0', False),
        ('onnxruntime', '>=1.17,<2.0', False),
        ('pypinyin', '>=0.49,<1.0', False),
        ('sudachipy', '>=0.6.8', True),
    ]
    packages = []
    core_ok = True
    for name, req, optional in specs:
        installed = ''
        ok = False
        try:
            installed = importlib_metadata.version(name)
            ok = True
        except importlib_metadata.PackageNotFoundError:
            try:
                mod = importlib.import_module(name)
                installed = str(getattr(mod, '__version__', '') or '').strip() or '已内置'
                ok = True
            except Exception:
                ok = optional
        except Exception:
            try:
                mod = importlib.import_module(name)
                installed = str(getattr(mod, '__version__', '') or '').strip() or '已内置'
                ok = True
            except Exception:
                ok = optional
        if not optional and not ok:
            core_ok = False
        packages.append({
            'name': name,
            'installed': installed,
            'required': req,
            'ok': ok,
            'optional': optional,
        })
    return {
        'pythonVersion': py_ver,
        'pythonReq': PYTHON_REQ,
        'pythonOk': py_ok,
        'coreOk': core_ok,
        'packages': packages,
    }


def _sanitize_meta_str(value, max_len=120):
    text = re.sub(r'[\x00-\x1f\x7f]+', ' ', str(value or '')).strip()
    return text[:max_len]


def _normalize_tokens(result):
    tokens = []
    if isinstance(result, list):
        for t in result:
            if isinstance(t, dict) and 'start_ms' in t and 'end_ms' in t:
                tokens.append({
                    'text': str(t.get('text', '')),
                    'start_ms': int(t['start_ms']),
                    'end_ms': int(t['end_ms']),
                    'start_char': int(t.get('start_char', 0)),
                    'end_char': int(t.get('end_char', 0)),
                })
    return tokens


def _load_song_caches():
    # Server no longer persists song_cache.json; cache lives in plugin localStorage.
    return


def _save_song_caches_locked():
    # Server no longer persists song_cache.json; cache lives in plugin localStorage.
    return


def _derive_song_meta(job, streaming, lang):
    raw_id = _sanitize_meta_str(job.get('songId', ''), 64)
    raw_name = _sanitize_meta_str(job.get('songName', ''), 120)
    raw_artist = _sanitize_meta_str(job.get('artist', ''), 120)
    raw_total = job.get('totalLines')
    total_lines = int(raw_total) if isinstance(raw_total, int) and raw_total >= 0 else 0
    if streaming:
        mode = 'online'
        song_id = raw_id or 'unknown'
        song_key = f'online:{song_id}'
        song_name = raw_name or (f'歌曲 {raw_id}' if raw_id else '未命名在线歌曲')
    else:
        mode = 'local'
        path = str(job.get('path', ''))
        stem = _sanitize_meta_str(Path(path).stem, 120) if path else ''
        song_id = raw_id or stem or 'local'
        song_key = f'local:{song_id}'
        song_name = raw_name or stem or '未命名本地歌曲'
    return {
        'songKey': song_key,
        'songId': song_id,
        'songName': song_name,
        'artist': raw_artist,
        'mode': mode,
        'lang': lang or 'auto',
        'totalLines': total_lines,
    }


def _record_song_line(meta, line_entry):
    key = meta['songKey']
    tokens = line_entry.get('tokens') or []
    if not tokens:
        return
    with _STATS_LOCK:
        now_ts = int(time.time())
        now_str = time.strftime('%Y-%m-%d %H:%M:%S')
        entry = _SONG_CACHES.get(key)
        if entry is None:
            entry = {
                'songKey': key,
                'songId': meta['songId'],
                'songName': meta['songName'],
                'artist': meta['artist'],
                'mode': meta['mode'],
                'lang': meta['lang'],
                'alignVersion': ALIGN_VERSION,
                'totalLines': meta['totalLines'],
                'updatedAt': now_str,
                'updatedTs': now_ts,
                'lines': [],
            }
            _SONG_CACHES[key] = entry
        else:
            if meta['songName'] and (not entry.get('songName') or entry['songName'].startswith('歌曲 ')):
                entry['songName'] = meta['songName']
            if meta['artist'] and not entry.get('artist'):
                entry['artist'] = meta['artist']
            if meta['totalLines'] > int(entry.get('totalLines', 0)):
                entry['totalLines'] = meta['totalLines']
            entry['lang'] = meta['lang'] or entry.get('lang', 'auto')
            entry['alignVersion'] = ALIGN_VERSION
            entry['updatedAt'] = now_str
            entry['updatedTs'] = now_ts
        lines = entry['lines']
        line_idx = int(line_entry.get('idx', -1))
        line_start = int(line_entry.get('start', 0))
        line_text = str(line_entry.get('text', '')).strip()
        replaced = False
        for i, existing in enumerate(lines):
            if (line_idx >= 0 and int(existing.get('idx', -2)) == line_idx) or (
                int(existing.get('start', -1)) == line_start and str(existing.get('text', '')).strip() == line_text
            ):
                lines[i] = line_entry
                replaced = True
                break
        if not replaced:
            lines.append(line_entry)
        lines.sort(key=lambda l: (int(l.get('idx', 0)), int(l.get('start', 0))))
        if entry.get('totalLines', 0) < len(lines):
            entry['totalLines'] = len(lines)
        _SONG_CACHES.move_to_end(key, last=False)
        while len(_SONG_CACHES) > MAX_SONG_CACHES:
            _SONG_CACHES.popitem(last=True)
        _save_song_caches_locked()


def _upsert_song_cache_batch(meta, line_entries):
    key = meta['songKey']
    valid_lines = [l for l in line_entries if l.get('tokens')]
    if not valid_lines:
        return False
    with _STATS_LOCK:
        now_ts = int(time.time())
        now_str = time.strftime('%Y-%m-%d %H:%M:%S')
        entry = _SONG_CACHES.get(key)
        if entry is None:
            entry = {
                'songKey': key,
                'songId': meta['songId'],
                'songName': meta['songName'],
                'artist': meta['artist'],
                'mode': meta['mode'],
                'lang': meta['lang'],
                'alignVersion': ALIGN_VERSION,
                'totalLines': max(meta['totalLines'], len(valid_lines)),
                'updatedAt': now_str,
                'updatedTs': now_ts,
                'lines': [],
            }
            _SONG_CACHES[key] = entry
        else:
            if meta['songName']:
                entry['songName'] = meta['songName']
            if meta['artist']:
                entry['artist'] = meta['artist']
            entry['lang'] = meta['lang'] or entry.get('lang', 'auto')
            entry['alignVersion'] = ALIGN_VERSION
            entry['totalLines'] = max(int(entry.get('totalLines', 0)), meta['totalLines'], len(valid_lines))
            entry['updatedAt'] = now_str
            entry['updatedTs'] = now_ts
        merged = {}
        for existing in entry['lines']:
            merged[(int(existing.get('idx', -1)), int(existing.get('start', 0)))] = existing
        for new_line in valid_lines:
            merged[(int(new_line.get('idx', -1)), int(new_line.get('start', 0)))] = new_line
        entry['lines'] = sorted(merged.values(), key=lambda l: (int(l.get('idx', 0)), int(l.get('start', 0))))
        entry['totalLines'] = max(entry['totalLines'], len(entry['lines']))
        _SONG_CACHES.move_to_end(key, last=False)
        while len(_SONG_CACHES) > MAX_SONG_CACHES:
            _SONG_CACHES.popitem(last=True)
        _save_song_caches_locked()
    return True


def _song_cache_summaries_locked():
    out = []
    for entry in _SONG_CACHES.values():
        lines = entry.get('lines') or []
        token_count = sum(len(l.get('tokens') or []) for l in lines)
        out.append({
            'songKey': entry['songKey'],
            'songId': entry.get('songId', ''),
            'songName': entry.get('songName', '未命名歌曲'),
            'artist': entry.get('artist', ''),
            'mode': entry.get('mode', 'online'),
            'lang': entry.get('lang', 'auto'),
            'alignVersion': entry.get('alignVersion', ALIGN_VERSION),
            'alignedLines': len(lines),
            'totalLines': max(int(entry.get('totalLines', 0)), len(lines)),
            'tokenCount': token_count,
            'updatedAt': entry.get('updatedAt', ''),
        })
    return out


_CACHE_DELETE_SEQ = 0
_CACHE_DELETE_ACK_SEQ = 0
_PENDING_CACHE_DELETES = {'all': False, 'keys': []}
_LATEST_PREDICT = {
    'id': 0,
    'time': '',
    'lang': 'auto',
    'totalLines': 0,
    'elapsedMs': 0.0,
    'activeIdx': 0,
    'lines': [],
}


def _set_latest_predict(lang, lines_data, elapsed_ms):
    with _STATS_LOCK:
        _LATEST_PREDICT['id'] += 1
        _LATEST_PREDICT['time'] = time.strftime('%H:%M:%S')
        _LATEST_PREDICT['lang'] = lang or 'auto'
        _LATEST_PREDICT['totalLines'] = len(lines_data)
        _LATEST_PREDICT['elapsedMs'] = round(float(elapsed_ms), 2)
        _LATEST_PREDICT['activeIdx'] = 0
        _LATEST_PREDICT['lines'] = list(lines_data)


def _sync_active_predict_line(start, text, result=None, lang='auto', elapsed_ms=0.0):
    target_text = str(text or '').strip()
    if not target_text:
        return
    target_start = int(start)
    tokens = []
    if isinstance(result, list):
        for t in result:
            if isinstance(t, dict) and 'start_ms' in t and 'end_ms' in t:
                tokens.append({
                    'text': str(t.get('text', '')),
                    'start_ms': int(t['start_ms']),
                    'end_ms': int(t['end_ms']),
                    'start_char': int(t.get('start_char', 0)),
                    'end_char': int(t.get('end_char', 0)),
                })
    with _STATS_LOCK:
        lines = _LATEST_PREDICT['lines']
        best_i = None
        best_dist = None
        for i, line in enumerate(lines):
            if str(line.get('text', '')).strip() == target_text:
                dist = abs(int(line.get('start', 0)) - target_start)
                if best_dist is None or dist < best_dist:
                    best_dist = dist
                    best_i = i
        if best_i is not None:
            _LATEST_PREDICT['activeIdx'] = best_i
            if tokens:
                lines[best_i]['tokens'] = tokens
                _LATEST_PREDICT['time'] = time.strftime('%H:%M:%S')
                _LATEST_PREDICT['elapsedMs'] = round(float(elapsed_ms), 2)
        elif tokens:
            entry_length = max(1, tokens[-1]['end_ms'] - target_start)
            lines.append({
                'idx': len(lines),
                'start': target_start,
                'length': entry_length,
                'text': target_text,
                'tokens': tokens,
            })
            if len(lines) > 120:
                del lines[0]
            _LATEST_PREDICT['id'] += 1
            _LATEST_PREDICT['time'] = time.strftime('%H:%M:%S')
            _LATEST_PREDICT['lang'] = lang or 'auto'
            _LATEST_PREDICT['totalLines'] = len(lines)
            _LATEST_PREDICT['elapsedMs'] = round(float(elapsed_ms), 2)
            _LATEST_PREDICT['activeIdx'] = len(lines) - 1


def _record_event(endpoint, lang, text, token_count, elapsed_ms, status, engine='', vocal_sep=False):
    preview = str(text or '').replace('\n', ' ').strip()
    if len(preview) > 36:
        preview = preview[:36] + '…'
    with _STATS_LOCK:
        if status == 200:
            if endpoint == '/pcm':
                _STATS['pcmCount'] += 1
                _LATENCIES.append(elapsed_ms)
            elif endpoint == '/line':
                _STATS['lineCount'] += 1
                _LATENCIES.append(elapsed_ms)
            elif endpoint == '/predict':
                _STATS['predictCount'] += 1
        else:
            _STATS['errorCount'] += 1
        _RECENT_LOGS.appendleft({
            'time': time.strftime('%H:%M:%S'),
            'endpoint': endpoint,
            'lang': lang or '-',
            'text': preview,
            'tokens': int(token_count),
            'ms': round(float(elapsed_ms), 1),
            'status': int(status),
            'engine': engine or '',
            'vocalSep': bool(vocal_sep),
        })


def _env_checks(dep_info=None):
    if dep_info is None:
        dep_info = _dependency_checks()
    _align_mod.ensure_loaded(load_session=False)
    dicts = getattr(_align_mod, 'DICTS', {}) or {}
    loaded_langs = sorted([k for k, v in dicts.items() if v])
    model_path = ROOT / '1218_hfa_model_new_dict' / 'model.onnx'
    key_path = ROOT / 'rnp.key'
    ffmpeg_path = shutil.which('ffmpeg')
    has_sudachi = getattr(_align_mod, '_JA_TOKENIZER', None) is not None
    eng_status = engine_manager.status()
    sep = eng_status['vocalSeparator']
    dep_parts = [f"Python {dep_info['pythonVersion']}"]
    for pkg in dep_info['packages']:
        if not pkg['optional']:
            dep_parts.append(f"{pkg['name']} {pkg['installed'] or '缺失'}")
    deps_ok = bool(dep_info['pythonOk'] and dep_info['coreOk'])
    return [
        {'id': 'ffmpeg', 'label': 'FFmpeg', 'ok': bool(ffmpeg_path), 'detail': ffmpeg_path or '仅本地文件对齐需要（在线播放无需 FFmpeg）'},
        {'id': 'deps', 'label': 'Python 依赖', 'ok': deps_ok, 'detail': ' · '.join(dep_parts)},
        {'id': 'model', 'label': 'HubertFA', 'ok': model_path.is_file(), 'detail': model_path.name if model_path.is_file() else '未下载（点击下方「导入 / 下载模型」获取）'},
        {'id': 'dicts', 'label': '三语词典', 'ok': len(loaded_langs) >= 3, 'detail': ' / '.join(loaded_langs) if loaded_langs else '随 HubertFA 模型包导入/下载'},
        {'id': 'sudachi', 'label': 'SudachiPy', 'ok': has_sudachi, 'detail': '已启用日文汉字拆分' if has_sudachi else '未安装（仅假名）'},
        {'id': 'vocal', 'label': '人声分离', 'ok': bool(sep['ready']), 'detail': sep['activeModel'] if sep['ready'] else f"将 ONNX 模型放入 {sep['modelsDir']}"},
        {'id': 'key', 'label': '通信密钥', 'ok': key_path.is_file(), 'detail': '已生成（可选增强）' if key_path.is_file() else '未生成'},
    ]


def _status_payload():
    _align_mod.ensure_loaded(load_session=False)
    cache_info = infer.cache_info()
    dep_info = _dependency_checks()
    with _STATS_LOCK:
        stats = dict(_STATS)
        avg_ms = round(sum(_LATENCIES) / len(_LATENCIES), 1) if _LATENCIES else 0.0
        logs = list(_RECENT_LOGS)
        connected_plugin = _format_connected_plugin(_CLIENT_INFO)
        if _LATEST_PREDICT['id'] == 0:
            latest_predict = None
        else:
            lp_lines = _LATEST_PREDICT['lines']
            active_idx = _LATEST_PREDICT['activeIdx']
            if not (0 <= active_idx < len(lp_lines)):
                active_idx = 0
            latest_predict = {
                'id': _LATEST_PREDICT['id'],
                'time': _LATEST_PREDICT['time'],
                'lang': _LATEST_PREDICT['lang'],
                'totalLines': _LATEST_PREDICT['totalLines'],
                'elapsedMs': _LATEST_PREDICT['elapsedMs'],
                'activeIdx': active_idx,
                'activeLine': lp_lines[active_idx] if lp_lines else None,
            }
        summaries = _song_cache_summaries_locked()
    eng_status = engine_manager.status()
    return {
        'ok': True,
        'version': SERVER_VERSION,
        'serverVersion': SERVER_VERSION,
        'apiVersion': API_VERSION,
        'minPluginVersion': MIN_PLUGIN_VERSION,
        'alignVersion': ALIGN_VERSION,
        'pid': os.getpid(),
        'port': PORT,
        'configuredPort': int(eng_status['engineConfig'].get('port', PORT)),
        'endpoint': f'http://127.0.0.1:{PORT}/line',
        'uptimeSec': int(max(0, time.time() - STARTED_AT)),
        'languages': sorted(list((getattr(_align_mod, 'DICTS', {}) or {}).keys())),
        'checks': _env_checks(dep_info),
        'dependencies': dep_info,
        'connectedPlugin': connected_plugin,
        'stats': {
            **stats,
            'avgInferMs': avg_ms,
            'cacheHits': cache_info.hits,
            'cacheMisses': cache_info.misses,
            'cacheSize': cache_info.currsize,
            'cacheMax': cache_info.maxsize,
        },
        'recentLogs': logs,
        'latestPredict': latest_predict,
        'songCaches': summaries,
        'songCacheCount': len(summaries),
        'songCacheLines': sum(s['alignedLines'] for s in summaries),
        'modelDownload': model_manager.download_state(),
        **eng_status,
    }


@lru_cache(maxsize=1500)
def infer(path, modified, start, length, text, lang, engine_mode, vocal_sep, vocal_model, is_rap, en_syllables=True):
    pcm = subprocess.check_output([
        'ffmpeg', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
        '-ss', str(start / 1000), '-i', path, '-t', str(length / 1000),
        '-ac', '1', '-ar', '44100', '-f', 'f32le', '-'
    ], timeout=12, creationflags=subprocess.CREATE_NO_WINDOW)
    wave = np.frombuffer(pcm, dtype='<f4')
    if wave.size < 13230 or np.max(np.abs(wave)) < 0.001:
        return [], 'hubertfa', False
    with _INFER_LOCK:
        return engine_manager.align_audio(wave, text, start, length, lang=lang, is_rap=is_rap, en_syllables=en_syllables)


class Handler(BaseHTTPRequestHandler):
    def _allowed_origin(self):
        origin = self.headers.get('Origin', '')
        if not origin:
            return '*'
        if origin.startswith('orpheus://') or origin == f'http://127.0.0.1:{PORT}':
            return origin
        return ''

    def _is_valid_host(self):
        return self.headers.get('Host') == f'127.0.0.1:{PORT}'

    def _is_authorized(self):
        if not self._is_valid_host():
            return False
        provided = self.headers.get('X-RNP-Key', '')
        if provided and secrets.compare_digest(provided.encode(), TOKEN.encode()):
            return True
        origin = self.headers.get('Origin', '')
        if origin.startswith('orpheus://'):
            return True
        return False

    def _send_common_headers(self):
        allow_origin = self._allowed_origin()
        if allow_origin:
            self.send_header('Access-Control-Allow-Origin', allow_origin)
            if allow_origin != '*':
                self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-RNP-Key, X-LyricAligner-Plugin-Version, X-LyricAligner-Api-Version')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Expose-Headers', 'X-HubertFA-Align-Version, X-LyricAligner-Server-Version, X-LyricAligner-Api-Version, X-LyricAligner-Min-Plugin-Version')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('X-HubertFA-Align-Version', ALIGN_VERSION)
        self.send_header('X-LyricAligner-Server-Version', SERVER_VERSION)
        self.send_header('X-LyricAligner-Api-Version', str(API_VERSION))
        self.send_header('X-LyricAligner-Min-Plugin-Version', MIN_PLUGIN_VERSION)

    def reply(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self._send_common_headers()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def reply_html(self, status, html_bytes):
        self.send_response(status)
        self._send_common_headers()
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(html_bytes)))
        self.end_headers()
        self.wfile.write(html_bytes)

    def do_OPTIONS(self):
        self.reply(200, {})

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if not self._is_valid_host():
            return self.reply(403, {'error': 'invalid host'})
        if path in ('/', '/index.html'):
            if UI_PATH.is_file():
                return self.reply_html(200, UI_PATH.read_bytes())
            return self.reply_html(404, b'<h1>ui.html not found</h1>')
        if path == '/favicon.ico':
            if ICON_PATH.is_file():
                ico_bytes = ICON_PATH.read_bytes()
                self.send_response(200)
                self._send_common_headers()
                self.send_header('Content-Type', 'image/x-icon')
                self.send_header('Cache-Control', 'public, max-age=86400')
                self.send_header('Content-Length', str(len(ico_bytes)))
                self.end_headers()
                self.wfile.write(ico_bytes)
                return
            return self.reply(404, {'error': 'not found'})
        if path == '/health':
            qs = parse_qs(parsed.query)
            pv = (qs.get('pluginVersion') or [''])[0] or self.headers.get('X-LyricAligner-Plugin-Version', '')
            av = (qs.get('apiVersion') or [''])[0] or self.headers.get('X-LyricAligner-Api-Version', '')
            if pv or av:
                _record_client_info(pv, av)
            payload = {
                'ok': True,
                'version': SERVER_VERSION,
                'serverVersion': SERVER_VERSION,
                'apiVersion': API_VERSION,
                'minPluginVersion': MIN_PLUGIN_VERSION,
                'alignVersion': ALIGN_VERSION,
                'executablePath': sys.executable if IS_FROZEN else '',
                'hideTrayIcon': bool(engine_manager.get_config().get('hideTrayIcon', False)),
                'capabilities': ['line', 'pcm', 'predict', 'songCache', 'pluginCacheSync', 'config', 'vocalSeparation', 'shutdown'],
            }
            with _STATS_LOCK:
                if _CACHE_DELETE_SEQ > _CACHE_DELETE_ACK_SEQ:
                    payload['pendingCacheDeletes'] = {
                        'seq': _CACHE_DELETE_SEQ,
                        'all': bool(_PENDING_CACHE_DELETES['all']),
                        'keys': list(_PENDING_CACHE_DELETES['keys']),
                    }
            return self.reply(200, payload)
        if path == '/api/status':
            return self.reply(200, _status_payload())
        if path == '/api/config':
            return self.reply(200, engine_manager.status())
        if path == '/api/models':
            return self.reply(200, model_manager.list_state())
        if path == '/api/update/check':
            qs = parse_qs(parsed.query)
            force = str((qs.get('force') or [''])[0]).strip() in ('1', 'true', 'yes')
            return self.reply(200, _check_for_update(force=force))
        if path == '/api/update/status':
            return self.reply(200, _get_update_status())
        if path == '/api/latest-predict':
            with _STATS_LOCK:
                snapshot = {
                    'id': _LATEST_PREDICT['id'],
                    'time': _LATEST_PREDICT['time'],
                    'lang': _LATEST_PREDICT['lang'],
                    'totalLines': _LATEST_PREDICT['totalLines'],
                    'elapsedMs': _LATEST_PREDICT['elapsedMs'],
                    'activeIdx': _LATEST_PREDICT['activeIdx'],
                    'lines': list(_LATEST_PREDICT['lines']),
                }
            return self.reply(200, snapshot)
        if path == '/api/song-cache':
            qs = parse_qs(parsed.query)
            key = (qs.get('key') or [''])[0]
            if not key:
                with _STATS_LOCK:
                    return self.reply(200, {'songs': _song_cache_summaries_locked()})
            with _STATS_LOCK:
                entry = _SONG_CACHES.get(key)
                if entry is None:
                    return self.reply(404, {'error': 'not found'})
                snapshot = dict(entry)
                snapshot['lines'] = list(entry.get('lines') or [])
            return self.reply(200, snapshot)
        return self.reply(404, {'error': 'not found'})

    def _is_same_origin_ui(self):
        if not self._is_valid_host():
            return False
        origin = self.headers.get('Origin', '')
        return (not origin) or origin == f'http://127.0.0.1:{PORT}'

    def _capture_client_headers(self):
        pv = self.headers.get('X-LyricAligner-Plugin-Version', '')
        av = self.headers.get('X-LyricAligner-Api-Version', '')
        if pv or av:
            _record_client_info(pv, av)

    def do_POST(self):
        t0 = time.perf_counter()
        parsed_post = urlparse(self.path)
        post_path = parsed_post.path
        if post_path in ('/line', '/pcm', '/predict', '/api/song-cache', '/api/config'):
            self._capture_client_headers()
        if post_path == '/api/models/import':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                qs = parse_qs(parsed_post.query)
                target = (qs.get('target') or [''])[0]
                filename = (qs.get('filename') or [''])[0]
                size = int(self.headers.get('Content-Length') or 0)
                self.connection.settimeout(120)
                res = model_manager.import_stream(target, filename, self.rfile, size)
                return self.reply(200, res)
            except Exception as error:
                return self.reply(422, {'error': str(error)[:160]})

        if post_path == '/api/models/download':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 16384:
                    raise ValueError('无效请求大小')
                payload = json.loads(self.rfile.read(size))
                state = model_manager.start_download(
                    target=str(payload.get('target', '')),
                    preset_id=str(payload.get('presetId', '')),
                    url=str(payload.get('url', '')),
                    filename=str(payload.get('filename', '')),
                    mirror=str(payload.get('mirror', 'auto')),
                )
                return self.reply(200, {'ok': True, 'download': state})
            except Exception as error:
                return self.reply(422, {'error': str(error)[:160]})

        if post_path == '/api/models/download/cancel':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            return self.reply(200, {'ok': True, 'download': model_manager.cancel_download()})

        if post_path == '/api/models/open-dir':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 4096:
                    raise ValueError('无效请求大小')
                payload = json.loads(self.rfile.read(size))
                return self.reply(200, model_manager.open_dir(str(payload.get('target', ''))))
            except Exception as error:
                return self.reply(422, {'error': str(error)[:160]})

        if post_path == '/api/models/delete':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 4096:
                    raise ValueError('无效请求大小')
                payload = json.loads(self.rfile.read(size))
                return self.reply(200, model_manager.delete_file(str(payload.get('target', '')), str(payload.get('filename', ''))))
            except FileNotFoundError:
                return self.reply(404, {'error': '文件不存在'})
            except Exception as error:
                return self.reply(422, {'error': str(error)[:160]})

        if post_path == '/api/update/apply':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            code, payload = _start_self_update()
            return self.reply(code, payload)

        if post_path == '/api/restart':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers.get('Content-Length') or 0)
                payload = json.loads(self.rfile.read(size)) if size > 0 else {}
                target_port = PORT
                if isinstance(payload, dict) and 'port' in payload:
                    p = _parse_valid_port(payload['port'])
                    if p is None:
                        return self.reply(422, {'error': '端口范围须为 1024-65535'})
                    target_port = p
                    engine_manager.update_config({'port': p})
                self.reply(200, {'ok': True, 'port': target_port, 'restarting': True})
                _trigger_restart(target_port)
                return
            except Exception as error:
                return self.reply(422, {'error': str(error)[:160]})

        if post_path == '/api/shutdown':
            if not (self._is_same_origin_ui() or self._is_authorized()):
                return self.reply(403, {'error': 'forbidden'})
            self.reply(200, {'ok': True, 'shuttingDown': True})
            threading.Timer(0.15, _request_graceful_exit).start()
            return

        if self.path == '/api/config':
            if not (self._is_same_origin_ui() or self._is_authorized()):
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 16384:
                    raise ValueError()
                payload = json.loads(self.rfile.read(size))
                if isinstance(payload, dict) and 'port' in payload:
                    if _parse_valid_port(payload['port']) is None:
                        return self.reply(422, {'error': '端口范围须为 1024-65535'})
                engine_manager.update_config(payload)
                return self.reply(200, {'ok': True, **engine_manager.status()})
            except Exception:
                return self.reply(422, {'error': 'invalid config'})

        if self.path == '/api/song-cache/delete':
            if not self._is_same_origin_ui():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 16384:
                    raise ValueError()
                payload = json.loads(self.rfile.read(size))
                global _CACHE_DELETE_SEQ
                with _STATS_LOCK:
                    _CACHE_DELETE_SEQ += 1
                    if payload.get('all'):
                        _SONG_CACHES.clear()
                        _PENDING_CACHE_DELETES['all'] = True
                        _PENDING_CACHE_DELETES['keys'] = []
                    else:
                        key = str(payload.get('songKey', ''))
                        if key in _SONG_CACHES:
                            del _SONG_CACHES[key]
                        if key and not _PENDING_CACHE_DELETES['all'] and key not in _PENDING_CACHE_DELETES['keys']:
                            _PENDING_CACHE_DELETES['keys'].append(key)
                    remaining = len(_SONG_CACHES)
                return self.reply(200, {'ok': True, 'remaining': remaining})
            except Exception:
                return self.reply(422, {'error': 'invalid input'})

        if self.path == '/api/plugin-cache/sync':
            if not self._is_authorized():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 2097152:
                    raise ValueError()
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError()
                payload = json.loads(body)
                raw_songs = payload.get('songs')
                if not isinstance(raw_songs, list):
                    raise ValueError()
                ack_seq = int(payload.get('ackDeleteSeq') or 0)
                global _CACHE_DELETE_ACK_SEQ
                with _STATS_LOCK:
                    if ack_seq > 0 and ack_seq >= _CACHE_DELETE_SEQ:
                        _CACHE_DELETE_ACK_SEQ = max(_CACHE_DELETE_ACK_SEQ, ack_seq)
                        _PENDING_CACHE_DELETES['all'] = False
                        _PENDING_CACHE_DELETES['keys'] = []
                    _SONG_CACHES.clear()
                    for item in raw_songs[:MAX_SONG_CACHES]:
                        if not isinstance(item, dict):
                            continue
                        key = _sanitize_meta_str(item.get('songKey', ''), 200)
                        if not key:
                            continue
                        raw_lines = item.get('lines') if isinstance(item.get('lines'), list) else []
                        clean_lines = []
                        for ln in raw_lines[:400]:
                            if not isinstance(ln, dict):
                                continue
                            tokens = _normalize_tokens(ln.get('tokens'))
                            clean_lines.append({
                                'idx': int(ln.get('idx', ln.get('lineIdx', 0)) or 0),
                                'start': int(ln.get('start', ln.get('startMs', 0)) or 0),
                                'length': int(ln.get('length', max(0, int(ln.get('endMs', 0) or 0) - int(ln.get('startMs', 0) or 0))) or 0),
                                'text': _sanitize_meta_str(ln.get('text', ''), 300),
                                'tokens': tokens,
                            })
                        updated_ts = int(item.get('updatedTs') or 0)
                        updated_at = _sanitize_meta_str(item.get('updatedAt', ''), 32)
                        if not updated_at and updated_ts > 0:
                            updated_at = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(updated_ts))
                        mode = 'local' if item.get('mode') == 'local' else 'online'
                        raw_id = _sanitize_meta_str(item.get('songId', ''), 64)
                        _SONG_CACHES[key] = {
                            'songKey': key,
                            'songId': raw_id,
                            'songName': _sanitize_meta_str(item.get('songName', ''), 120) or (f'歌曲 {raw_id}' if raw_id else key),
                            'artist': _sanitize_meta_str(item.get('artist', ''), 120),
                            'mode': mode,
                            'lang': _sanitize_meta_str(item.get('lang', 'auto'), 16) or 'auto',
                            'alignVersion': _sanitize_meta_str(item.get('alignVersion', ''), 32) or ALIGN_VERSION,
                            'totalLines': max(int(item.get('totalLines') or 0), len(clean_lines)),
                            'updatedAt': updated_at,
                            'updatedTs': updated_ts,
                            'lines': clean_lines,
                        }
                    count = len(_SONG_CACHES)
                return self.reply(200, {'ok': True, 'count': count})
            except Exception as error:
                self.log_error('plugin-cache sync error: %s', type(error).__name__)
                return self.reply(422, {'error': 'invalid input'})

        if self.path == '/api/song-cache':
            if not self._is_authorized():
                return self.reply(403, {'error': 'forbidden'})
            try:
                size = int(self.headers['Content-Length'])
                if not 0 < size <= 524288:
                    raise ValueError()
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError()
                payload = json.loads(body)
                mode = 'local' if payload.get('mode') == 'local' else 'online'
                lang = payload.get('lang', 'auto')
                if lang not in SUPPORTED_LANGS:
                    lang = 'auto'
                raw_id = _sanitize_meta_str(payload.get('songId', ''), 64)
                if not raw_id:
                    raise ValueError()
                meta = {
                    'songKey': f'{mode}:{raw_id}',
                    'songId': raw_id,
                    'songName': _sanitize_meta_str(payload.get('songName', ''), 120) or f'歌曲 {raw_id}',
                    'artist': _sanitize_meta_str(payload.get('artist', ''), 120),
                    'mode': mode,
                    'lang': lang,
                    'totalLines': int(payload.get('totalLines') or 0),
                }
                raw_lines = payload.get('lines')
                if not isinstance(raw_lines, list) or not raw_lines:
                    raise ValueError()
                entries = []
                for item in raw_lines[:300]:
                    if not isinstance(item, dict):
                        continue
                    tokens = _normalize_tokens(item.get('tokens'))
                    if not tokens:
                        continue
                    entries.append({
                        'idx': int(item.get('idx', 0)),
                        'start': int(item.get('start', 0)),
                        'length': int(item.get('length', 0)),
                        'text': _sanitize_meta_str(item.get('text', ''), 300),
                        'tokens': tokens,
                    })
                _upsert_song_cache_batch(meta, entries)
                return self.reply(200, {'ok': True, 'songKey': meta['songKey'], 'lines': len(entries)})
            except Exception as error:
                self.log_error('song-cache error: %s', type(error).__name__)
                return self.reply(422, {'error': 'invalid input'})

        if self.path not in ('/line', '/pcm', '/predict') or not self._is_authorized():
            if self.path in ('/line', '/pcm', '/predict'):
                _record_event(self.path, '-', f'403 {self.headers.get("Origin", "-")}', 0, (time.perf_counter() - t0) * 1000, 403)
            return self.reply(403, {})
        try:
            size = int(self.headers['Content-Length'])
            if self.path == '/predict':
                if not 0 < size <= 131072:
                    raise ValueError()
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError()
                payload = json.loads(body)
                lang = payload.get('lang', 'zh')
                en_syllables = bool(payload.get('enSyllables', True))
                items = payload.get('lines')
                if lang not in ('zh', 'ja', 'en', 'auto') or not isinstance(items, list) or not 1 <= len(items) <= 300:
                    raise ValueError()
                out = []
                live_lines = []
                total_tokens = 0
                for item in items:
                    idx, start, length, text = (item[k] for k in ('idx', 'start', 'length', 'text'))
                    if (type(idx) is not int or idx < 0
                            or type(start) is not int or not 0 <= start <= 86400000
                            or type(length) is not int or not 300 <= length <= 35000
                            or not isinstance(text, str)
                            or not 1 <= len(text) <= 300
                            or re.search(r'[\x00-\x1f\x7f]', text)
                            or not re.search(r'[\u3040-\u30ff\u3400-\u9fffA-Za-z]', text)):
                        continue
                    spans = predict_line(text, start, length, lang=lang, en_syllables=en_syllables)
                    if spans:
                        total_tokens += len(spans)
                        out.append([idx, spans])
                        live_lines.append({
                            'idx': idx,
                            'start': start,
                            'length': length,
                            'text': text,
                            'tokens': spans,
                        })
                elapsed_ms = (time.perf_counter() - t0) * 1000
                if live_lines:
                    _set_latest_predict(lang, live_lines, elapsed_ms)
                _record_event('/predict', lang, f'{len(out)} 行批量预测', total_tokens, elapsed_ms, 200)
                return self.reply(200, out)

            streaming = self.path == '/pcm'
            if not 0 < size <= 16384 + (35000 * 96 if streaming else 0):
                raise ValueError()
            body = self.rfile.read(size)
            if len(body) != size:
                raise ValueError()
            if streaming:
                body, _, pcm = body.partition(b'\n')
                if len(body) > 16384:
                    raise ValueError()
            job = json.loads(body)
            start, length, text = (job[k] for k in ('start', 'length', 'text'))
            lang = job.get('lang', 'zh')
            is_rap = bool(job.get('isRap', False))
            en_syllables = bool(job.get('enSyllables', True))
            if (lang not in SUPPORTED_LANGS
                    or not isinstance(text, str)
                    or not 1 <= len(text) <= 300
                    or re.search(r'[\x00-\x1f\x7f]', text)
                    or not ALIGNABLE_TEXT_RE.search(text)
                    or type(start) is not int or not 0 <= start <= 86400000
                    or type(length) is not int or not 300 <= length <= 35000):
                raise ValueError()
            used_engine = 'hubertfa'
            vocal_used = False
            if streaming:
                if len(pcm) != length * 96:
                    raise ValueError()
                samples = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
                if np.max(np.abs(samples)) < 0.001:
                    result = []
                else:
                    with _INFER_LOCK:
                        result, used_engine, vocal_used = engine_manager.align_audio(
                            resample_poly(samples, 147, 160), text, start, length,
                            lang=lang, is_rap=is_rap, en_syllables=en_syllables
                        )
            else:
                path = job['path']
                if not re.fullmatch(r'[a-zA-Z]:[\\/][^:]*\.(?:flac|mp3|wav|m4a|aac|ogg|opus|wma)', path, re.I):
                    raise ValueError()
                cfg = engine_manager.get_config()
                result, used_engine, vocal_used = infer(
                    path,
                    os.stat(path).st_mtime_ns,
                    start,
                    length,
                    text,
                    lang,
                    cfg['engine'] + ':' + cfg['primarySingingEngine'] + ':' + cfg['fallbackEngine'],
                    bool(cfg['vocalSeparation']),
                    cfg.get('vocalModel', ''),
                    is_rap,
                    en_syllables,
                )
            elapsed_ms = (time.perf_counter() - t0) * 1000
            _sync_active_predict_line(start, text, result=result, lang=lang, elapsed_ms=elapsed_ms)
            _record_event(self.path, lang, text, len(result), elapsed_ms, 200, engine=used_engine, vocal_sep=vocal_used)
        except Exception as error:
            self.log_error('Skipped line: %s', type(error).__name__)
            _record_event(self.path, '-', type(error).__name__, 0, (time.perf_counter() - t0) * 1000, 422)
            return self.reply(422, [])
        self.reply(200, result)

    def log_message(self, format, *args):
        # Keep stdout/stderr clean except errors.
        return

    def setup(self):
        super().setup()
        self.connection.settimeout(15)


def _tray_status_text():
    with _STATS_LOCK:
        aligned = _STATS['pcmCount'] + _STATS['lineCount']
    return f'运行中 · Align v{ALIGN_VERSION} · 已对齐 {aligned} 次'


def _is_existing_server_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{int(port)}/health', timeout=0.6) as resp:
            if resp.status != 200:
                return False
            data = json.loads(resp.read().decode('utf-8', errors='replace'))
            return isinstance(data, dict) and data.get('ok') is True and 'alignVersion' in data
    except Exception:
        return False


def _parse_cli_args(argv=None):
    parser = argparse.ArgumentParser(description='LyricAligner local alignment server')
    parser.add_argument('--no-tray', action='store_true', help='Disable Windows system tray icon')
    parser.add_argument('--port', type=int, default=None, help='Port to bind on 127.0.0.1 (1024-65535)')
    parser.add_argument('--follow-process', type=str, default='', help='Exit automatically when target process exits')
    # Ignore Velopack lifecycle flags such as --veloapp-firstrun / --veloapp-updated.
    args, _unknown = parser.parse_known_args(argv)
    return args


def _log_fatal_error(exc):
    try:
        import traceback
        log_path = ROOT / 'rnp.log'
        ts = time.strftime('%Y-%m-%d %H:%M:%S')
        with open(log_path, 'a', encoding='utf-8') as fh:
            fh.write(f'[{ts}] FATAL: {exc}\n{traceback.format_exc()}\n')
    except Exception:
        pass


if __name__ == '__main__':
    try:
        if IS_FROZEN:
            try:
                import velopack as _vp
                _vp.App().run()
            except Exception:
                pass
        args = _parse_cli_args()

        PORT = _resolve_startup_port(args.port)
        _ACTIVE_NO_TRAY = bool(args.no_tray or engine_manager.get_config().get('hideTrayIcon', False))
        _ACTIVE_FOLLOW_PROCESS = str(args.follow_process or '').strip()
        use_tray = (sys.platform == 'win32') and (not _ACTIVE_NO_TRAY)
        if _is_existing_server_running(PORT):
            if use_tray:
                try:
                    webbrowser.open(f'http://127.0.0.1:{PORT}/')
                except Exception:
                    pass
            sys.exit(0)
        with ThreadingHTTPServer(('127.0.0.1', PORT), Handler) as server:
            _ACTIVE_SERVER = server
            (ROOT / 'rnp.key').write_text(TOKEN, 'ascii')
            if _ACTIVE_FOLLOW_PROCESS:
                _start_process_watcher(_ACTIVE_FOLLOW_PROCESS)
            if use_tray:
                import tray
                server_thread = threading.Thread(target=server.serve_forever, daemon=True)
                server_thread.start()
                if not _align_mod.is_ready():
                    def _open_first_run():
                        try:
                            webbrowser.open(f'http://127.0.0.1:{PORT}/')
                        except Exception:
                            pass
                    threading.Timer(0.6, _open_first_run).start()
                try:
                    def _on_hwnd(hwnd):
                        global _ACTIVE_TRAY_HWND
                        _ACTIVE_TRAY_HWND = hwnd

                    tray.run_tray(
                        port=PORT,
                        icon_path=ICON_PATH,
                        log_path=ROOT / 'rnp.log',
                        start_script=APP_DIR / 'start.ps1',
                        get_status_text=_tray_status_text,
                        on_hwnd_ready=_on_hwnd,
                    )
                except KeyboardInterrupt:
                    pass
                finally:
                    server.shutdown()
                    server_thread.join(timeout=3)
            else:
                try:
                    server.serve_forever()
                except KeyboardInterrupt:
                    pass
    except Exception as exc:
        _log_fatal_error(exc)
        raise
