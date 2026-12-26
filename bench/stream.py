#!/usr/bin/env python3
"""Paired, networkless TLS/SSE replay. See docs/performance.md. No model client, login or API."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import random
import re
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

now = time.monotonic_ns
HOST = "stream.invalid"
# Target request size, delta count, ms between deltas, one injected pause in ms.
CASES = {
    "steady": (8192, 80, 2, 0),
    "large": (3 * 1024 * 1024, 80, 2, 0),
    "burst": (262144, 256, 0, 0),
    "pause": (16384, 24, 12, 320),
}


def request(name):
    body = {"model": "fixture", "stream": True, "messages": [{"role": "user", "content": ""}]}
    body["messages"][0]["content"] = "a" * (CASES[name][0] - len(json.dumps(body)))
    return json.dumps(body).encode()


def events(name):
    def frame(kind, **kwargs):
        return ("event: " + kind + "\ndata: " + json.dumps(dict(type=kind, **kwargs)) + "\n\n").encode()

    count = CASES[name][1]
    yield frame("message_start", message={"model": "fixture", "usage": {"input_tokens": 1}})
    for i in range(count):
        yield frame("content_block_delta", index=0, delta={"type": "text_delta", "text": " blue tree"})
    yield frame("message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": count * 2})
    yield frame("message_stop")


def read_head(f):
    first = f.readline()
    headers = {}
    while (line := f.readline()) not in (b"\r\n", b""):
        k, v = line.split(b":", 1)
        headers[k.lower()] = v.strip()
    return first, headers


class Fixture(socketserver.StreamRequestHandler):
    """Terminate CONNECT locally. No origin resolution, sockets or redirects beyond this server."""

    def handle(self):
        first, _ = read_head(self.rfile)
        if first.split()[:2] != [b"CONNECT", (HOST + ":443").encode()]:
            return
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        with self.server.ctx.wrap_socket(self.request, server_side=True) as tls, tls.makefile("rb") as f:
            while True:
                first, h = read_head(f)
                if not first:
                    return
                name = h[b"x-case"].decode()
                body = f.read(int(h[b"content-length"]))
                received = now()
                if body != self.server.requests[name]:
                    raise ValueError("payload mismatch")
                marks = []
                self.server.clock[h[b"x-sequence"]] = received, marks
                tls.sendall(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                    b"Transfer-Encoding: chunked\r\nCache-Control: no-cache\r\n\r\n"
                )
                _, count, interval, pause = CASES[name]
                base = now()
                for i, frame in enumerate(self.server.frames[name]):
                    due = base + (interval * i + (pause if i > count // 2 else 0)) * 1_000_000
                    if (wait := due - now()) > 0:
                        time.sleep(wait / 1e9)
                    marks.append(now())
                    tls.sendall(frame)
                tls.sendall(b"0\r\n\r\n")


def client():
    # In every arm the only dial address is an explicit loopback CONNECT proxy.
    u = urlsplit(os.environ["HTTPS_PROXY"])
    if u.hostname != "127.0.0.1" or not u.port:
        raise RuntimeError("expected local fixture")
    tls = ssl.create_default_context(cafile=os.environ["SSL_CERT_FILE"])
    conn = http.client.HTTPSConnection(u.hostname, u.port, context=tls, timeout=10)
    conn.set_tunnel(HOST, 443)
    for command in sys.stdin:
        seq, name = command.split()
        payload = request(name)
        began = now()
        conn.request(
            "POST",
            "/v1/messages",
            body=payload,
            headers={
                "Host": HOST,
                "Content-Type": "application/json",
                "Accept-Encoding": "identity",
                "X-Case": name,
                "X-Sequence": seq,
            },
        )
        response = conn.getresponse()
        headers = now()
        if response.status != 200:
            raise RuntimeError("fixture refused: HTTP " + str(response.status))
        chunks, done = [], []
        while line := response.readline():
            chunks.append(line)
            if line == b"\n":
                done.append(now())
        end = now()
        if b"".join(chunks) != b"".join(events(name)):
            raise ValueError("response mismatch")
        print("BENCH", json.dumps([began, headers, done, end]), flush=True)
    conn.close()


def counters(pid):
    root = Path("/proc") / str(pid)
    stat = (root / "stat").read_text().split()
    io = {k: int(v) for k, v in (s.split(": ") for s in (root / "io").read_text().splitlines())}
    return dict(
        cpuMs=(int(stat[13]) + int(stat[14])) * 1000 / os.sysconf("SC_CLK_TCK"),
        rss=int(stat[23]) * os.sysconf("SC_PAGE_SIZE"),
        read=io["read_bytes"],
        write=io["write_bytes"],
        logicalWrite=io["wchar"],
    )


def main(options):
    if not Path("/sys/class/net").is_dir() or {p.name for p in Path("/sys/class/net").iterdir()} != {"lo"}:
        raise SystemExit("Requires an isolated Linux container with --network none")
    modes = {"plain": []}
    for arm in options.arm:
        name, path = arm.split("=", 1)
        if name in modes or not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
            raise SystemExit("Arm names must be unique identifiers")
        path, _, level = path.partition(":")
        modes[name] = [str(Path(path).resolve())] + (["--perf", level] if level else [])
    if len(modes) < 2:
        raise SystemExit("specify --arm name=/path/to/cctrace[:chunks|summary|off]")
    script = str(Path(__file__).resolve())
    with (
        tempfile.TemporaryDirectory() as tmp,
        socketserver.ThreadingTCPServer(("127.0.0.1", 0), Fixture) as server,
    ):
        server.daemon_threads = True
        root = Path(tmp)
        cert, key = root / "cert.pem", root / "key.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=" + HOST,
                "-addext",
                "subjectAltName=DNS:" + HOST,
                "-keyout",
                str(key),
                "-out",
                str(cert),
            ],
            stderr=subprocess.DEVNULL,
            check=True,
        )
        server.ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.ctx.load_cert_chain(cert, key)
        server.clock = {}
        server.requests = {k: request(k) for k in CASES}
        server.frames = {k: [b"%x\r\n" % len(e) + e + b"\r\n" for e in events(k)] for k in CASES}
        threading.Thread(target=server.serve_forever, daemon=True).start()
        proxy = "http://127.0.0.1:" + str(server.server_address[1])
        clients, start, initial = {}, {}, {}
        seq = 0
        # Each byte stream has a fixed identity shared across arms.
        digests = {k: hashlib.sha256(body).hexdigest() for k, body in server.requests.items()}

        def sample(arm, name, block):
            nonlocal seq
            seq += 1
            p = clients[arm]
            p.stdin.write(f"{seq} {name}\n")
            p.stdin.flush()
            for line in p.stdout:
                if line.startswith("BENCH "):
                    break
            else:
                raise RuntimeError(f"{arm} client exited ({p.poll()})")
            began, headers, arrived, end = json.loads(line[6:])
            received, sent = server.clock.pop(str(seq).encode())
            if len(sent) != len(arrived):
                raise ValueError("event count mismatch")
            # Origin and client use the same kernel monotonic clock. These
            # intervals include socket/TLS scheduling, unlike the JS pump timer.
            print(
                json.dumps(
                    dict(
                        arm=arm,
                        block=block,
                        case=name,
                        seq=seq,
                        requestBytes=len(server.requests[name]),
                        responseBytes=sum(map(len, events(name))),
                        sha256=digests[name],
                        toOriginUs=(received - began) / 1e3,
                        headersUs=(headers - began) / 1e3,
                        ttftUs=(arrived[1] - began) / 1e3,
                        endUs=(end - began) / 1e3,
                        tokens=2 * CASES[name][1],
                        firstUs=(sent[1] - received) / 1e3,
                        tailUs=(end - sent[-1]) / 1e3,
                        eventUs=[(b - a) / 1e3 for a, b in zip(sent, arrived)],
                        gapsUs=[(b - a) / 1e3 for a, b in zip(arrived, arrived[1:])],
                    )
                ),
                flush=True,
            )

        try:
            for arm, args in modes.items():
                d = root / arm
                d.mkdir()
                env = dict(
                    PATH=os.environ["PATH"],
                    HOME=str(d),
                    CCTRACE_DATA_DIR=str(d),
                    HTTPS_PROXY=proxy,
                    HTTP_PROXY=proxy,
                    https_proxy=proxy,
                    http_proxy=proxy,
                    CCTRACE_REQUIRED_PROXY=proxy,
                    NODE_EXTRA_CA_CERTS=str(cert),
                    SSL_CERT_FILE=str(cert),
                )
                (d / "pricing.json").write_text(
                    json.dumps(dict(checkedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), catalog={}))
                )
                command = (
                    args
                    + [
                        "--no-update-check",
                        "--fresh",
                        "--no-open",
                        "--no-compress",
                        "--no-auto-merge",
                        "--intercept-host",
                        HOST,
                        "--mode",
                        "mitm",
                        "--dir",
                        str(d),
                        "--log",
                        "trace",
                        "--claude-path",
                        script,
                        "--",
                        "--client",
                    ]
                    if args
                    else [script, "--client"]
                )
                clients[arm] = subprocess.Popen(
                    command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env, cwd=d
                )
                for case in options.cases:
                    sample(arm, case, -1)
            time.sleep(0.1)  # allow the last deferred log write to settle outside the measured requests
            for arm, p in clients.items():
                start[arm] = counters(p.pid)
                initial[arm] = (root / arm / "trace.jsonl").stat().st_size if arm != "plain" else 0
            rng = random.Random(options.seed)
            for block in range(options.rounds):
                for case in options.cases:
                    for arm in rng.sample(list(modes), len(modes)):
                        sample(arm, case, block)
            time.sleep(0.1)
            for arm, p in clients.items():
                counts = counters(p.pid)
                for k in ("cpuMs", "read", "write", "logicalWrite"):
                    counts[k] -= start[arm][k]
                p.stdin.close()
                p.stdout.read()
                if p.wait(timeout=10):
                    raise RuntimeError("client failed")
                d = root / arm
                if arm != "plain":
                    trace = d / "trace.jsonl"
                    counts["jsonlBytes"] = trace.stat().st_size - initial[arm]
                    recorded = 0
                    with trace.open() as f:
                        for line in f:
                            pair = json.loads(line)
                            h = pair["request"]["headers"]
                            if "x-sequence" in h:
                                recorded += 1
                                print(
                                    json.dumps(
                                        dict(
                                            arm=arm,
                                            pair=int(h["x-sequence"]),
                                            size=len(line.encode()),
                                            perf=pair["response"].get("perf"),
                                        )
                                    )
                                )
                    if recorded != (options.rounds + 1) * len(options.cases):
                        raise RuntimeError(f"incomplete capture for {arm}")
                    if options.archive:
                        t = now()
                        subprocess.run(
                            [modes[arm][0], "compress", "--dir", str(d), "--yes"],
                            cwd=d,
                            env={"HOME": str(d), "CCTRACE_DATA_DIR": str(d), "PATH": os.environ["PATH"]},
                            check=True,
                            stdout=subprocess.DEVNULL,
                        )
                        counts["archiveMs"] = (now() - t) / 1e6
                        counts["archiveBytesIncludingWarmup"] = (d / "trace.jsonl.zst").stat().st_size
                    for entry in (d / "instances").glob("*.json"):
                        counts["process"] = json.loads(entry.read_text()).get("performance")
                print(json.dumps(dict(arm=arm, counters=counts)), flush=True)
        finally:
            for p in clients.values():
                if p.poll() is None:
                    p.kill()
                    p.wait()
            server.shutdown()


if __name__ == "__main__":
    if sys.argv[1:] == ["--client"]:
        client()
    else:
        ap = argparse.ArgumentParser()
        ap.add_argument("--rounds", type=int, default=20)
        ap.add_argument("--archive", action="store_true")
        ap.add_argument("--seed", type=int, default=216)
        ap.add_argument("--cases", nargs="+", choices=list(CASES), default=list(CASES))
        ap.add_argument("--arm", action="append", default=[])
        main(ap.parse_args())
