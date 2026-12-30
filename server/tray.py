"""Native Windows system tray icon for LyricAligner Server (pure ctypes, 64-bit safe)."""
import ctypes
import os
import sys
import time
import webbrowser
from ctypes import wintypes
from pathlib import Path

if sys.platform == 'win32':
    import winreg

RUN_REG_PATH = r'Software\Microsoft\Windows\CurrentVersion\Run'
RUN_REG_NAME = 'LyricAlignerServer'
LEGACY_RUN_REG_NAME = 'HubertFALyricsServer'

# Win32 constants
WM_NULL = 0x0000
WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_DPICHANGED = 0x02E0
WM_APP = 0x8000
WM_TRAYICON = WM_APP + 20
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002

NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004

MF_STRING = 0x00000000
MF_UNCHECKED = 0x00000000
MF_CHECKED = 0x00000008
MF_DISABLED = 0x00000002
MF_GRAYED = 0x00000001
MF_SEPARATOR = 0x00000800

TPM_LEFTALIGN = 0x0000
TPM_RIGHTBUTTON = 0x0002
TPM_BOTTOMALIGN = 0x0020
TPM_RETURNCMD = 0x0100
TPM_NONOTIFY = 0x0080

IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
LR_DEFAULTSIZE = 0x00000040
SM_CXSMICON = 49
SM_CYSMICON = 50


def _enable_dpi_awareness():
    """Enable Per-Monitor DPI Awareness V2 so tray icon & menu stay crisp at any Windows scale."""
    if sys.platform != 'win32':
        return
    try:
        user32 = ctypes.windll.user32
        user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):  # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
            return
    except Exception:
        pass
    try:
        shcore = ctypes.windll.shcore
        if shcore.SetProcessDpiAwareness(2) == 0:  # PROCESS_PER_MONITOR_DPI_AWARE
            return
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def _enable_system_menu_theme():
    """Allow native Win32 context menu to follow Windows 10/11 dark/light theme."""
    if sys.platform != 'win32':
        return
    try:
        uxtheme = ctypes.WinDLL('uxtheme')
        set_mode = uxtheme[135]  # SetPreferredAppMode
        set_mode.argtypes = [ctypes.c_int]
        set_mode.restype = ctypes.c_int
        set_mode(1)  # AllowDark
        flush_themes = uxtheme[136]  # FlushMenuThemes
        flush_themes.restype = None
        flush_themes()
    except Exception:
        pass


def _get_tray_icon_size():
    """Return DPI-aware small icon dimensions (cx, cy) for the system tray."""
    if sys.platform != 'win32':
        return (16, 16)
    user32 = ctypes.windll.user32
    dpi = 96
    try:
        user32.GetDpiForSystem.restype = wintypes.UINT
        dpi = int(user32.GetDpiForSystem() or 96)
    except Exception:
        pass
    try:
        user32.GetSystemMetricsForDpi.argtypes = [ctypes.c_int, wintypes.UINT]
        user32.GetSystemMetricsForDpi.restype = ctypes.c_int
        cx = int(user32.GetSystemMetricsForDpi(SM_CXSMICON, dpi) or 0)
        cy = int(user32.GetSystemMetricsForDpi(SM_CYSMICON, dpi) or 0)
        if cx >= 16 and cy >= 16:
            return (cx, cy)
    except Exception:
        pass
    try:
        cx = int(user32.GetSystemMetrics(SM_CXSMICON) or 16)
        cy = int(user32.GetSystemMetrics(SM_CYSMICON) or 16)
        return (max(16, cx), max(16, cy))
    except Exception:
        return (16, 16)

# Menu command IDs
ID_OPEN = 1001
ID_STATUS = 1002
ID_AUTOSTART = 1003
ID_LOG = 1004
ID_EXIT = 1005


