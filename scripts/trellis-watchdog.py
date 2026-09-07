# TRELLIS 建模工作台(8288) 空闲管理 watchdog
# - 空闲 FREE_AFTER_MIN 分钟 -> 调 /free 卸载模型释放显存
# - 空闲 KILL_AFTER_MIN 分钟 -> 关闭 8288 进程彻底释放
# - HTTP 控制端口 CTRL_PORT: GET /status, POST /start, POST /free
# 常驻运行: python W:\scripts\trellis-watchdog.py
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

COMFY = "http://127.0.0.1:8288"
CTRL_PORT = 8299
FREE_AFTER_MIN = 2
KILL_AFTER_MIN = 60
CHECK_INTERVAL = 60
VENV_PY = r"E:\ComfyUI_TRELLIS\.venv\Scripts\python.exe"
MAIN = r"E:\ComfyUI_TRELLIS\ComfyUI\main.py"
LOG = r"E:\ComfyUI_TRELLIS\trellis-watchdog.log"
COMFY_LOG = r"E:\ComfyUI_TRELLIS\trellis-comfy.log"
# 3D 查看器静态文件服务：随 watchdog 常驻，开机自启（W: 为 4080 的共享盘）
FILE_PORT = 8790
FILE_DIR = r"W:\data"

state = {"idle_minutes": 0, "last_free": None, "last_kill": None, "started_by_watchdog": False}


def log(msg):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def comfy_alive():
    try:
        urllib.request.urlopen(f"{COMFY}/system_stats", timeout=4)
        return True
    except Exception:
        return False


def queue_empty():
    try:
        with urllib.request.urlopen(f"{COMFY}/queue", timeout=4) as r:
            q = json.loads(r.read().decode())
        return len(q.get("queue_running", [])) == 0 and len(q.get("queue_pending", [])) == 0
    except Exception:
        return False


def free_memory():
    try:
        req = urllib.request.Request(
            f"{COMFY}/free", data=b'{"unload_models":true,"free_memory":true}',
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=20) as r:
            r.read()
        state["last_free"] = time.strftime("%Y-%m-%d %H:%M:%S")
        log("已调用 /free 释放模型显存")
        return True
    except Exception as e:
        log(f"/free 失败: {e}")
        return False


def kill_comfy():
    """关闭 8288 进程(监听该端口的 python main.py 实例)。"""
    killed = []
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-NetTCPConnection -LocalPort 8288 -State Listen -ErrorAction SilentlyContinue | "
             "ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } | "
             "Select-Object -ExpandProperty Id"],
            capture_output=True, text=True, timeout=20)
        for pid in out.stdout.split():
            pid = pid.strip()
            if not pid.isdigit():
                continue
            subprocess.run(["taskkill", "/PID", pid, "/F"], capture_output=True, timeout=15)
            killed.append(pid)
    except Exception as e:
        log(f"kill 8288 失败: {e}")
    if killed:
        state["last_kill"] = time.strftime("%Y-%m-%d %H:%M:%S")
        log(f"已关闭 8288 进程: {killed}")
    return killed


def file_server_alive():
    try:
        with socket.create_connection(("127.0.0.1", FILE_PORT), timeout=2):
            return True
    except Exception:
        return False


def ensure_file_server():
    """确保 8790 静态文件服务在跑（3D 查看器依赖），不在则拉起。"""
    if file_server_alive():
        return True
    try:
        logfile = open(COMFY_LOG, "a", encoding="utf-8")
        subprocess.Popen(
            [VENV_PY, "-m", "http.server", str(FILE_PORT), "--directory", FILE_DIR],
            stdout=logfile, stderr=logfile, stdin=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS)
        log(f"已启动文件服务器 {FILE_PORT} (dir={FILE_DIR})")
        for _ in range(10):
            time.sleep(1)
            if file_server_alive():
                return True
        return False
    except Exception as e:
        log(f"启动文件服务器失败: {e}")
        return False


def start_comfy():
    """启动 8288(后台 detached)。"""
    if comfy_alive():
        return {"ok": True, "already_running": True}
    try:
        logfile = open(COMFY_LOG, "a", encoding="utf-8")
        subprocess.Popen(
            [VENV_PY, MAIN, "--listen", "0.0.0.0", "--port", "8288"],
            stdout=logfile, stderr=logfile, stdin=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS)
        state["started_by_watchdog"] = True
        log("已启动 8288，等待就绪…")
        for _ in range(60):
            time.sleep(3)
            if comfy_alive():
                log("8288 就绪")
                return {"ok": True, "started": True}
        return {"ok": False, "error": "8288 启动超时"}
    except Exception as e:
        log(f"启动 8288 失败: {e}")
        return {"ok": False, "error": str(e)}


class Handler(BaseHTTPRequestHandler):
    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/status"):
            alive = comfy_alive()
            self._send({
                "running": alive,
                "idle_minutes": state["idle_minutes"],
                "last_free": state["last_free"],
                "last_kill": state["last_kill"],
                "started_by_watchdog": state["started_by_watchdog"],
                "free_after_min": FREE_AFTER_MIN,
                "kill_after_min": KILL_AFTER_MIN,
            })
        else:
            self._send({"error": "not found"}, 404)

    def do_POST(self):
        if self.path.startswith("/start"):
            self._send(start_comfy())
        elif self.path.startswith("/free"):
            self._send({"ok": free_memory()})
        else:
            self._send({"error": "not found"}, 404)

    def log_message(self, fmt, *args):
        pass


def main():
    log(f"TRELLIS watchdog 启动 (ctrl={CTRL_PORT}, free={FREE_AFTER_MIN}min, kill={KILL_AFTER_MIN}min)")
    ensure_file_server()
    server = ThreadingHTTPServer(("0.0.0.0", CTRL_PORT), Handler)
    import threading
    threading.Thread(target=server.serve_forever, daemon=True).start()
    while True:
        time.sleep(CHECK_INTERVAL)
        try:
            if not file_server_alive():
                ensure_file_server()
            if comfy_alive():
                if queue_empty():
                    state["idle_minutes"] += 1
                    if state["idle_minutes"] == FREE_AFTER_MIN:
                        free_memory()
                    if state["idle_minutes"] >= KILL_AFTER_MIN:
                        kill_comfy()
                else:
                    state["idle_minutes"] = 0
            else:
                state["idle_minutes"] = 0
        except Exception as e:
            log(f"检查异常: {e}")


if __name__ == "__main__":
    main()
