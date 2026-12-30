# -*- mode: python ; coding: utf-8 -*-
import importlib.util
from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, collect_submodules

datas = [
    ('ui.html', '.'),
    ('tray.ico', '.'),
    ('../version.json', '.'),
    ('../THIRD_PARTY_NOTICES.txt', '.'),
]
hiddenimports = [
    'hfa_tools',
    'hfa_tools.decoder',
    'hfa_tools.g2p',
    'hfa_tools.align_word',
    'align_runtime',
    'engines',
    'separator',
    'model_manager',
    'tray',
    'scipy.signal',
    'pypinyin',
]

binaries = []
if importlib.util.find_spec('sudachipy') is not None:
    hiddenimports += collect_submodules('sudachipy')
    datas += collect_data_files('sudachipy')
if importlib.util.find_spec('sudachidict_core') is not None:
    datas += collect_data_files('sudachidict_core')
if importlib.util.find_spec('velopack') is not None:
    hiddenimports += collect_submodules('velopack')
    datas += collect_data_files('velopack')
    binaries += collect_dynamic_libs('velopack')

excludes = [
    'matplotlib',
    'tkinter',
    'torch',
    'IPython',
    'pytest',
]

a = Analysis(
    ['server.py'],
    pathex=['.'],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='LyricAlignerServer',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    icon='tray.ico',
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name='LyricAlignerServer',
)
