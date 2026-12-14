import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional
from urllib.parse import urlparse

from bot_registry import ACTIVE_BOTS

API_KEY = os.getenv("CONTROL_API_KEY", "")
DYNAMIC_DIR = Path("/tmp/dynamic_bots")
DYNAMIC_DIR.mkdir(parents=True, exist_ok=True)

# { bot_id: {"process": subprocess.Popen, "source": str} }
MANAGED_BOTS: Dict[str, dict] = {}
BOT_LOCK = threading.Lock()


def is_authorized(headers) -> bool:
    if not API_KEY:
        return True
    auth = headers.get("Authorization", "")
    return auth == f"Bearer {API_KEY}"


def spawn_bot_process(
    bot_id: str,
    script_file: Optional[str] = None,
    custom_code: Optional[str] = None,
    bot_token: Optional[str] = None,
) -> dict:
    with BOT_LOCK:
        # Kalin e bot_id eka run wenawa nam eka witharak stop karanawa
        existing = MANAGED_BOTS.get(bot_id)
        if existing and existing["process"].poll() is None:
            existing["process"].terminate()
            try:
                existing["process"].wait(timeout=5)
            except subprocess.TimeoutExpired:
                existing["process"].kill()

        if custom_code:
            safe_name = "".join(c for c in bot_id if c.isalnum() or c in ("_", "-")) or "bot"
            target_path = DYNAMIC_DIR / f"{safe_name}.py"
            target_path.write_text(custom_code, encoding="utf-8")
            source_label = str(target_path)
        else:
            if not script_file or not os.path.exists(script_file):
                raise FileNotFoundError(f"Bot script not found: {script_file}")
            target_path = Path(script_file)
            source_label = script_file

        env = os.environ.copy()
        if bot_token:
            env["DISCORD_TOKEN"] = bot_token
            env["BOT_TOKEN"] = bot_token

        print(f"🚀 Launching bot '{bot_id}' from {source_label}", flush=True)
        proc = subprocess.Popen([sys.executable, "-u", str(target_path)], env=env)
        MANAGED_BOTS[bot_id] = {"process": proc, "source": source_label}
        return {"bot_id": bot_id, "pid": proc.pid, "source": source_label, "running": True}


def stop_bot_process(bot_id: str) -> bool:
    with BOT_LOCK:
        entry = MANAGED_BOTS.get(bot_id)
        if not entry:
            return False
        proc = entry["process"]
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        del MANAGED_BOTS[bot_id]
        print(f"🛑 Stopped bot '{bot_id}'", flush=True)
        return True


def get_bots_status() -> dict:
    with BOT_LOCK:
        result = {}
        for bot_id, entry in MANAGED_BOTS.items():
            proc = entry["process"]
            running = proc.poll() is None
            result[bot_id] = {
                "running": running,
                "pid": proc.pid,
                "returncode": None if running else proc.returncode,
                "source": entry["source"],
            }
        return result


