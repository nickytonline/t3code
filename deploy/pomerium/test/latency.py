#!/usr/bin/env python3
"""Measure Mosh echo latency. Prints p50 and p95 in milliseconds."""

import fcntl
import os
import pty
import select
import struct
import subprocess
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = int(os.environ.get("LATENCY_SAMPLES", "40"))


def percentile(values: list[float], p: float) -> float:
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round((p / 100) * (len(ordered) - 1))))
    return ordered[index]


def measure(port: str) -> list[float]:
    pid, fd = pty.fork()
    if pid == 0:
        os.environ["TERM"] = "xterm-256color"
        os.execvp("mosh-client", ["mosh-client", "127.0.0.1", port])
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    buf = b""
    deadline = time.time() + 20
    while time.time() < deadline and b"agent-tui ready" not in buf:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if fd in ready:
            try:
                chunk = os.read(fd, 8192)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
    samples: list[float] = []
    for i in range(SAMPLES):
        token = f"ECHO-{i}-{time.time_ns()}"
        payload = f"{token}\n".encode()
        started = time.perf_counter()
        os.write(fd, payload)
        needle = f"agent-tui: {token}".encode()
        while needle not in buf:
            ready, _, _ = select.select([fd], [], [], 5)
            if not ready:
                break
            try:
                chunk = os.read(fd, 8192)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
        if needle in buf:
            samples.append((time.perf_counter() - started) * 1000)
        buf = buf[-4096:]
    os.kill(pid, 15)
    return samples


def main() -> None:
    port = os.environ.get("MOSH_PORT", "60001")
    samples = measure(port)
    if len(samples) < SAMPLES // 2:
        raise SystemExit(f"only {len(samples)} samples")
    print(
        f"n={len(samples)} p50={percentile(samples, 50):.2f} p95={percentile(samples, 95):.2f} min={min(samples):.2f} max={max(samples):.2f}"
    )


if __name__ == "__main__":
    main()
