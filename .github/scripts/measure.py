#!/usr/bin/env python3
import json
import os
import subprocess
import sys
from collections import defaultdict
from datetime import datetime

MODULE = "github.com/router-for-me/CLIProxyAPI/v8/"
BASE_NS = 946684800 * 10**9  # 2000-01-01
SPAN_NS = 20 * 365 * 24 * 3600 * 10**9  # 20 years


def set_mtimes():
    out = subprocess.check_output(["git", "ls-files", "-s", "-z"])
    count = 0
    dirs = set()
    for entry in out.split(b"\0"):
        if not entry:
            continue
        meta, path = entry.split(b"\t", 1)
        _, sha, _ = meta.split(b" ", 2)
        p = path.decode()
        if not os.path.exists(p):
            continue
        if os.path.isfile(p):
            ns = BASE_NS + (int(sha[:16], 16) % SPAN_NS)
            os.utime(p, ns=(ns, ns))
            count += 1
        d = os.path.dirname(p)
        while d:
            dirs.add(d)
            d = os.path.dirname(d)
    for d in dirs:
        if os.path.isdir(d):
            os.utime(d, ns=(BASE_NS, BASE_NS))
    print(f"MTIMES {count} dirs={len(dirs)}")


def parse_time(s):
    if not s:
        return None
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def summary(name, log_path, graph_path, start, end):
    cached = set()
    passed = set()
    failed = set()
    tested = set()
    with open(log_path, errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            pkg = ev.get("Package", "")
            if not pkg.startswith(MODULE):
                continue
            if ev.get("Action") == "output" and ev.get("Test") is None:
                if "(cached)" in ev.get("Output", ""):
                    cached.add(pkg)
            if ev.get("Test") is None:
                if ev.get("Action") == "pass":
                    passed.add(pkg)
                elif ev.get("Action") == "fail":
                    failed.add(pkg)
                elif ev.get("Action") == "skip":
                    tested.add(pkg)
    tested |= passed | failed
    builds = defaultdict(float)
    links = defaultdict(float)
    runs = defaultdict(float)
    vets = defaultdict(float)
    with open(graph_path) as f:
        graph = json.load(f)
    for a in graph:
        pkg = a.get("Package", "")
        if not pkg.startswith(MODULE):
            continue
        short = pkg[len(MODULE):]
        mode = a.get("Mode")
        ts = parse_time(a.get("TimeStart"))
        td = parse_time(a.get("TimeDone"))
        if not ts or not td:
            continue
        dur = (td - ts).total_seconds()
        if mode == "build":
            builds[short] += dur
        elif mode == "link":
            if short.endswith(".test"):
                short = short[: -len(".test")]
            links[short] += dur
        elif mode == "test run":
            runs[short] += dur
        elif mode == "vet":
            vets[short] += dur
    wall = float(end) - float(start)
    print(f"SUMMARY {name} wall={wall:.1f} tested={len(tested)} pass={len(passed)} fail={len(failed)} cached={len(cached)}")
    print(f"TOTALS {name} build_sum={sum(builds.values()):.1f} link_sum={sum(links.values()):.1f} run_sum={sum(runs.values()):.1f} vet_sum={sum(vets.values()):.1f}")
    print(f"CACHED {name} " + " ".join(sorted(p[len(MODULE):] for p in cached)))
    print(f"FAILED {name} " + " ".join(sorted(p[len(MODULE):] for p in failed)))
    for pkg in sorted(tested, key=lambda p: (builds[p[len(MODULE):]] + links[p[len(MODULE):]] + runs[p[len(MODULE):]]), reverse=True):
        short = pkg[len(MODULE):]
        is_cached = 1 if pkg in cached else 0
        print(f"PKG {name} {short} build={builds[short]:.2f} link={links[short]:.2f} run={runs[short]:.2f} cached={is_cached}")


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "mtimes":
        set_mtimes()
    elif cmd == "summary":
        summary(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6])
    else:
        raise SystemExit(f"unknown command {cmd}")