def ensure_icon(ico_path: Path) -> Path:
    """Generate a crisp multi-size red rounded-square 'L' icon if missing."""
    ico_path = Path(ico_path)
    if ico_path.is_file() and ico_path.stat().st_size > 0:
        return ico_path
    from PIL import Image, ImageDraw, ImageFont

    size = 256
    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # Rounded NCM-red badge
    draw.rounded_rectangle((12, 12, size - 12, size - 12), radius=56, fill=(230, 0, 38, 255))
    # Subtle inner border highlight
    draw.rounded_rectangle((18, 18, size - 18, size - 18), radius=50, outline=(255, 255, 255, 42), width=4)

    font = None
    for candidate in (
        r'C:\Windows\Fonts\segoeuib.ttf',
        r'C:\Windows\Fonts\arialbd.ttf',
        r'C:\Windows\Fonts\calibrib.ttf',
    ):
        if os.path.isfile(candidate):
            try:
                font = ImageFont.truetype(candidate, 152)
                break
            except Exception:
                pass

    if font is not None:
        bbox = draw.textbbox((0, 0), 'L', font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        tx = (size - tw) / 2 - bbox[0]
        ty = (size - th) / 2 - bbox[1]
        draw.text((tx, ty), 'L', font=font, fill=(255, 255, 255, 255))
    else:
        # Geometric fallback if no system font is available
        draw.rectangle((78, 56, 114, 200), fill=(255, 255, 255, 255))
        draw.rectangle((78, 168, 184, 200), fill=(255, 255, 255, 255))

    ico_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(str(ico_path), format='ICO', sizes=[(16, 16), (32, 32), (48, 48)])
    return ico_path


def _autostart_command(start_script: Path) -> str:
    if getattr(sys, 'frozen', False):
        return f'"{Path(sys.executable).resolve()}"'
    return (
        'powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass '
        f'-File "{Path(start_script).resolve()}"'
    )


def is_autostart_enabled(start_script: Path) -> bool:
    if sys.platform != 'win32':
        return False
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_READ) as key:
            value, _ = winreg.QueryValueEx(key, RUN_REG_NAME)
            target = (
                Path(sys.executable).resolve()
                if getattr(sys, 'frozen', False)
                else Path(start_script).resolve()
            )
            return str(target).lower() in str(value).lower()
    except OSError:
        return False


def set_autostart(start_script: Path, enabled: bool) -> bool:
    if sys.platform != 'win32':
        return False
    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, RUN_REG_PATH, 0, winreg.KEY_SET_VALUE
        ) as key:
            try:
                winreg.DeleteValue(key, LEGACY_RUN_REG_NAME)
            except FileNotFoundError:
                pass
            if enabled:
                winreg.SetValueEx(
                    key, RUN_REG_NAME, 0, winreg.REG_SZ, _autostart_command(start_script)
                )
            else:
                try:
                    winreg.DeleteValue(key, RUN_REG_NAME)
                except FileNotFoundError:
                    pass
        return True
    except OSError:
        return False


def _open_log(log_path: Path):
    log_path = Path(log_path)
    try:
        if not log_path.exists():
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_path.touch()
        os.startfile(str(log_path))
    except OSError:
        try:
            os.startfile(str(log_path.parent))
        except OSError:
            pass


