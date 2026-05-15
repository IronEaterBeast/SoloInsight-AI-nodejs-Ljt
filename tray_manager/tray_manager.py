"""
SoloInsight AI - Windows 系统托盘管理程序
功能：
  - 启动 Chrome 浏览器（执行 start_chrome.bat）
  - 启动/关闭 npm start 服务
  - 打开管理页面 http://localhost:4000
"""

import os
import sys
import subprocess
import threading
import time
import signal
from pathlib import Path

import pystray
from PIL import Image, ImageDraw, ImageFont

# ── 路径配置 ──────────────────────────────────────────────
PROJECT_DIR = Path(__file__).resolve().parent.parent  # 项目根目录
START_CHROME_BAT = PROJECT_DIR / "start_chrome.bat"
NPM_START_CMD = ["npm", "start"]
MANAGE_URL = "http://localhost:4000"

# ── 全局状态 ──────────────────────────────────────────────
npm_process: subprocess.Popen | None = None
npm_process_lock = threading.Lock()
icon_instance: pystray.Icon | None = None


# ── 图标生成 ──────────────────────────────────────────────
def create_icon_image() -> Image.Image:
    """生成一个 64x64 的托盘图标（蓝色雷达/信号图标）"""
    size = 64
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    # 绘制圆形背景
    cx, cy, r = size // 2, size // 2, 26
    draw.ellipse(
        [cx - r, cy - r, cx + r, cy + r],
        fill=(30, 120, 220, 220),
        outline=(60, 160, 255, 255),
        width=2,
    )

    # 绘制中心圆点
    dot_r = 5
    draw.ellipse(
        [cx - dot_r, cy - dot_r, cx + dot_r, cy + dot_r],
        fill=(255, 255, 255, 230),
    )

    # 绘制雷达弧线（3 条同心弧）
    for i, radius in enumerate([14, 20, 26]):
        arc_r = radius
        draw.arc(
            [cx - arc_r, cy - arc_r, cx + arc_r, cy + arc_r],
            start=-60 + i * 20,
            end=60 + i * 20,
            fill=(200, 230, 255, 180 - i * 40),
            width=2,
        )

    return img


# ── 工具函数 ──────────────────────────────────────────────
def show_notification(title: str, message: str):
    """显示 Windows 系统通知"""
    try:
        if icon_instance:
            icon_instance.notify(message, title)
    except Exception:
        pass  # 通知失败不影响主功能


def run_bat_in_thread(bat_path: Path):
    """在新线程中执行 bat 文件（不阻塞托盘）"""

    def _run():
        try:
            subprocess.Popen(
                [str(bat_path)],
                cwd=str(PROJECT_DIR),
                shell=True,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
        except Exception as e:
            show_notification("启动 Chrome 失败", str(e))

    threading.Thread(target=_run, daemon=True).start()


# ── npm 服务管理 ──────────────────────────────────────────
def start_npm_service():
    """启动 npm start 服务"""
    global npm_process
    with npm_process_lock:
        if npm_process and npm_process.poll() is None:
            show_notification("提示", "服务已在运行中")
            return

        try:
            npm_process = subprocess.Popen(
                NPM_START_CMD,
                cwd=str(PROJECT_DIR),
                shell=True,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
            show_notification("服务启动", "npm start 已启动")
        except Exception as e:
            show_notification("启动服务失败", str(e))
            npm_process = None


def stop_npm_service():
    """关闭 npm start 服务"""
    global npm_process
    with npm_process_lock:
        if npm_process is None or npm_process.poll() is not None:
            show_notification("提示", "服务未在运行")
            npm_process = None
            return

        try:
            # Windows 下使用 taskkill 终止进程树
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(npm_process.pid)],
                capture_output=True,
                timeout=5,
            )
            npm_process = None
            show_notification("服务已关闭", "npm start 已停止")
        except subprocess.TimeoutExpired:
            show_notification("关闭服务失败", "超时，请手动关闭控制台窗口")
        except Exception as e:
            show_notification("关闭服务失败", str(e))


def open_manage_page():
    """在默认浏览器中打开管理页面"""
    try:
        os.startfile(MANAGE_URL)
    except Exception as e:
        show_notification("打开页面失败", str(e))


# ── 退出程序 ──────────────────────────────────────────────
def quit_app(icon: pystray.Icon):
    """退出托盘程序"""
    # 先尝试关闭 npm 服务
    stop_npm_service()
    icon.stop()


# ── 菜单构建 ──────────────────────────────────────────────
def build_menu():
    return pystray.Menu(
        pystray.MenuItem("🚀 启动 Chrome", lambda: run_bat_in_thread(START_CHROME_BAT)),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("▶️ 启动服务", start_npm_service),
        pystray.MenuItem("⏹️ 关闭服务", stop_npm_service),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("🌐 打开管理页面", open_manage_page),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("❌ 退出", quit_app),
    )


# ── 主入口 ──────────────────────────────────────────────
def main():
    global icon_instance

    icon_image = create_icon_image()
    menu = build_menu()

    icon_instance = pystray.Icon(
        "SoloInsightAI",
        icon_image,
        "SoloInsight AI 管理器",
        menu,
    )

    icon_instance.run()


if __name__ == "__main__":
    main()
