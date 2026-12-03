"""
SoloInsight AI tray manager for Windows.

Features:
- Launch Chrome via start_chrome.bat
- Start and stop the local npm service
- Open the management page at http://localhost:4000
"""

from __future__ import annotations

import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pystray
from PIL import Image, ImageDraw


PROJECT_DIR = Path(__file__).resolve().parent.parent
START_CHROME_BAT = PROJECT_DIR / "start_chrome.bat"
NPM_START_CMD = "npm start"
MANAGE_URL = "http://localhost:4000"
TRENDS_TAB_URL = f"{MANAGE_URL}/#trends"
TRENDS_CALLBACK_PORT = 4010
TRENDS_STATUS_TITLE = "Trends 回调状态"

# Use Node's own .env parser, but return only status flags to the tray.
TRENDS_STATUS_SCRIPT = """
const { readFileSync } = require('node:fs');
const { parseEnv } = require('node:util');

(async () => {
    let env = {};
    try {
        env = parseEnv(readFileSync('.env', 'utf8'));
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    const keys = ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD',
        'TRENDS_CALLBACK_SECRET', 'TRENDS_CALLBACK_BASE_URL'];
    const configured = Object.fromEntries(keys.map(key => [key, !!env[key]?.trim()]));
    let httpStatus = null;
    let timedOut = false;
    if (configured.TRENDS_CALLBACK_BASE_URL) {
        try {
            const base = new URL(env.TRENDS_CALLBACK_BASE_URL.trim());
            if (base.protocol === 'https:' || base.protocol === 'http:') {
                const response = await fetch(new URL('/', base.origin), {
                    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3000),
                });
                httpStatus = response.status;
                if (response.body) void response.body.cancel().catch(() => {});
            }
        } catch (err) {
            // Never report errors that may include configuration values.
            timedOut = err.name === 'TimeoutError';
        }
    }
    console.log(JSON.stringify({ configured, httpStatus, timedOut }));
})().catch(() => { process.exitCode = 1; });
"""

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001

npm_process: subprocess.Popen | None = None
npm_process_lock = threading.Lock()
icon_instance: pystray.Icon | None = None
sleep_stop = threading.Event()
sleep_worker: threading.Thread | None = None


def is_npm_service_running() -> bool:
    with npm_process_lock:
        return npm_process is not None and npm_process.poll() is None


def refresh_menu() -> None:
    try:
        if icon_instance is not None:
            icon_instance.update_menu()
    except Exception:
        pass


def create_icon_image() -> Image.Image:
    """Create a simple radar-like tray icon."""
    size = 64
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    cx, cy, radius = size // 2, size // 2, 26
    draw.ellipse(
        [cx - radius, cy - radius, cx + radius, cy + radius],
        fill=(30, 120, 220, 220),
        outline=(60, 160, 255, 255),
        width=2,
    )

    dot_radius = 5
    draw.ellipse(
        [cx - dot_radius, cy - dot_radius, cx + dot_radius, cy + dot_radius],
        fill=(255, 255, 255, 230),
    )

    for index, arc_radius in enumerate((14, 20, 26)):
        draw.arc(
            [cx - arc_radius, cy - arc_radius, cx + arc_radius, cy + arc_radius],
            start=-60 + index * 20,
            end=60 + index * 20,
            fill=(200, 230, 255, 180 - index * 40),
            width=2,
        )

    return image


def show_notification(title: str, message: str) -> None:
    try:
        if icon_instance is not None:
            icon_instance.notify(message, title)
    except Exception:
        pass


