
import http.cookiejar
import json
import os
import pathlib
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BINARY = str(pathlib.Path(sys.argv[1]).resolve())
MODEL_A = "gpt-4o"
MODEL_B = "gpt-4o-mini"

class Upstream(BaseHTTPRequestHandler):
    counts = {}

    def log_message(self, *_args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = request["model"]
        Upstream.counts[model] = Upstream.counts.get(model, 0) + 1
        body = {
            "id": "chatcmpl-daxe-sandbox", "object": "chat.completion", "created": int(time.time()),
            "model": model, "choices": [{"index": 0, "message": {"role": "assistant", "content": "MOCK-OK"},
                "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 2100, "completion_tokens": 20, "total_tokens": 2120},
        }
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def emit(step, **data):
    print(json.dumps({"step": step, **data}, separators=(",", ":")), flush=True)


def send(client, port, method, target, payload=None, headers=None):
    content = json.dumps(payload).encode() if payload is not None else None
    head = {"Accept": "application/json", **(headers or {})}
    if content is not None:
        head["Content-Type"] = "application/json"
    request = urllib.request.Request(f"http://127.0.0.1:{port}{target}", method=method, data=content, headers=head)
    try:
        response = client.open(request, timeout=7)
    except urllib.error.HTTPError as error:
        response = error
    text = response.read()
    try:
        value = json.loads(text)
    except ValueError:
        value = {}
    return response.status, value


def envelope(label, response):
    status, payload = response
    if status != 200 or payload.get("success") is not True:
        message = str(payload.get("message", ""))
        raise RuntimeError(f"{label} status={status} message={message[:130]}")
    return payload.get("data")


def user_client():
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
    )


def main(binary, directory):
    mock = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=mock.serve_forever, daemon=True).start()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {
        "PATH": os.environ.get("PATH", ""), "HOME": directory, "HOST": "127.0.0.1",
        "PORT": str(port), "SQLITE_PATH": str(pathlib.Path(directory) / "new-api.sqlite"),
        "SESSION_SECRET": secrets.token_hex(32), "CRYPTO_SECRET": secrets.token_hex(32),
        "GIN_MODE": "release",
    }
    with open(pathlib.Path(directory) / "service.log", "wb") as log:
        child = subprocess.Popen([binary], cwd=directory, env=env, stdout=log, stderr=log)
        try:
            _run(mock.server_port, port, child)
        finally:
            child.terminate()
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            mock.shutdown()


def _run(mock_port, port, child):
    admin = user_client()
    for _ in range(145):
        if child.poll() is not None:
            raise RuntimeError(f"server_exit={child.returncode}")
        try:
            status, _ = send(admin, port, "GET", "/api/setup")
            if status == 200:
                break
        except (OSError, TimeoutError):
            pass
        time.sleep(0.2)
    else:
        raise RuntimeError("ready timeout")

    password = "Qa-1!" + secrets.token_hex(14)
    root = "daxeroot"
    envelope("setup", send(admin, port, "POST", "/api/setup", {
        "username": root, "password": password, "confirmPassword": password,
        "SelfUseModeEnabled": False, "DemoSiteEnabled": False,
    }))
    account = envelope("login", send(admin, port, "POST", "/api/user/login", {"username": root, "password": password}))
    dashboard = {"New-Api-User": str(account.get("user", account)["id"]), "Authorization": "Bearer " + account["access_token"]}
    channel = {
        "name": "daxe-local-mock", "type": 1, "key": "mock-placeholder", "status": 1, "group": "default",
        "models": f"{MODEL_A},{MODEL_B}", "base_url": f"http://127.0.0.1:{mock_port}", "auto_ban": 0,
    }
    envelope("channel", send(admin, port, "POST", "/api/channel/", {"mode": "single", "channel": channel}, dashboard))

    def tenant(name):
        client = user_client()
        tenant_password = "Qa-1!" + secrets.token_hex(14)
        envelope("create_user", send(admin, port, "POST", "/api/user/", {
            "username": name, "password": tenant_password, "display_name": name, "role": 1,
        }, dashboard))
        response = envelope("tenant_login", send(client, port, "POST", "/api/user/login", {
            "username": name, "password": tenant_password,
        }))
        user = response["user"]
        envelope("grant_test_quota", send(admin, port, "POST", "/api/user/manage", {
            "id": user["id"], "action": "add_quota", "mode": "add", "value": 1000000,
        }, dashboard))
        return client, {"New-Api-User": str(user["id"]), "Authorization": "Bearer " + response["access_token"]}

    a_client, a_dashboard = tenant("daxealpha")
    b_client, b_dashboard = tenant("daxebeta")
    assert a_dashboard["New-Api-User"] != b_dashboard["New-Api-User"]

    def issue(client, dashboard, name, models, quota=1000000, unlimited=False):
        data = {
            "name": name, "remain_quota": quota, "expired_time": -1, "unlimited_quota": unlimited,
            "model_limits_enabled": bool(models), "model_limits": models,
        }
        envelope("create_token", send(client, port, "POST", "/api/token/", data, dashboard))
        listing = envelope("list_tokens", send(client, port, "GET", "/api/token/", headers=dashboard))
        rows = listing.get("items", []) if isinstance(listing, dict) else listing
        row = next(row for row in rows if row["name"] == name)
        receipt = envelope("token_key", send(client, port, "POST", f"/api/token/{row['id']}/key", {}, dashboard))
        key = receipt["key"]
        return row["id"], key if key.startswith("sk-") else "sk-" + key

    def chat(key, model):
        return send(admin, port, "POST", "/v1/chat/completions", {
            "model": model, "messages": [{"role": "user", "content": "Daxe verification"}],
            "max_tokens": 16,
        }, {"Authorization": "Bearer " + key})

    def check_reply(label, response):
        status, data = response
        if status != 200 or data["choices"][0]["message"]["content"] != "MOCK-OK":
            raise RuntimeError(f"{label} status={status} error={error_code(data)}")
        return status

    def error_code(data):
        error = data.get("error", {})
        return error.get("code") or error.get("type")

    id_a, key_a = issue(a_client, a_dashboard, "a-model-limit", MODEL_A)
    _, key_b = issue(b_client, b_dashboard, "b-model-limit", MODEL_B)
    _, free = issue(a_client, a_dashboard, "unrestricted", "", unlimited=True)
    allowed_a = check_reply("allow_a", chat(key_a, MODEL_A))
    allowed_b = check_reply("allow_b", chat(key_b, MODEL_B))
    before = sum(Upstream.counts.values())
    denied_a, data_a = chat(key_a, MODEL_B)
    denied_b, data_b = chat(key_b, MODEL_A)
    assert denied_a == 403 and denied_b == 403 and sum(Upstream.counts.values()) == before, (
        "isolation", denied_a, error_code(data_a), denied_b, error_code(data_b))
    status, cross=send(b_client, port, "GET", f"/api/token/{id_a}", headers=b_dashboard)
    assert cross.get("success") is False
    emit("tenant_model_isolation", allowed_a=allowed_a, allowed_b=allowed_b, denied_a=denied_a, denied_b=denied_b, cross_account_token_read_denied=True)

    invalid_status, invalid = chat("sk-invalid-test-key", MODEL_A)
    assert invalid_status == 401 and sum(Upstream.counts.values()) == before, ("invalid key", invalid_status, error_code(invalid))
    emit("invalid_key", status=invalid_status, code=error_code(invalid))

    disabled_status, disabled = chat(free, "daxe-not-configured")
    assert disabled_status in (400, 403, 404, 503) and sum(Upstream.counts.values()) == before, (
        "model disabled", disabled_status, error_code(disabled))
    emit("disabled_model", status=disabled_status, code=error_code(disabled))

    id_limited, limited = issue(a_client, a_dashboard, "budget-limited", MODEL_A, quota=5000)
    rebuff = None
    success = 0
    remaining = None
    for _ in range(8):
        before_call = sum(Upstream.counts.values())
        status, body = chat(limited, MODEL_A)
        if status != 200:
            code = str(error_code(body))
            message = str(body.get("error", {}).get("message", ""))
            if "quota" not in (code + " " + message).lower() and "额度" not in message:
                raise RuntimeError(f"unrelated budget rejection status={status} code={code}")
            assert sum(Upstream.counts.values()) == before_call
            rebuff = status
            break
        check_reply("before_budget", (status, body))
        success += 1
        current = envelope("token_spend", send(a_client, port, "GET", f"/api/token/{id_limited}", headers=a_dashboard))
        remaining = current.get("remain_quota")
    assert rebuff is not None and success > 0 and remaining is not None and remaining < 5000, ("budget evidence", success, remaining, rebuff)
    survivor = check_reply("other_key_after_cap", chat(key_b, MODEL_B))
    emit("token_quota", success_before_limit=success, last_remaining_quota=remaining, rejected_status=rebuff, other_key_status=survivor)

    envelope("delete_token", send(a_client, port, "DELETE", f"/api/token/{id_a}", headers=a_dashboard))
    denied, body = chat(key_a, MODEL_A)
    assert denied == 401, ("revoke", denied, error_code(body))
    emit("revoke", status=denied)
    emit("result", passed=5, upstream="loopback mocked OpenAI protocol")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="daxe-new-api-data-") as sandbox:
        try:
            main(BINARY, sandbox)
        except (RuntimeError, KeyError, AssertionError, IndexError, StopIteration) as error:
            print(f"acceptance failed: {error}", file=sys.stderr)
            log = pathlib.Path(sandbox) / "service.log"
            if log.exists():
                for line in log.read_text(errors="replace").splitlines()[-20:]:
                    if not any(s in line.lower() for s in ("token", "secret", "password", "authorization", "sqlite_path")):
                        print(line[:280], file=sys.stderr)
            sys.exit(1)