class CyberpunkDashboardHandler(BaseHTTPRequestHandler):
    def _set_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")

    def _send_json(self, status_code: int, payload: dict):
        self.send_response(status_code)
        self.send_header("Content-type", "application/json; charset=utf-8")
        self._set_cors_headers()
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode("utf-8"))

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def do_OPTIONS(self):
        self.send_response(204)
        self._set_cors_headers()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path

        if path == "/health":
            return self._send_json(200, {"status": "ok"})

        if path == "/bots":
            if not is_authorized(self.headers):
                return self._send_json(401, {"error": "Unauthorized"})
            return self._send_json(200, {"bots": get_bots_status()})

        # Default: Cyberpunk HTML Dashboard
        self.send_response(200)
        self.send_header("Content-type", "text/html; charset=utf-8")
        self._set_cors_headers()
        self.end_headers()

        bots_html = "".join(
            [f'<div class="bot-item">🟢 {bot}</div>' for bot in ACTIVE_BOTS]
        )

        html_content = f"""
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Clouskee Bot Core • Dashboard</title>
            <style>
                * {{ box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; }}
                body {{ background-color: #0b0b0c; color: #f0f0f0; display: flex; justify-content: center; align-items: center; min-height: 100vh; }}
                .container {{ background: rgba(20, 20, 25, 0.85); border: 2px solid #ffb703; border-radius: 12px; padding: 40px; width: 600px; max-width: 95%; box-shadow: 0 0 30px rgba(255, 183, 3, 0.2); text-align: center; }}
                h1 {{ color: #ffb703; font-size: 28px; margin-bottom: 10px; text-transform: uppercase; letter-spacing: 2px; }}
                .subtitle {{ color: #fb8500; font-size: 14px; margin-bottom: 30px; font-weight: 600; }}
                .status-box {{ background: #16161d; border-left: 5px solid #00ff88; padding: 15px; border-radius: 6px; text-align: left; margin-bottom: 25px; }}
                .status-row {{ display: flex; justify-content: space-between; margin: 8px 0; font-size: 15px; }}
                .status-badge {{ background: #00ff88; color: #000; padding: 2px 10px; border-radius: 12px; font-weight: bold; font-size: 12px; }}
                .bots-list {{ text-align: left; background: #16161d; padding: 15px; border-radius: 6px; border: 1px solid #333; }}
                .bot-item {{ color: #00b4d8; font-family: monospace; margin: 5px 0; font-size: 14px; }}
                .footer {{ margin-top: 30px; font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 1px; }}
            </style>
        </head>
        <body>
            <div class="container">
                <h1>⚡ Clouskee Core Hub</h1>
                <div class="subtitle">Next-Gen Bot Hosting & Security Grid</div>

                <div class="status-box">
                    <div class="status-row"><span>System Status:</span> <span class="status-badge">ONLINE</span></div>
                    <div class="status-row"><span>Health Check Port:</span> <b>8000 (Active)</b></div>
                    <div class="status-row"><span>Environment:</span> <b>Koyeb Cloud</b></div>
                </div>

                <div class="bots-list">
                    <div style="font-weight: bold; margin-bottom: 8px; color: #ffb703;">🤖 Registered Bots:</div>
                    {bots_html}
                </div>

                <div class="footer">Developed By Clouskee • Secured Gateway</div>
            </div>
        </body>
        </html>
        """
        self.wfile.write(html_content.encode("utf-8"))

    def do_POST(self):
        if not is_authorized(self.headers):
            return self._send_json(401, {"error": "Unauthorized"})

        path = urlparse(self.path).path
        try:
            data = self._read_json_body()
        except Exception as exc:
            return self._send_json(400, {"error": f"Invalid JSON: {exc}"})

        if path == "/bots/start":
            bot_id = (data.get("bot_id") or "").strip()
            script_file = data.get("script_file")
            custom_code = data.get("custom_code")
            bot_token = data.get("bot_token")

            if not bot_id:
                return self._send_json(400, {"error": "bot_id is required"})

            try:
                info = spawn_bot_process(
                    bot_id=bot_id,
                    script_file=script_file,
                    custom_code=custom_code,
                    bot_token=bot_token,
                )
                return self._send_json(200, {"status": "started", **info})
            except FileNotFoundError as exc:
                return self._send_json(404, {"error": str(exc)})
            except Exception as exc:
                return self._send_json(500, {"error": str(exc)})

        if path == "/bots/stop":
            bot_id = (data.get("bot_id") or "").strip()
            if not bot_id:
                return self._send_json(400, {"error": "bot_id is required"})
            stopped = stop_bot_process(bot_id)
            if not stopped:
                return self._send_json(404, {"error": "Bot not found or already stopped"})
            return self._send_json(200, {"status": "stopped", "bot_id": bot_id})

        return self._send_json(404, {"error": "Endpoint not found"})

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    # 1. Start all ACTIVE_BOTS as separate managed subprocesses
    for bot_file in ACTIVE_BOTS:
        if os.path.exists(bot_file):
            bot_id = Path(bot_file).stem
            spawn_bot_process(bot_id=bot_id, script_file=bot_file)
        else:
            print(f"❌ Error: Bot file '{bot_file}' not found in directory!", flush=True)

    # 2. Run Web Server in the MAIN thread so the app stays alive
    port = int(os.getenv("PORT", "8000"))
    server_address = ("0.0.0.0", port)
    httpd = ThreadingHTTPServer(server_address, CyberpunkDashboardHandler)
    print(f"🌐 Clouskee Cyberpunk Dashboard started on port {port}", flush=True)
    httpd.serve_forever()
