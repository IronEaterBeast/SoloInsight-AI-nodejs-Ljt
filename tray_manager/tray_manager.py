"""
SoloInsight AI tray manager for Windows.

Features:
- Launch Chrome via start_chrome.bat
- Start and stop the local npm service
- Open the management page at http://localhost:4000
"""

from __future__ import annotations

import os
import subprocess
import threading
import time
from pathlib import Path

import pystray
from PIL import Image, ImageDraw


PROJECT_DIR = Path(__file__).resolve().parent.parent
START_CHROME_BAT = PROJECT_DIR / "start_chrome.bat"
NPM_START_CMD = "npm start"
MANAGE_URL = "http://localhost:4000"

npm_process: subprocess.Popen | None = None
npm_process_lock = threading.Lock()
icon_instance: pystray.Icon | None = None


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


def quit_app(icon: pystray.Icon, item=None) -> None:
    del item
    icon.stop()


def build_menu() -> pystray.Menu:
    return pystray.Menu(
        pystray.MenuItem("Start Chrome", lambda icon, item: run_bat_in_thread(START_CHROME_BAT)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Start Service", start_npm_service, enabled=lambda item: not is_npm_service_running()),
        pystray.MenuItem("Restart Service", restart_npm_service),
        pystray.MenuItem("Stop Service", stop_npm_service, enabled=lambda item: is_npm_service_running()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Open Manage Page", open_manage_page),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Exit", quit_app),
    )


def main() -> None:
    global icon_instance

    icon_instance = pystray.Icon(
        "SoloInsightAI",
        create_icon_image(),
        "SoloInsight AI Tray Manager",
        build_menu(),
    )
    start_npm_service()
    try:
        icon_instance.run()
    finally:
        # Stop the owned service after the tray message loop has exited.
        icon_instance = None
        stop_npm_service()


if __name__ == "__main__":
    main()
