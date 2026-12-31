"""Unit tests for separator.py and engines.py."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

SERVER_DIR = Path(__file__).resolve().parent
HUBERT_ROOT = SERVER_DIR.parents[1] / 'HubertFA'
sys.path.insert(0, str(SERVER_DIR))

from separator import VocalSeparator, _classify_input_shape, _istft_channel, _stft_channel
from engines import EngineManager, align_recognized_to_lyric, is_rap_line


class _DummyAlign:
    DICTS = {'zh': {}, 'en': {}, 'ja': {}}

    def align(self, audio, txt, offset, lang='zh'):
        return [{'text': txt[0], 'start_ms': int(offset), 'end_ms': int(offset) + 500, 'start_char': 0, 'end_char': 1}]

    def tokenize_line(self, txt, lang_hint='zh'):
        return [(0, 1, txt[0], ['zh/a'])] if txt else []


class TestSeparatorAndEngines(unittest.TestCase):
    def test_shape_classification_and_stft_roundtrip(self):
        kind_mdx, spec_mdx = _classify_input_shape([1, 4, 3072, 256])
        self.assertEqual(kind_mdx, 'mdx')
        self.assertEqual(spec_mdx['n_fft'], 6144)

        kind_rof, spec_rof = _classify_input_shape([1, 2, 352800])
        self.assertEqual(kind_rof, 'roformer')
        self.assertEqual(spec_rof['chunk_samples'], 352800)

        t = np.linspace(0, 0.25, 11025, endpoint=False, dtype=np.float32)
        sig = 0.5 * np.sin(2 * np.pi * 440.0 * t).astype(np.float32)
        win = np.hanning(1024).astype(np.float32)
        spec = _stft_channel(sig, 1024, 256, win)
        rec = _istft_channel(spec, 1024, 256, win, len(sig))
        self.assertEqual(len(rec), len(sig))
        self.assertLess(float(np.max(np.abs(rec - sig))), 1e-4)

    def test_separator_graceful_fallback_without_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            sep = VocalSeparator(Path(tmp) / 'vocal')
            wave = np.ones(4410, dtype=np.float32) * 0.2
            out, did = sep.separate_vocals(wave)
            self.assertFalse(did)
            self.assertEqual(len(out), len(wave))
            self.assertFalse(sep.status()['ready'])

    def test_is_rap_line(self):
        self.assertTrue(is_rap_line('one two three four five six seven eight nine', 1500))
        self.assertTrue(is_rap_line('一二三四五六七八九十十一十二', 1500))
        self.assertFalse(is_rap_line('slow singing line', 4000))
        self.assertFalse(is_rap_line('short', 400))

    def test_align_recognized_to_lyric_multilang(self):
        rec_ko = [
            {'text': '사랑', 'start_ms': 1000, 'end_ms': 1800},
            {'text': '영원히', 'start_ms': 2200, 'end_ms': 3200},
        ]
        ko_out = align_recognized_to_lyric('사랑해요 영원히', rec_ko, 1000, 3000)
        self.assertGreaterEqual(len(ko_out), 6)
        for i in range(1, len(ko_out)):
            self.assertGreaterEqual(ko_out[i]['start_ms'], ko_out[i - 1]['end_ms'])

        rec_fr = [
            {'text': 'je', 'start_ms': 500, 'end_ms': 700},
            {'text': 'cœur', 'start_ms': 1600, 'end_ms': 2400},
        ]
        fr_out = align_recognized_to_lyric('je aime cœur', rec_fr, 500, 2500)
        self.assertEqual(len(fr_out), 3)
        self.assertEqual(fr_out[0]['start_ms'], 500)
        self.assertEqual(fr_out[2]['text'], 'cœur')

    def test_engine_config_persistence_and_routing(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = EngineManager(Path(tmp), _DummyAlign())
            # Default routes zh/ja/en to hubertfa
            self.assertEqual(mgr.resolve_engine(lang='zh', text='你好', length_ms=2000), 'hubertfa')
            self.assertEqual(mgr.resolve_engine(lang='ja', text='心が', length_ms=2000), 'hubertfa')

            # Persist config changes
            mgr.update_config({
                'port': 19888,
                'engine': 'auto',
                'primarySingingEngine': 'sofa',
                'vocalSeparation': True,
                'fallbackEngine': 'whisperx',
            })
            mgr2 = EngineManager(Path(tmp), _DummyAlign())
            cfg = mgr2.get_config()
            self.assertEqual(cfg['port'], 19888)
            mgr2.update_config({'port': 80})  # out of range ignored
            self.assertEqual(mgr2.get_config()['port'], 19888)
            self.assertEqual(cfg['primarySingingEngine'], 'sofa')
            self.assertTrue(cfg['vocalSeparation'])
            self.assertEqual(cfg['fallbackEngine'], 'whisperx')

            # Mock sofa + sherpa + whisperx readiness
            fake_status = {
                'hubertfa': {'ready': True},
                'sofa': {'ready': True},
                'sherpa': {'ready': True},
                'whisperx': {'ready': True},
            }
            with mock.patch.object(mgr2, 'engine_statuses', return_value=fake_status):
                # Singing uses primarySingingEngine (sofa)
                self.assertEqual(mgr2.resolve_engine(lang='zh', text='你好', length_ms=3000), 'sofa')
                # Korean / French / Rap route to configured fallbackEngine (whisperx)
                self.assertEqual(mgr2.resolve_engine(lang='ko', text='사랑해', length_ms=3000), 'whisperx')
                self.assertEqual(mgr2.resolve_engine(lang='fr', text='mon cœur', length_ms=3000), 'whisperx')
                self.assertEqual(
                    mgr2.resolve_engine(lang='en', text='one two three four five six seven eight nine', length_ms=1500),
                    'whisperx',
                )
                # Explicit override wins
                mgr2.update_config({'engine': 'sherpa'})
                self.assertEqual(mgr2.resolve_engine(lang='zh', text='你好', length_ms=3000), 'sherpa')

    def test_model_manager_import_zip_and_security(self):
        import io
        import zipfile
        from model_manager import ModelManager, validate_download_url, _safe_extract_archive

        with tempfile.TemporaryDirectory() as tmp:
            mm = ModelManager(Path(tmp))
            # Loose non-archive files must be rejected on local import
            for loose_name in ('test_vocal.onnx', 'vocab.json', 'dict.txt'):
                raw = b'dummy-bytes'
                with self.assertRaises(ValueError):
                    mm.import_stream('vocal', loose_name, io.BytesIO(raw), len(raw))

            # Safe zip extraction (flattened) and deletion
            zbuf = io.BytesIO()
            with zipfile.ZipFile(zbuf, 'w') as zf:
                zf.writestr('nested/model.onnx', b'abc')
                zf.writestr('nested/tokens.txt', b'a 0\n')
                zf.writestr('nested/ignore.exe', b'nope')
            zbytes = zbuf.getvalue()
            zres = mm.import_stream('sherpa', 'bundle.zip', io.BytesIO(zbytes), len(zbytes))
            self.assertEqual(sorted(zres['files']), ['model.onnx', 'tokens.txt'])
            self.assertFalse((Path(tmp) / 'models' / 'sherpa' / 'ignore.exe').exists())
            mm.delete_file('sherpa', 'model.onnx')
            self.assertFalse((Path(tmp) / 'models' / 'sherpa' / 'model.onnx').exists())

            # HubertFA archive must contain model.onnx and vocab.json
            hfa_bad = io.BytesIO()
            with zipfile.ZipFile(hfa_bad, 'w') as zf:
                zf.writestr('1218_hfa_model_new_dict/model.onnx', b'onnx-only')
            hfa_bad_bytes = hfa_bad.getvalue()
            with self.assertRaises(ValueError):
                mm.import_stream('hubertfa', 'incomplete.zip', io.BytesIO(hfa_bad_bytes), len(hfa_bad_bytes))
            self.assertFalse((Path(tmp) / '1218_hfa_model_new_dict' / 'model.onnx').exists())

            hfa_ok = io.BytesIO()
            with zipfile.ZipFile(hfa_ok, 'w') as zf:
                zf.writestr('1218_hfa_model_new_dict/model.onnx', b'onnx-data')
                zf.writestr('1218_hfa_model_new_dict/vocab.json', b'{}')
            hfa_ok_bytes = hfa_ok.getvalue()
            hres = mm.import_stream('hubertfa', '1218_hfa_model_new_dict.zip', io.BytesIO(hfa_ok_bytes), len(hfa_ok_bytes))
            self.assertEqual(sorted(hres['files']), ['model.onnx', 'vocab.json'])

            # Zip-slip rejection
            bad_zip = Path(tmp) / 'bad.zip'
            with zipfile.ZipFile(bad_zip, 'w') as zf:
                zf.writestr('../escape.onnx', b'evil')
            with self.assertRaises(ValueError):
                _safe_extract_archive(bad_zip, Path(tmp) / 'models' / 'sofa')

            # Download URL allowlist / SSRF rejection
            self.assertTrue(validate_download_url('https://github.com/wolfgitpr/HubertFA/releases/download/v0.0.7/x.zip'))
            with self.assertRaises(ValueError):
                validate_download_url('http://169.254.169.254/latest/meta-data/')
            with self.assertRaises(ValueError):
                validate_download_url('https://evil.example.com/model.onnx')

    def test_version_manifest_sync(self):
        import re
        root_dir = SERVER_DIR.parent
        ver_data = json.loads((root_dir / 'version.json').read_text('utf-8'))
        manifest_data = json.loads((root_dir / 'src' / 'manifest.json').read_text('utf-8'))
        dist_manifest = json.loads((root_dir / 'dist' / 'manifest.json').read_text('utf-8'))
        main_js = (root_dir / 'src' / 'main.js').read_text('utf-8')
        m_ver = re.search(r"const PLUGIN_VERSION = '([^']+)'", main_js)
        m_api = re.search(r"const API_VERSION = (\d+)", main_js)
        self.assertIsNotNone(m_ver)
        self.assertIsNotNone(m_api)
        import server as srv
        self.assertEqual(manifest_data['version'], ver_data['pluginVersion'])
        self.assertEqual(dist_manifest['version'], ver_data['pluginVersion'])
        self.assertEqual(m_ver.group(1), ver_data['pluginVersion'])
        self.assertEqual(int(m_api.group(1)), ver_data['apiVersion'])
        self.assertEqual(srv.SERVER_VERSION, ver_data['serverVersion'])
        self.assertEqual(srv.API_VERSION, ver_data['apiVersion'])

    def test_semver_and_plugin_compat(self):
        import server as srv
        self.assertEqual(srv._compare_semver('0.3.0', '0.3.0'), 0)
        self.assertEqual(srv._compare_semver('0.3.1', '0.3.0'), 1)
        self.assertEqual(srv._compare_semver('0.2.9', '0.3.0'), -1)
        self.assertEqual(srv._compare_semver('1.0.0-beta.1', '1.0.0'), 0)
        self.assertTrue(srv._check_plugin_compat('0.3.0', 1)['compatible'])
        self.assertEqual(srv._check_plugin_compat('0.3.0', 1)['level'], 'ok')
        old_plugin = srv._check_plugin_compat('0.2.0', 1)
        self.assertFalse(old_plugin['compatible'])
        self.assertEqual(old_plugin['level'], 'incompatible')
        bad_api = srv._check_plugin_compat('0.3.0', 2)
        self.assertFalse(bad_api['compatible'])
        self.assertEqual(bad_api['level'], 'incompatible')
        old_api = srv._check_plugin_compat('0.3.0', 0)
        self.assertFalse(old_api['compatible'])

    def test_dependency_checks(self):
        import importlib.metadata as importlib_metadata
        import server as srv
        dep = srv._dependency_checks()
        self.assertTrue(dep['pythonOk'])
        self.assertTrue(dep['coreOk'])
        names = {p['name'] for p in dep['packages']}
        for req in ('numpy', 'scipy', 'onnxruntime', 'pypinyin'):
            self.assertIn(req, names)

        # Simulate frozen PyInstaller build where .dist-info metadata is absent.
        with mock.patch.object(
            srv.importlib_metadata,
            'version',
            side_effect=importlib_metadata.PackageNotFoundError('missing'),
        ):
            frozen_dep = srv._dependency_checks()
            self.assertTrue(frozen_dep['coreOk'])
            for pkg in frozen_dep['packages']:
                if not pkg['optional']:
                    self.assertTrue(pkg['ok'], f"{pkg['name']} should fall back to module import")
                    self.assertTrue(bool(pkg['installed']))

    def test_align_runtime_empty_data_dir_no_crash(self):
        import align_runtime
        with tempfile.TemporaryDirectory() as tmp:
            align_runtime.init_root(Path(tmp))
            try:
                self.assertFalse(align_runtime.is_ready())
                self.assertFalse(align_runtime.ensure_loaded(load_session=True))
                spans = align_runtime.predict_line('你好世界', 1000, 3000, lang='zh')
                self.assertGreaterEqual(len(spans), 4)
                with self.assertRaises(RuntimeError):
                    align_runtime.align(np.zeros(44100, dtype=np.float32), '你好', 0, lang='zh')
            finally:
                align_runtime.init_root(HUBERT_ROOT)

    def test_tray_frozen_autostart_command(self):
        import tray
        with mock.patch.object(sys, 'frozen', True, create=True), \
             mock.patch.object(sys, 'executable', r'C:\Apps\LyricAlignerServer\LyricAlignerServer.exe'):
            cmd = tray._autostart_command(Path(r'C:\Apps\LyricAlignerServer\start.ps1'))
            self.assertTrue(cmd.startswith('"') and cmd.endswith('"'))
            self.assertIn('LyricAlignerServer.exe', cmd)
            self.assertNotIn('powershell.exe', cmd.lower())

    def test_status_payload_hot_loads_languages(self):
        import align_runtime
        import server as srv
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp) / '1218_hfa_model_new_dict'
            model_dir.mkdir(parents=True, exist_ok=True)
            (model_dir / 'zh.txt').write_text('ni\tn i\n', 'utf-8')
            (model_dir / 'en.txt').write_text('hi\th ay\n', 'utf-8')
            (model_dir / 'ja.txt').write_text('a\ta\n', 'utf-8')
            (model_dir / 'vocab.json').write_text(json.dumps({
                'vocab': {'SP': 0, 'zh/n': 1, 'zh/i': 2, 'en/h': 3, 'en/ay': 4, 'ja/a': 5},
                'dictionaries': {'zh': 'zh.txt', 'en': 'en.txt', 'ja': 'ja.txt'},
            }), 'utf-8')
            align_runtime.init_root(Path(tmp))
            try:
                payload = srv._status_payload()
                self.assertIn('zh', payload['languages'])
                self.assertIn('en', payload['languages'])
                self.assertIn('ja', payload['languages'])
            finally:
                align_runtime.init_root(srv.ROOT)

    def test_single_instance_probe(self):
        import socket
        import server as srv
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(('127.0.0.1', 0))
            unused_port = s.getsockname()[1]
        self.assertFalse(srv._is_existing_server_running(unused_port))

    def test_parse_release_info(self):
        import server as srv
        sample = {
            'tag_name': 'v0.3.1',
            'html_url': 'https://github.com/SUlTlUS/LyricAligner/releases/tag/v0.3.1',
            'body': '## v0.3.1\n- fix',
            'published_at': '2026-12-30T10:00:00Z',
            'assets': [
                {
                    'name': 'LyricAligner-0.3.1.plugin',
                    'browser_download_url': 'https://github.com/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAligner-0.3.1.plugin',
                    'size': 73000,
                },
                {
                    'name': 'LyricAlignerServer-Setup-0.3.1.exe',
                    'browser_download_url': 'https://github.com/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-Setup-0.3.1.exe',
                    'size': 45000000,
                },
                {
                    'name': 'LyricAlignerServer-win64.zip',
                    'browser_download_url': 'https://github.com/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-win64.zip',
                    'size': 48000000,
                },
            ],
        }
        info = srv._parse_release_info(sample, current_version='0.3.0', install_mode='installer')
        self.assertTrue(info['ok'])
        self.assertTrue(info['hasUpdate'])
        self.assertTrue(info['canAutoUpdate'])
        self.assertEqual(info['latestVersion'], '0.3.1')
        self.assertEqual(info['installerAsset']['name'], 'LyricAlignerServer-Setup-0.3.1.exe')
        self.assertEqual(info['zipAsset']['name'], 'LyricAlignerServer-win64.zip')
        self.assertEqual(info['pluginAsset']['name'], 'LyricAligner-0.3.1.plugin')

        same = srv._parse_release_info(sample, current_version='0.3.1', install_mode='installer')
        self.assertFalse(same['hasUpdate'])

        src_mode = srv._parse_release_info(sample, current_version='0.3.0', install_mode='source')
        self.assertTrue(src_mode['hasUpdate'])
        self.assertFalse(src_mode['canAutoUpdate'])

        self.assertTrue(srv._is_allowed_update_url(info['installerAsset']['url']))
        self.assertFalse(srv._is_allowed_update_url('http://github.com/foo.exe'))
        self.assertFalse(srv._is_allowed_update_url('https://evil.example/foo.exe'))

        vp_sample = {
            'tag_name': 'v0.3.1',
            'html_url': 'https://github.com/SUlTlUS/LyricAligner/releases/tag/v0.3.1',
            'body': '## v0.3.1\n- velopack',
            'published_at': '',
            'assets': [
                {
                    'name': 'LyricAlignerServer-win-Setup.exe',
                    'browser_download_url': 'https://github.com/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-win-Setup.exe',
                    'size': 46000000,
                },
                {
                    'name': 'LyricAlignerServer-win-Portable.zip',
                    'browser_download_url': 'https://github.com/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-win-Portable.zip',
                    'size': 49000000,
                },
            ],
        }
        vp_info = srv._parse_release_info(vp_sample, current_version='0.3.0', install_mode='velopack')
        self.assertTrue(vp_info['hasUpdate'])
        self.assertTrue(vp_info['canAutoUpdate'])
        self.assertEqual(vp_info['installerAsset']['name'], 'LyricAlignerServer-win-Setup.exe')
        self.assertEqual(vp_info['zipAsset']['name'], 'LyricAlignerServer-win-Portable.zip')

    def test_web_update_parsers(self):
        import server as srv
        html = '''
        <ul>
          <li><a href="/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAligner-0.3.1.plugin">plugin</a></li>
          <li><a href="/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-Setup-0.3.1.exe">setup</a></li>
          <li><a href="/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-Setup-0.3.1.exe">dup</a></li>
          <li><a href="/SUlTlUS/LyricAligner/releases/download/v0.3.1/LyricAlignerServer-win64.zip">zip</a></li>
        </ul>
        '''
        assets = srv._parse_expanded_assets_html(html, 'v0.3.1')
        self.assertEqual(len(assets), 3)
        notes_data = [{
            'version': '0.3.1',
            'changes': [
                ['add', '新增功能', True],
                ['fix', '修复问题', False],
            ],
        }]
        notes = srv._format_whats_new_notes(notes_data, 'v0.3.1')
        self.assertIn('## v0.3.1', notes)
        self.assertIn('- [新增] **新增功能**', notes)
        self.assertIn('- [修复] 修复问题', notes)
        info = srv._parse_release_info(
            {
                'tag_name': 'v0.3.1',
                'html_url': 'https://github.com/SUlTlUS/LyricAligner/releases/tag/v0.3.1',
                'body': notes,
                'published_at': '',
                'assets': assets,
            },
            current_version='0.3.0',
            install_mode='installer',
        )
        self.assertTrue(info['hasUpdate'])
        self.assertTrue(info['canAutoUpdate'])
        self.assertEqual(info['installerAsset']['name'], 'LyricAlignerServer-Setup-0.3.1.exe')
        self.assertEqual(srv._format_whats_new_notes(notes_data, '9.9.9'), '')

    def test_tray_icon_multi_res_and_dpi_helpers(self):
        from PIL import Image
        import tray
        ico_path = SERVER_DIR / 'tray.ico'
        self.assertTrue(ico_path.is_file())
        with Image.open(ico_path) as im:
            sizes = im.info.get('sizes') or set()
            for req in ((16, 16), (20, 20), (24, 24), (32, 32), (48, 48), (256, 256)):
                self.assertIn(req, sizes, f'tray.ico missing size {req}')
        cx, cy = tray._get_tray_icon_size()
        self.assertGreaterEqual(cx, 16)
        self.assertGreaterEqual(cy, 16)

    def test_cli_args_ignores_velopack_flags(self):
        import server as srv
        args = srv._parse_cli_args(['--veloapp-firstrun', '0.3.0', '--port', '19765', '--no-tray'])
        self.assertEqual(args.port, 19765)
        self.assertTrue(args.no_tray)
        args2 = srv._parse_cli_args(['--veloapp-updated', '0.3.1'])
        self.assertIsNone(args2.port)
        self.assertFalse(args2.no_tray)

    def test_connected_plugin_online_and_offline_timeout(self):
        import server as srv
        now = 1000.0
        fresh = {'pluginVersion': '0.3.0', 'apiVersion': 1, 'compatible': True, 'level': 'ok', 'reason': '', 'lastSeen': '12:00:00', 'lastSeenTs': now - 10.0}
        res_fresh = srv._format_connected_plugin(fresh, now=now)
        self.assertTrue(res_fresh['online'])
        self.assertEqual(res_fresh['staleSec'], 10)

        stale = dict(fresh, lastSeenTs=now - srv.CLIENT_OFFLINE_SEC - 5.0)
        res_stale = srv._format_connected_plugin(stale, now=now)
        self.assertFalse(res_stale['online'])
        self.assertGreater(res_stale['staleSec'], int(srv.CLIENT_OFFLINE_SEC))

        self.assertIsNone(srv._format_connected_plugin(None, now=now))


class EnglishSyllableTests(unittest.TestCase):
    def test_split_en_word_to_syllables(self):
        import align_runtime
        self.assertEqual(align_runtime.split_en_word_to_syllables('beautiful'), ['beau', 'ti', 'ful'])
        self.assertEqual(align_runtime.split_en_word_to_syllables('Beautiful'), ['Beau', 'ti', 'ful'])
        self.assertEqual(align_runtime.split_en_word_to_syllables('tomorrow'), ['to', 'mor', 'row'])
        self.assertEqual(align_runtime.split_en_word_to_syllables('through'), ['through'])
        self.assertEqual(align_runtime.split_en_word_to_syllables('the'), ['the'])
        self.assertEqual(align_runtime.split_en_word_to_syllables("don't"), ["don't"])

    def test_align_en_word_syllables_exact_and_mismatch(self):
        import align_runtime
        # Exact K == M (3 ortho, 3 phoneme nuclei)
        beau_phs = ['en/b', 'en/y', 'en/uw', 'en/t', 'en/ah', 'en/f', 'en/ah', 'en/l']
        aligned = align_runtime._align_en_word_syllables('beautiful', 0, beau_phs)
        self.assertEqual([t[2] for t in aligned], ['beau', 'ti', 'ful'])
        self.assertEqual(''.join(t[2] for t in aligned), 'beautiful')
        self.assertEqual(aligned[0][0], 0)
        self.assertEqual(aligned[-1][1], len('beautiful'))
        self.assertEqual([p for t in aligned for p in t[3]], beau_phs)

        # Mismatch K != M (3 ortho, 2 phoneme nuclei -> merges shortest ortho pair)
        mismatched = align_runtime._align_en_word_syllables('memory', 5, ['en/m', 'en/eh', 'en/m', 'en/iy'])
        self.assertEqual(''.join(t[2] for t in mismatched), 'memory')
        self.assertEqual(len(mismatched), 2)
        self.assertEqual(mismatched[0][0], 5)
        self.assertEqual(mismatched[-1][1], 5 + len('memory'))

        # Single-syllable word stays intact
        single = align_runtime._align_en_word_syllables('night', 0, ['en/n', 'en/ay', 'en/t'])
        self.assertEqual(single, [(0, 5, 'night', ['en/n', 'en/ay', 'en/t'])])


class HideTrayAndFollowProcessTests(unittest.TestCase):
    def test_hide_tray_config_persists_and_cli_parses_follow_process(self):
        import tempfile
        from pathlib import Path
        from engines import EngineManager
        import align_runtime
        import server

        with tempfile.TemporaryDirectory() as tmp:
            mgr = EngineManager(Path(tmp), align_runtime)
            self.assertFalse(mgr.get_config()['hideTrayIcon'])
            mgr.update_config({'hideTrayIcon': True})
            mgr2 = EngineManager(Path(tmp), align_runtime)
            self.assertTrue(mgr2.get_config()['hideTrayIcon'])

        args = server._parse_cli_args(['--no-tray', '--follow-process', 'cloudmusic.exe'])
        self.assertTrue(args.no_tray)
        self.assertEqual(args.follow_process, 'cloudmusic.exe')

    def test_migrate_legacy_velopack_data_preserves_existing_files(self):
        import tempfile
        from pathlib import Path
        import server

        with tempfile.TemporaryDirectory() as tmp:
            legacy = Path(tmp) / 'legacy'
            target = Path(tmp) / 'roaming'
            (legacy / '1218_hfa_model_new_dict').mkdir(parents=True)
            (legacy / 'models' / 'vocal').mkdir(parents=True)
            (legacy / '1218_hfa_model_new_dict' / 'model.onnx').write_bytes(b'new-model')
            (legacy / 'models' / 'vocal' / 'x.onnx').write_bytes(b'vocal-model')
            (legacy / 'config.json').write_text('{"port": 19765}', 'utf-8')
            (target / '1218_hfa_model_new_dict').mkdir(parents=True)
            (target / '1218_hfa_model_new_dict' / 'model.onnx').write_bytes(b'keep-existing')

            server._migrate_legacy_velopack_data(legacy, target)
            self.assertEqual((target / '1218_hfa_model_new_dict' / 'model.onnx').read_bytes(), b'keep-existing')
            self.assertEqual((target / 'models' / 'vocal' / 'x.onnx').read_bytes(), b'vocal-model')
            self.assertEqual((target / 'config.json').read_text('utf-8'), '{"port": 19765}')


class VelopackUpdateTests(unittest.TestCase):
    def test_sync_system_proxy_env_normalizes_and_preserves_existing(self):
        import os
        import server

        with mock.patch.dict(os.environ, {}, clear=True):
            with mock.patch('urllib.request.getproxies', return_value={'http': '127.0.0.1:7897'}):
                server._sync_system_proxy_env()
                self.assertEqual(os.environ.get('HTTPS_PROXY'), 'http://127.0.0.1:7897')
                self.assertEqual(os.environ.get('HTTP_PROXY'), 'http://127.0.0.1:7897')

        with mock.patch.dict(os.environ, {'HTTPS_PROXY': 'http://custom:8888', 'http_proxy': 'http://lower:9999'}, clear=True):
            with mock.patch('urllib.request.getproxies', return_value={'https': '127.0.0.1:7897', 'http': '127.0.0.1:7897'}):
                server._sync_system_proxy_env()
                self.assertEqual(os.environ.get('HTTPS_PROXY'), 'http://custom:8888')
                self.assertEqual(os.environ.get('http_proxy'), 'http://lower:9999')
                self.assertNotIn('127.0.0.1:7897', os.environ.values())

    def test_velopack_check_prefers_http_source_and_falls_back_to_github_source(self):
        import types
        import server

        calls = []

        class FakeHttpSource:
            def __init__(self, url):
                self.url = url
                calls.append(('HttpSource', url))

        class FakeGithubSource:
            def __init__(self, url):
                self.url = url
                calls.append(('GithubSource', url))

        class FakeManagerOk:
            def __init__(self, source):
                self.source = source
                calls.append(('UpdateManager', type(source).__name__))

            def check_for_updates(self):
                return {'source': type(self.source).__name__}

        fake_vp_ok = types.SimpleNamespace(
            HttpSource=FakeHttpSource,
            GithubSource=FakeGithubSource,
            UpdateManager=FakeManagerOk,
        )
        with mock.patch.object(server, '_sync_system_proxy_env') as sync_mock:
            mgr, info = server._velopack_check_for_updates(fake_vp_ok)
            sync_mock.assert_called_once()
        self.assertIsInstance(mgr.source, FakeHttpSource)
        self.assertEqual(info, {'source': 'FakeHttpSource'})
        self.assertEqual(calls[0], ('HttpSource', server.VELOPACK_FEED_URL))

        calls.clear()

        class FakeManagerFallback:
            def __init__(self, source):
                self.source = source
                calls.append(('UpdateManager', type(source).__name__))

            def check_for_updates(self):
                if isinstance(self.source, FakeHttpSource):
                    raise RuntimeError('http 404')
                return {'source': 'github-fallback'}

        fake_vp_fb = types.SimpleNamespace(
            HttpSource=FakeHttpSource,
            GithubSource=FakeGithubSource,
            UpdateManager=FakeManagerFallback,
        )
        with mock.patch.object(server, '_sync_system_proxy_env'):
            mgr, info = server._velopack_check_for_updates(fake_vp_fb)
        self.assertIsInstance(mgr.source, FakeGithubSource)
        self.assertEqual(info, {'source': 'github-fallback'})
        self.assertEqual(calls, [
            ('HttpSource', server.VELOPACK_FEED_URL),
            ('UpdateManager', 'FakeHttpSource'),
            ('GithubSource', f'https://github.com/{server.UPDATE_REPO}'),
            ('UpdateManager', 'FakeGithubSource'),
        ])


class ModelMirrorTests(unittest.TestCase):
    def test_build_download_candidates_github_and_hf(self):
        from model_manager import DOWNLOAD_MIRRORS, build_download_candidates

        gh_url = 'https://github.com/wolfgitpr/HubertFA/releases/download/v0.0.7/1218_hfa_model_new_dict.zip'
        auto_gh = build_download_candidates(gh_url, 'auto')
        expected_mirrors = [m for m in DOWNLOAD_MIRRORS if m['prefix']]
        self.assertEqual(len(auto_gh), len(expected_mirrors) + 1)
        self.assertEqual(auto_gh[0], ('gh-proxy.org', 'https://gh-proxy.org/' + gh_url))
        self.assertEqual(auto_gh[-1], ('官方直连', gh_url))

        one_gh = build_download_candidates(gh_url, 'gh-proxy.org')
        self.assertEqual(one_gh, [('gh-proxy.org', 'https://gh-proxy.org/' + gh_url)])

        direct_gh = build_download_candidates(gh_url, 'direct')
        self.assertEqual(direct_gh, [('官方直连', gh_url)])

        with self.assertRaises(ValueError):
            build_download_candidates(gh_url, 'unknown-mirror')

        hf_url = 'https://huggingface.co/org/repo/resolve/main/model.onnx'
        auto_hf = build_download_candidates(hf_url, 'auto')
        self.assertEqual(auto_hf, [
            ('hf-mirror.com', 'https://hf-mirror.com/org/repo/resolve/main/model.onnx'),
            ('官方直连', hf_url),
        ])
        self.assertEqual(build_download_candidates(hf_url, 'direct'), [('官方直连', hf_url)])

    def test_download_worker_falls_back_to_next_candidate(self):
        import io
        from model_manager import ModelManager

        attempted = []

        class _FakeResp(io.BytesIO):
            def __init__(self, data):
                super().__init__(data)
                self.headers = {'Content-Length': str(len(data))}

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def fake_urlopen(req, timeout=20):
            attempted.append(req.full_url)
            if len(attempted) == 1:
                raise OSError('mirror timeout')
            return _FakeResp(b'onnx-bytes')

        with tempfile.TemporaryDirectory() as tmp:
            mgr = ModelManager(Path(tmp))
            dest = mgr.target_dirs['vocal']
            cands = [
                ('gh-proxy.org', 'https://gh-proxy.org/https://github.com/a/b/c.onnx'),
                ('官方直连', 'https://github.com/a/b/c.onnx'),
            ]
            with mock.patch('model_manager.urllib.request.urlopen', side_effect=fake_urlopen):
                mgr._download_worker(dest, cands, 'c.onnx')

            self.assertEqual(len(attempted), 2)
            state = mgr.download_state()
            self.assertEqual(state['status'], 'done')
            self.assertEqual(state['mirror'], '官方直连')
            self.assertEqual((dest / 'c.onnx').read_bytes(), b'onnx-bytes')


if __name__ == '__main__':
    unittest.main()
