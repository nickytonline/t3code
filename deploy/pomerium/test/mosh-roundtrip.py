#!/usr/bin/env python3
"""One Mosh round trip through pomerium-cli. Prints READY and the echoed line."""

import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / ".local" / "pomerium-cli"
LOG = ROOT / ".local" / "udp.log"
KEY = os.environ["MOSH_KEY"]
LISTEN = "127.0.0.1:60002"


def wait_for_tunnel() -> str:
    deadline = time.time() + 20
    while time.time() < deadline:
        text = LOG.read_text(errors="replace") if LOG.exists() else ""
        for line in text.splitlines():
            if '"auth-url"' not in line:
                continue
            try:
                return str(json.loads(line)["auth-url"])
            except json.JSONDecodeError:
                continue
        if '"message":"connected"' in text:
            return ""
        time.sleep(0.2)
    raise SystemExit("pomerium-cli did not connect or ask for auth")


def drive_until_echo() -> str:
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["MOSH_KEY"] = KEY
        os.environ["TERM"] = "xterm-256color"
        os.execvp("mosh-client", ["mosh-client", "127.0.0.1", "60002"])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    end = time.time() + 25
    buf = b""
    sent = False
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.4)
        if fd not in ready:
            continue
        chunk = os.read(fd, 8192)
        if not chunk:
            break
        buf += chunk
        if b"agent-tui ready" in buf and not sent:
            os.write(fd, b"echo POMERIUM_MOSH_OK\n")
            sent = True
        if sent and b"agent-tui:" in buf and b"POMERIUM_MOSH_OK" in buf:
            break
    os.kill(pid, 15)
    return buf.decode("utf-8", "replace")


def main() -> None:
    LOG.write_text("")
    proc = subprocess.Popen(
        [str(CLI), "udp", "--listen", LISTEN, "mosh.localhost.pomerium.io:60001"],
        stdout=LOG.open("a"),
        stderr=subprocess.STDOUT,
    )
    client = None
    try:
        import threading

        holder: dict[str, str] = {}

        def run_client() -> None:
            holder["text"] = drive_until_echo()

        client = threading.Thread(target=run_client)
        client.start()
        url = wait_for_tunnel()
        if url:
            subprocess.check_call(
                [
                    "node",
                    str(ROOT / "test" / "browser-login.mjs"),
                    url,
                    os.environ["POMERIUM_USER"],
                    os.environ["POMERIUM_PASSWORD"],
                ]
            )
        client.join(timeout=20)
        text = holder.get("text", "")
        print("READY", "agent-tui ready" in text)
        print("ECHO", "agent-tui:" in text and "POMERIUM_MOSH_OK" in text)
    finally:
        proc.terminate()


if __name__ == "__main__":
    main()
