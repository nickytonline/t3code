#!/usr/bin/env python3
"""Hold a Mosh echo, then sign the user out and disable them. Prints timings."""

import fcntl
import json
import os
import pty
import select
import ssl
import struct
import subprocess
import termios
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CA = ROOT / ".local" / "tls.crt"
CLI = ROOT / ".local" / "pomerium-cli"
LOG = ROOT / ".local" / "revoke-udp.log"


def keycloak(method: str, path: str, token: str, body: dict | None = None) -> bytes:
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(
        f"https://127.0.0.1:8443{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    context = ssl.create_default_context(cafile=str(CA))
    with urllib.request.urlopen(request, context=context, timeout=20) as response:
        return response.read()


def admin_token() -> str:
    data = urllib.parse.urlencode(
        {
            "grant_type": "password",
            "client_id": "admin-cli",
            "username": "admin",
            "password": "local-keycloak-admin",
        }
    ).encode()
    request = urllib.request.Request(
        "https://127.0.0.1:8443/realms/master/protocol/openid-connect/token",
        data=data,
    )
    context = ssl.create_default_context(cafile=str(CA))
    with urllib.request.urlopen(request, context=context, timeout=20) as response:
        return json.loads(response.read())["access_token"]


def probe(fd: int, seconds: float, label: str) -> float | None:
    deadline = time.perf_counter() + seconds
    index = 0
    while time.perf_counter() < deadline:
        token = f"{label}-{index}-{time.time_ns()}"
        sent = time.perf_counter()
        try:
            os.write(fd, f"{token}\n".encode())
        except OSError:
            return time.perf_counter()
        needle = f"agent-tui: {token}".encode()
        got = b""
        ok = False
        while time.perf_counter() - sent < 2:
            ready, _, _ = select.select([fd], [], [], 0.2)
            if not ready:
                continue
            try:
                got += os.read(fd, 8192)
            except OSError:
                return time.perf_counter()
            if needle in got:
                ok = True
                break
        if not ok:
            return time.perf_counter()
        index += 1
        time.sleep(0.4)
    return None


def sign_out(cookie: str) -> int:
    context = ssl.create_default_context(cafile=str(CA))
    url = "https://t3.localhost.pomerium.io/.pomerium/sign_out"
    headers = {"Cookie": f"_pomerium={cookie}"}
    status = 0
    for _ in range(6):
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, context=context, timeout=20) as response:
                status = response.status
                return status
        except urllib.error.HTTPError as error:
            status = error.code
            location = error.headers.get("Location")
            if error.code in (301, 302, 303, 307, 308) and location:
                url = location
                headers = {}
                continue
            return status
    return status


def main() -> None:
    LOG.write_text("")
    proc = subprocess.Popen(
        [str(CLI), "udp", "--listen", "127.0.0.1:60002", "mosh.localhost.pomerium.io:60001"],
        stdout=LOG.open("a"),
        stderr=subprocess.STDOUT,
    )
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp("mosh-client", ["mosh-client", "127.0.0.1", "60002"])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    logged_in = False
    buf = b""
    deadline = time.time() + 40
    while time.time() < deadline and b"agent-tui ready" not in buf:
        if not logged_in and LOG.exists():
            text = LOG.read_text(errors="replace")
            marker = '"auth-url":"'
            if marker in text:
                url = text.split(marker, 1)[1].split('"', 1)[0]
                subprocess.run(
                    ["node", str(ROOT / "test" / "browser-login.mjs"), url, "dev", "dev-test-password"],
                    check=False,
                )
                logged_in = True
        ready, _, _ = select.select([fd], [], [], 0.2)
        if fd in ready:
            try:
                buf += os.read(fd, 8192)
            except OSError:
                break
    if b"agent-tui ready" not in buf:
        proc.terminate()
        raise SystemExit("mosh did not become ready")
    started = time.perf_counter()
    print("mosh_ready=0.00s")
    # A few echoes before revocation.
    for index in range(3):
        token = f"BEFORE-{index}"
        os.write(fd, f"{token}\n".encode())
        needle = f"agent-tui: {token}".encode()
        got = b""
        while needle not in got:
            ready, _, _ = select.select([fd], [], [], 2)
            if not ready:
                break
            got += os.read(fd, 8192)
        print(f"before_{index}={'ok' if needle in got else 'fail'}")
    token = admin_token()
    users = json.loads(keycloak("GET", "/admin/realms/pomerium/users?username=dev", token))
    user_id = users[0]["id"]
    disable_at = time.perf_counter()
    keycloak("PUT", f"/admin/realms/pomerium/users/{user_id}", token, {"enabled": False})
    print(f"keycloak_disabled at={(disable_at - started):.2f}s")
    disabled_fail = probe(fd, 12, "DISABLED")
    if disabled_fail is None:
        print("after_keycloak_disable=echo_still_working")
    else:
        print(f"after_keycloak_disable=echo_failed after={(disabled_fail - disable_at):.2f}s")
    keycloak("PUT", f"/admin/realms/pomerium/users/{user_id}", token, {"enabled": True})
    print("keycloak_reenabled=true")
    sign_out_at = time.perf_counter()
    print(f"sign_out_status={sign_out(os.environ['POMERIUM_COOKIE'])}")
    signed_out_fail = probe(fd, 20, "SIGNEDOUT")
    if signed_out_fail is None:
        print("after_sign_out=echo_still_working")
    else:
        print(f"after_sign_out=echo_failed after={(signed_out_fail - sign_out_at):.2f}s")
    alive = True
    try:
        os.kill(pid, 0)
    except OSError:
        alive = False
    print(f"mosh_client_alive={alive}")
    log = LOG.read_text(errors="replace")
    print(f"udp_log_has_disconnect={'stopped udp' in log or 'context canceled' in log}")
    os.kill(pid, 15)
    proc.terminate()
    keycloak("PUT", f"/admin/realms/pomerium/users/{user_id}", token, {"enabled": True})
    print("keycloak_reenabled=true")


if __name__ == "__main__":
    main()
