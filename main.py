from http.server import HTTPServer, BaseHTTPRequestHandler

class HealthCheckHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"OK")

    def log_message(self, format, *args):
        return

def run_health_server():
    try:
        server_address = ("0.0.0.0", 0)
        httpd = HTTPServer(server_address, HealthCheckHandler)
        actual_port = httpd.server_address[1]
        print(f"[HealthServer] Running on port {actual_port}")
        httpd.serve_forever()
    except Exception as e:
        print(f"[HealthServer] Disabled/Skipped: {e}")