def kill_old_server_on_port_4000() -> int:
    """Kill existing LISTEN process(es) on port 4000 to avoid stale server conflicts."""
    killed = 0
    try:
        output = subprocess.check_output(["netstat", "-ano", "-p", "TCP"], text=True, encoding="utf-8", errors="ignore")
    except Exception:
        return killed

    pids: set[int] = set()
    for line in output.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        local_address = parts[1]
        state = parts[3]
        pid_text = parts[4]
        if not local_address.endswith(":4000"):
            continue
        if state.upper() != "LISTENING":
            continue
        try:
            pid = int(pid_text)
        except ValueError:
            continue
        if pid > 0:
            pids.add(pid)

    for pid in pids:
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                capture_output=True,
                timeout=5,
                check=False,
            )
            killed += 1
        except Exception:
            continue
    return killed


def run_bat_in_thread(bat_path: Path) -> None:
    def _run() -> None:
        try:
            subprocess.Popen(
                f'"{bat_path}"',
                cwd=str(PROJECT_DIR),
                shell=True,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
        except Exception as exc:
            show_notification("Launch failed", str(exc))

    threading.Thread(target=_run, daemon=True).start()


def start_npm_service(icon=None, item=None) -> None:
    del icon, item

    global npm_process
    with npm_process_lock:
        if npm_process is not None and npm_process.poll() is None:
            show_notification("Service status", "npm service is already running.")
            return
        killed = kill_old_server_on_port_4000()
        if killed > 0:
            # Give Windows a moment to release the port before starting a fresh service.
            time.sleep(0.4)

        try:
            npm_process = subprocess.Popen(
                NPM_START_CMD,
                cwd=str(PROJECT_DIR),
                shell=True,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
            show_notification("Service started", "npm start has been launched.")
        except Exception as exc:
            npm_process = None
            show_notification("Start failed", str(exc))
    refresh_menu()


def stop_npm_service(icon=None, item=None) -> None:
    del icon, item

    global npm_process
    with npm_process_lock:
        if npm_process is None or npm_process.poll() is not None:
            npm_process = None
            show_notification("Service status", "npm service is not running.")
            return

        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(npm_process.pid)],
                capture_output=True,
                timeout=5,
                check=False,
            )
            npm_process = None
            show_notification("Service stopped", "npm service has been stopped.")
        except subprocess.TimeoutExpired:
            show_notification("Stop failed", "Stopping npm timed out. Please close it manually.")
        except Exception as exc:
            show_notification("Stop failed", str(exc))
    refresh_menu()


def restart_npm_service(icon=None, item=None) -> None:
    del icon, item

    was_running = is_npm_service_running()
    if was_running:
        show_notification("Service restart", "Restarting npm service...")
        stop_npm_service()
        # Give Windows a brief moment to release the process tree and port.
        time.sleep(0.6)
    else:
        show_notification("Service restart", "npm service is not running. Starting it now...")
    start_npm_service()


def open_manage_page(icon=None, item=None) -> None:
    del icon, item

    try:
        os.startfile(MANAGE_URL)
    except Exception as exc:
        show_notification("Open page failed", str(exc))


def open_trends_page(icon=None, item=None) -> None:
    try:
        os.startfile(TRENDS_TAB_URL)
    except OSError:
        open_manage_page(icon, item)


def show_trends_status(icon, item) -> None:
    python = Path(sys.executable)
    if python.name.lower() == "pythonw.exe":
        python = python.with_name("python.exe")
    try:
        subprocess.Popen(
            [str(python), str(Path(__file__).resolve()), "--trends-status"],
            cwd=PROJECT_DIR,
            creationflags=subprocess.CREATE_NEW_CONSOLE,
        )
    except OSError:
        ctypes.windll.user32.MessageBoxW(None, "无法打开状态窗口。", TRENDS_STATUS_TITLE, 0x10)


