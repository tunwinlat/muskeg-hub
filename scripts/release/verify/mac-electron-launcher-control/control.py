import contextlib
import http.client
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer


def request(port, path):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        return response.status, response.read(8192)
    finally:
        connection.close()


def curl_ok(command, port, env):
    return subprocess.run(
        [*command, "/usr/bin/curl", "-sS", "--max-time", "3", "-o", "/dev/null",
         f"http://127.0.0.1:{port}/fixture-lease"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
    ).returncode == 0


def sandbox_error_markers(data):
    text = data.lower()
    return {
        "electron_failed_to_initialize_sandbox": b"failed to initialize sandbox." in text,
        "electron_failed_to_create_sandbox_server": b"failed to create seatbelt sandbox server." in text,
        "sandbox_apply_refused": b"sandbox_apply" in text and b"operation not permitted" in text,
    }


def stop_group(child):
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        child.wait(timeout=4)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=4)


def probe(executable, directory, confined, use_debugger, permit_ws=False):
    directory.mkdir(mode=0o700)
    for name in ("home", "tmp", "profile"):
        (directory / name).mkdir(mode=0o700)
    env = {
        "HOME": str(directory / "home"), "TMPDIR": str(directory / "tmp"),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
        "HTTPS_PROXY": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1",
        "ALL_PROXY": "http://127.0.0.1:1", "NO_PROXY": "127.0.0.1,localhost",
        "ELECTRON_CONTROL_ROOT": str(directory), "ELECTRON_CONTROL_DEBUGGER": str(int(use_debugger)),
    }
    markers = (
        "main_entered", "app_ready", "renderer_healthy", "in_process_debugger", "completed",
        "ws_listener_bound", "ws_listener_refused", "renderer_ws_connected",
        "unrelated_listener_bound", "unrelated_listener_refused",
        "window_created", "renderer_preferences_verified", "load_url_completed", "load_url_failed",
        "renderer_preload_verified", "renderer_preload_check_false", "renderer_health_check_failed",
        "render_gone_clean-exit", "render_gone_abnormal-exit", "render_gone_killed", "render_gone_crashed",
        "render_gone_oom", "render_gone_launch-failed", "render_gone_integrity-failure",
        "render_gone_memory-eviction", "render_gone_other",
    )
    result = dict.fromkeys((*markers,
        "unconfined_network_control", "sandboxed_allowed_endpoint", "sandboxed_denied_endpoint",
        "spawned", "early_exit", "devtools_bound",
        "single_profile_applied", "nested_profile_applied", "nested_profile_application_refused",
        *sandbox_error_markers(b""),
    ), False)
    with contextlib.ExitStack() as stack:
        sockets = [stack.enter_context(socket.socket()) for _ in range(6)]
        for listener in sockets:
            listener.bind(("127.0.0.1", 0))
        relay, model, devtools, excluded, app_ws, unrelated = [listener.getsockname()[1] for listener in sockets]
        # TCP listeners only, with no external connectivity or data dependencies.
        # The shell control needs a synthetic HTTP response from the relay and excluded ports.
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(401)
                self.end_headers()

            def log_message(self, *_args):
                pass

        for listener, port in ((sockets[0], relay), (sockets[3], excluded)):
            listener.close()
            server = stack.enter_context(HTTPServer(("127.0.0.1", port), Handler))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            stack.callback(server.shutdown)

        profile = directory / "profile.sb"
        lines = ["(version 1)", "(allow default)", "(deny network*)"]
        lines.extend(f'(allow network-outbound (remote ip "localhost:{port}"))'
                     for port in (relay, model, devtools))
        lines.extend((f'(allow network-bind (local ip "localhost:{devtools}"))',
                      f'(allow network-inbound (local ip "localhost:{devtools}"))'))
        if permit_ws:
            lines.extend((
                f'(allow network-outbound (remote ip "localhost:{app_ws}"))',
                f'(allow network-bind (local ip "localhost:{app_ws}"))',
                f'(allow network-inbound (local ip "localhost:{app_ws}"))',
            ))
        profile.write_text("\n".join(lines))
        prefix = ["/usr/bin/sandbox-exec", "-f", str(profile)] if confined else []
        result["unconfined_network_control"] = curl_ok([], excluded, env)
        if confined:
            result["sandboxed_allowed_endpoint"] = curl_ok(prefix, relay, env)
            result["sandboxed_denied_endpoint"] = not curl_ok(prefix, excluded, env)
            if not all(result[key] for key in (
                "unconfined_network_control", "sandboxed_allowed_endpoint", "sandboxed_denied_endpoint",
            )):
                return result
            # Compare launching a harmless fixed executable under one and two identical policies.
            single = subprocess.run([*prefix, "/usr/bin/true"], env=env, capture_output=True, timeout=5)
            nested = subprocess.run([*prefix, *prefix, "/usr/bin/true"], env=env, capture_output=True, timeout=5)
            result["single_profile_applied"] = single.returncode == 0
            result["nested_profile_applied"] = nested.returncode == 0
            nested_text = nested.stderr.lower()
            result["nested_profile_application_refused"] = (
                nested.returncode != 0 and b"sandbox" in nested_text and b"operation not permitted" in nested_text
            )
        command = [*prefix, str(executable), str(Path(__file__).with_name("main.cjs").resolve()),
                   f"--user-data-dir={directory / 'profile'}", "--disable-background-networking",
                   "--proxy-server=http://127.0.0.1:1"]
        if not use_debugger:
            command.extend(("--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={devtools}"))
        env.update(ELECTRON_CONTROL_WS_PORT=str(app_ws), ELECTRON_CONTROL_UNRELATED_PORT=str(unrelated))
        for index in (2, 4, 5):
            sockets[index].close()
        stderr_path = directory / "stderr.log"
        with stderr_path.open("xb") as stderr:
            child = subprocess.Popen(command, env=env, cwd=directory, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=stderr, start_new_session=True)
        result["spawned"] = True
        try:
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                for marker in markers:
                    result[marker] = (directory / marker).is_file()
                if not use_debugger and not result["devtools_bound"]:
                    try:
                        status, body = request(devtools, "/json/version")
                        result["devtools_bound"] = status == 200 and bool(json.loads(body)["Browser"])
                    except (OSError, http.client.HTTPException, ValueError, KeyError):
                        pass
                if child.poll() is not None:
                    result["early_exit"] = not result["completed"]
                    break
                if result["completed"] and (use_debugger or result["devtools_bound"]):
                    break
                time.sleep(0.1)
        finally:
            stop_group(child)
        with stderr_path.open("rb") as stderr:
            stderr.seek(max(0, stderr_path.stat().st_size - 65536))
            result.update(sandbox_error_markers(stderr.read(65536)))
    return result


def main():
    executable, root, receipt = map(Path, sys.argv[1:])
    cases = {}
    for name, confined, use_debugger, permit_ws in (
        ("stock_tcp", False, False, False),
        ("stock_in_process", False, True, False),
        ("confined_tcp", True, False, False),
        ("confined_in_process", True, True, False),
        ("confined_in_process_with_ws", True, True, True),
    ):
        cases[name] = probe(executable, root / name, confined, use_debugger, permit_ws)
        receipt.write_text(json.dumps(cases, indent=2) + "\n")
    return 0 if all(cases["stock_tcp"][key] for key in ("renderer_healthy", "devtools_bound")) \
        and cases["stock_in_process"]["in_process_debugger"] else 1


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