def run_tray(
    port: int,
    icon_path: Path,
    log_path: Path,
    start_script: Path,
    get_status_text,
    on_quit=None,
    on_hwnd_ready=None,
):
    """Run the Win32 message loop for the system tray icon on the calling thread."""
    if sys.platform != 'win32':
        return

    _enable_dpi_awareness()
    _enable_system_menu_theme()

    ensure_icon(icon_path)

    LRESULT = ctypes.c_ssize_t
    WPARAM = ctypes.c_size_t
    LPARAM = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)

    class WNDCLASSW(ctypes.Structure):
        _fields_ = [
            ('style', wintypes.UINT),
            ('lpfnWndProc', WNDPROC),
            ('cbClsExtra', ctypes.c_int),
            ('cbWndExtra', ctypes.c_int),
            ('hInstance', wintypes.HINSTANCE),
            ('hIcon', wintypes.HICON),
            ('hCursor', wintypes.HANDLE),
            ('hbrBackground', wintypes.HBRUSH),
            ('lpszMenuName', wintypes.LPCWSTR),
            ('lpszClassName', wintypes.LPCWSTR),
        ]

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ('cbSize', wintypes.DWORD),
            ('hWnd', wintypes.HWND),
            ('uID', wintypes.UINT),
            ('uFlags', wintypes.UINT),
            ('uCallbackMessage', wintypes.UINT),
            ('hIcon', wintypes.HICON),
            ('szTip', wintypes.WCHAR * 128),
            ('dwState', wintypes.DWORD),
            ('dwStateMask', wintypes.DWORD),
            ('szInfo', wintypes.WCHAR * 256),
            ('uVersion', wintypes.UINT),
            ('szInfoTitle', wintypes.WCHAR * 64),
            ('dwInfoFlags', wintypes.DWORD),
        ]

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    shell32 = ctypes.windll.shell32

    # Explicit 64-bit-safe argtypes / restype
    kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel32.GetModuleHandleW.restype = wintypes.HMODULE

    user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
    user32.DefWindowProcW.restype = LRESULT

    user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
    user32.RegisterWindowMessageW.restype = wintypes.UINT

    user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
    user32.RegisterClassW.restype = wintypes.ATOM

    user32.CreateWindowExW.argtypes = [
        wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
    ]
    user32.CreateWindowExW.restype = wintypes.HWND

    user32.DestroyWindow.argtypes = [wintypes.HWND]
    user32.DestroyWindow.restype = wintypes.BOOL

    user32.PostQuitMessage.argtypes = [ctypes.c_int]
    user32.PostQuitMessage.restype = None

    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL

    user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = wintypes.BOOL

    user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.TranslateMessage.restype = wintypes.BOOL

    user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.DispatchMessageW.restype = LRESULT

    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int

    user32.LoadImageW.argtypes = [
        wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT,
        ctypes.c_int, ctypes.c_int, wintypes.UINT,
    ]
    user32.LoadImageW.restype = wintypes.HANDLE

    user32.DestroyIcon.argtypes = [wintypes.HICON]
    user32.DestroyIcon.restype = wintypes.BOOL

    user32.CreatePopupMenu.argtypes = []
    user32.CreatePopupMenu.restype = wintypes.HMENU

    user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, ctypes.c_size_t, wintypes.LPCWSTR]
    user32.AppendMenuW.restype = wintypes.BOOL

    user32.SetMenuDefaultItem.argtypes = [wintypes.HMENU, wintypes.UINT, wintypes.UINT]
    user32.SetMenuDefaultItem.restype = wintypes.BOOL

    user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user32.GetCursorPos.restype = wintypes.BOOL

    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.SetForegroundWindow.restype = wintypes.BOOL

    user32.TrackPopupMenu.argtypes = [
        wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
        ctypes.c_int, wintypes.HWND, ctypes.c_void_p,
    ]
    user32.TrackPopupMenu.restype = wintypes.BOOL

    user32.DestroyMenu.argtypes = [wintypes.HMENU]
    user32.DestroyMenu.restype = wintypes.BOOL

    shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
    shell32.Shell_NotifyIconW.restype = wintypes.BOOL

    url = f'http://127.0.0.1:{port}/'
    tooltip = f'LyricAligner Server (127.0.0.1:{port})'
    wm_taskbar_created = user32.RegisterWindowMessageW('TaskbarCreated')
    hinstance = kernel32.GetModuleHandleW(None)
    cx, cy = _get_tray_icon_size()

    def load_tray_hicon(target_cx, target_cy):
        icon = user32.LoadImageW(None, str(icon_path), IMAGE_ICON, target_cx, target_cy, LR_LOADFROMFILE | LR_DEFAULTSIZE)
        if not icon:
            icon = user32.LoadImageW(None, str(icon_path), IMAGE_ICON, target_cx, target_cy, LR_LOADFROMFILE)
        return icon

    hicon = load_tray_hicon(cx, cy)
    icon_holder = [hicon]

    nid = NOTIFYICONDATAW()
    nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
    nid.uID = 1
    nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
    nid.uCallbackMessage = WM_TRAYICON
    nid.hIcon = hicon
    nid.szTip = tooltip[:127]

    last_open = [0.0]
    removed = [False]
    quitting = [False]

    def open_console():
        now = time.monotonic()
        if now - last_open[0] < 0.8:
            return
        last_open[0] = now
        try:
            webbrowser.open(url)
        except Exception:
            pass

    def add_icon():
        if nid.hWnd:
            shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
            removed[0] = False

    def remove_icon():
        if nid.hWnd and not removed[0]:
            removed[0] = True
            shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))

    def request_quit():
        if quitting[0]:
            return
        quitting[0] = True
        remove_icon()
        if on_quit:
            try:
                on_quit()
            except Exception:
                pass
        if nid.hWnd:
            user32.DestroyWindow(nid.hWnd)
        else:
            user32.PostQuitMessage(0)

    def show_menu(hwnd):
        menu = user32.CreatePopupMenu()
        if not menu:
            return
        try:
            try:
                status_text = str(get_status_text() or '运行中')
            except Exception:
                status_text = '运行中'
            autostart_flag = MF_CHECKED if is_autostart_enabled(start_script) else MF_UNCHECKED

            user32.AppendMenuW(menu, MF_STRING, ID_OPEN, f'打开控制台 (127.0.0.1:{port})')
            user32.SetMenuDefaultItem(menu, ID_OPEN, 0)
            user32.AppendMenuW(menu, MF_STRING | MF_GRAYED | MF_DISABLED, ID_STATUS, status_text)
            user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(menu, MF_STRING | autostart_flag, ID_AUTOSTART, '开机自启动')
            user32.AppendMenuW(menu, MF_STRING, ID_LOG, '打开日志')
            user32.AppendMenuW(menu, MF_SEPARATOR, 0, None)
            user32.AppendMenuW(menu, MF_STRING, ID_EXIT, '退出服务')

            pt = wintypes.POINT()
            user32.GetCursorPos(ctypes.byref(pt))
            user32.SetForegroundWindow(hwnd)
            cmd = user32.TrackPopupMenu(
                menu,
                TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY,
                pt.x,
                pt.y,
                0,
                hwnd,
                None,
            )
            user32.PostMessageW(hwnd, WM_NULL, 0, 0)
        finally:
            user32.DestroyMenu(menu)

        if cmd == ID_OPEN:
            open_console()
        elif cmd == ID_AUTOSTART:
            set_autostart(start_script, not is_autostart_enabled(start_script))
        elif cmd == ID_LOG:
            _open_log(log_path)
        elif cmd == ID_EXIT:
            request_quit()

    def wnd_proc(hwnd, msg, wparam, lparam):
        if msg == WM_TRAYICON:
            if lparam in (WM_LBUTTONUP, WM_LBUTTONDBLCLK):
                open_console()
            elif lparam == WM_RBUTTONUP:
                show_menu(hwnd)
            return 0
        if wm_taskbar_created and msg == wm_taskbar_created:
            add_icon()
            return 0
        if msg == WM_DPICHANGED:
            try:
                new_dpi = int(wparam & 0xFFFF)
                if new_dpi > 0:
                    user32.GetSystemMetricsForDpi.argtypes = [ctypes.c_int, wintypes.UINT]
                    user32.GetSystemMetricsForDpi.restype = ctypes.c_int
                    ncx = int(user32.GetSystemMetricsForDpi(SM_CXSMICON, new_dpi) or cx)
                    ncy = int(user32.GetSystemMetricsForDpi(SM_CYSMICON, new_dpi) or cy)
                    new_icon = load_tray_hicon(max(16, ncx), max(16, ncy))
                    if new_icon:
                        old_icon = icon_holder[0]
                        icon_holder[0] = new_icon
                        nid.hIcon = new_icon
                        if nid.hWnd and not removed[0]:
                            shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid))
                        if old_icon:
                            user32.DestroyIcon(old_icon)
            except Exception:
                pass
            return 0
        if msg == WM_CLOSE:
            request_quit()
            return 0
        if msg == WM_DESTROY:
            remove_icon()
            user32.PostQuitMessage(0)
            return 0
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    wnd_proc_cb = WNDPROC(wnd_proc)
    class_name = f'LyricAlignerTray_{os.getpid()}'
    wc = WNDCLASSW()
    wc.lpfnWndProc = wnd_proc_cb
    wc.hInstance = hinstance
    wc.lpszClassName = class_name
    user32.RegisterClassW(ctypes.byref(wc))

    hwnd = user32.CreateWindowExW(
        0, class_name, 'LyricAligner Server', 0,
        0, 0, 0, 0, None, None, hinstance, None,
    )
    if not hwnd:
        if icon_holder[0]:
            user32.DestroyIcon(icon_holder[0])
        return

    nid.hWnd = hwnd
    add_icon()
    if on_hwnd_ready:
        try:
            on_hwnd_ready(hwnd)
        except Exception:
            pass

    msg = wintypes.MSG()
    try:
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
    finally:
        remove_icon()
        if hicon:
            user32.DestroyIcon(hicon)