def run_trends_status_console() -> None:
    ctypes.windll.kernel32.SetConsoleTitleW(TRENDS_STATUS_TITLE)
    print(f"{TRENDS_STATUS_TITLE}\n正在检查……\n", flush=True)

    try:
        with socket.create_connection(("127.0.0.1", TRENDS_CALLBACK_PORT), timeout=0.5):
            listening = True
    except OSError:
        listening = False
    print(f"本机 127.0.0.1:{TRENDS_CALLBACK_PORT}：{'监听中' if listening else '未监听'}", flush=True)

    try:
        result = subprocess.run(
            ["node", "-e", TRENDS_STATUS_SCRIPT],
            cwd=PROJECT_DIR,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
            timeout=5,
            check=True,
        )
        status = json.loads(result.stdout)
        configured = status["configured"]
        http_status = status["httpStatus"]
        if not configured["TRENDS_CALLBACK_BASE_URL"]:
            public_status = "未配置，未检查"
        elif status["timedOut"]:
            public_status = "超时（3 秒）"
        elif http_status is None:
            public_status = "未收到 HTTP 响应，请检查域名配置和隧道连接"
        elif 200 <= http_status < 300 or http_status == 404:
            public_status = f"可达（HTTP {http_status}）"
        else:
            public_status = f"收到异常响应（HTTP {http_status}）"
        print(f"公网域名根路径：{public_status}\n\n.env 配置：")
        for key, present in configured.items():
            print(f"  {key}：{'有' if present else '无'}")
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        print("无法读取 .env 配置或完成公网检查。请确认 Node.js 可运行且 .env 可读取。")

    try:
        input("\n按回车关闭窗口……")
    except EOFError:
        pass


def stop_sleep_prevention() -> None:
    global sleep_worker
    if sleep_worker is not None:
        sleep_stop.set()
        sleep_worker.join()
        sleep_worker = None


def toggle_sleep_prevention(icon, item) -> None:
    global sleep_worker
    if sleep_worker is not None:
        stop_sleep_prevention()
        return

    sleep_stop.clear()
    ready = threading.Event()
    enabled = False

    def _hold_request() -> None:
        nonlocal enabled
        try:
            set_state = ctypes.windll.kernel32.SetThreadExecutionState
            set_state.argtypes = [ctypes.c_ulong]
            set_state.restype = ctypes.c_ulong
            enabled = bool(set_state(ES_CONTINUOUS | ES_SYSTEM_REQUIRED))
        finally:
            ready.set()
        if enabled:
            # Windows applies the request to this thread until it clears it or exits.
            try:
                sleep_stop.wait()
            finally:
                set_state(ES_CONTINUOUS)

    sleep_worker = threading.Thread(target=_hold_request, daemon=True)
    sleep_worker.start()
    ready.wait()
    if not enabled:
        stop_sleep_prevention()
        show_notification("无法阻止睡眠", "Windows 未能应用防睡眠请求。")


def quit_app(icon: pystray.Icon, item=None) -> None:
    del item
    icon.stop()


def build_menu() -> pystray.Menu:
    return pystray.Menu(
        pystray.MenuItem("启动 Chrome", lambda icon, item: run_bat_in_thread(START_CHROME_BAT)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("启动服务", start_npm_service, enabled=lambda item: not is_npm_service_running()),
        pystray.MenuItem("重启服务", restart_npm_service),
        pystray.MenuItem("停止服务", stop_npm_service, enabled=lambda item: is_npm_service_running()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("打开管理页面", open_manage_page),
        pystray.MenuItem("打开 Trends 页面", open_trends_page),
        pystray.MenuItem(TRENDS_STATUS_TITLE, show_trends_status),
        pystray.MenuItem("采集等待期间阻止睡眠", toggle_sleep_prevention, checked=lambda item: sleep_worker is not None),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("退出", quit_app),
    )


def main() -> None:
    global icon_instance

    icon_instance = pystray.Icon(
        "SoloInsightAI",
        create_icon_image(),
        "SoloInsight AI 托盘管理器",
        build_menu(),
    )
    start_npm_service()
    try:
        icon_instance.run()
    finally:
        # Stop the owned service after the tray message loop has exited.
        stop_sleep_prevention()
        icon_instance = None
        stop_npm_service()


if __name__ == "__main__":
    if sys.argv[1:] == ["--trends-status"]:
        run_trends_status_console()
    else:
        main()
