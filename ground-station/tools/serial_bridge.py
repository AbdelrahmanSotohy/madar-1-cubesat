#!/usr/bin/env python3
"""
MADAR-1 serial bridge — for laptops/browsers without Web Serial (Firefox, Safari, Linux scripts).

Reads JSON / CSV lines from the ground-station gateway on USB, posts them to the dashboard,
and forwards queued uplink commands back to the gateway.

    pip install pyserial
    python serial_bridge.py --port COM5 --server http://localhost:3000 [--key INGEST_KEY]

Ports: Windows COM3/COM5…, macOS /dev/tty.usbserial-…, Linux /dev/ttyUSB0
"""
import argparse, json, re, sys, threading, time, urllib.request

try:
    import serial  # pyserial
except ImportError:
    sys.exit("pyserial missing: pip install pyserial")

PKT = re.compile(r"^(\{|TLM,|DET,|RAD,|ACK,|LOG,|MSG,)", re.I)


def http(method, url, key, body=None):
    req = urllib.request.Request(url, data=body, method=method)
    req.add_header("Content-Type", "text/plain")
    if key:
        req.add_header("X-API-Key", key)
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.read().decode()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", required=True)
    ap.add_argument("--baud", type=int, default=115200)
    ap.add_argument("--server", required=True, help="dashboard URL, e.g. http://localhost:3000")
    ap.add_argument("--key", default="", help="INGEST_KEY if the server has one")
    a = ap.parse_args()
    server = a.server.rstrip("/")
    ser = serial.Serial(a.port, a.baud, timeout=0.2)
    print(f"bridge: {a.port} <-> {server}")
    lock = threading.Lock()

    def poll_commands():
        while True:
            try:
                for c in json.loads(http("GET", f"{server}/api/commands/pending?via=bridge", a.key)):
                    with lock:
                        ser.write((c["wire"] + "\n").encode())
                    print("  uplink", c["wire"])
            except Exception as e:  # keep running through network blips
                print("  poll error:", e)
            time.sleep(1)

    threading.Thread(target=poll_commands, daemon=True).start()
    buf = []
    last = time.time()
    while True:
        with lock:
            raw = ser.readline()
        line = raw.decode(errors="replace").strip()
        if line:
            if PKT.match(line):
                buf.append(line)
                print("  rx", line[:110])
            else:
                print("  gw", line[:110])
        if buf and (len(buf) >= 10 or time.time() - last > 0.5):
            try:
                http("POST", f"{server}/api/telemetry?source=bridge", a.key, "\n".join(buf).encode())
            except Exception as e:
                print("  post error:", e)
            buf, last = [], time.time()


if __name__ == "__main__":
    main()
