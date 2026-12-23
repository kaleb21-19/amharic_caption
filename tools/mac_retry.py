#!/usr/bin/env python3
"""Re-run the Mac jobs of a release run that GitHub never gave a machine.

Since 2026-12-23 GitHub's macOS arm64 machines are short ("Due to capacity
constraints, jobs targeting macOS arm64 runners may experience longer queue
times"): a Mac job waits 15 minutes, is "not acquired by Runner of type
hosted", and is cancelled - so the Mac files were never published and Macs
stayed on 1.95.74 while Windows moved on.

This decides, from the run's own job list, whether to try again:
  - only while no NEWER release run on main has already brought the Macs
    their files (2026-12-24: "newest commit only" meant every merge sent the
    Mac work back to the start; the bot serves Macs the newest release that
    has Mac files, so finishing an older one still moves Macs forward),
  - at most 3 extra attempts,
  - only when EVERY failed job is a Mac job that never got a machine (no
    runner name). A Mac job that ran and failed is a real fault: never retried.
Then it asks GitHub to re-run the failed jobs (their dependents follow).

  python3 tools/mac_retry.py RUN_ID [--dry-run] [--wait SECONDS]
Needs GITHUB_REPOSITORY; GITHUB_TOKEN with actions: write to re-run.
"""
import json
import os
import sys
import time
import urllib.request

MAC_JOBS = ("build-ar", "build-x64", "mac-smoke")
MAX_ATTEMPT = 4          # the first run + 3 retries
API = "https://api.github.com"


def api(path, method="GET", token=None):
    req = urllib.request.Request(API + path, method=method)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("User-Agent", "amh-mac-retry")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=30) as r:
        body = r.read()
    return json.loads(body) if body else {}


def is_mac(name):
    return any(name == j or name.startswith(j + " ") or name.startswith(j + "(") for j in MAC_JOBS)


def decide(run, jobs, newer_done):
    """(retry?, reason) for one run attempt and its jobs.
    newer_done: a later build-zips run on main already succeeded (Macs have newer files)."""
    if run.get("head_branch") != "main" or run.get("event") != "push":
        return False, "not a push to main"
    if run.get("conclusion") not in ("failure", "cancelled"):
        return False, "run did not fail (%s)" % run.get("conclusion")
    if int(run.get("run_attempt") or 1) >= MAX_ATTEMPT:
        return False, "already tried %s times" % run.get("run_attempt")
    if newer_done:
        return False, "a newer release already brought the Mac files"
    bad = [j for j in jobs if j.get("conclusion") in ("failure", "cancelled", "timed_out")]
    if not bad:
        return False, "no failed job"
    starved = [j for j in bad if is_mac(j.get("name", "")) and not j.get("runner_name")]
    real = [j for j in bad if j not in starved]
    if real:
        return False, "a job really failed: " + ", ".join(j["name"] for j in real)
    return True, "no machine for: " + ", ".join(j["name"] for j in starved)


def main(argv):
    args = [a for a in argv if not a.startswith("--")]
    dry = "--dry-run" in argv
    wait = 0
    if "--wait" in argv:
        wait = int(argv[argv.index("--wait") + 1])
        args = [a for a in args if a != str(wait)]
    if not args:
        print(__doc__)
        return 2
    run_id = args[0]
    repo = os.environ.get("GITHUB_REPOSITORY", "kaleb21-19/amharic_caption")
    token = os.environ.get("GITHUB_TOKEN") or None
    run = api("/repos/%s/actions/runs/%s" % (repo, run_id), token=token)
    attempt = run.get("run_attempt") or 1
    jobs = api("/repos/%s/actions/runs/%s/attempts/%s/jobs?per_page=100" % (repo, run_id, attempt), token=token).get("jobs", [])
    later = api("/repos/%s/actions/workflows/build.yml/runs?branch=main&event=push&status=success&per_page=20" % repo, token=token).get("workflow_runs", [])
    newer_done = any(r.get("created_at", "") > run.get("created_at", "") for r in later)
    ok, why = decide(run, jobs, newer_done)
    print("run %s attempt %s: %s - %s" % (run_id, attempt, "RETRY" if ok else "leave", why))
    if not ok or dry:
        return 0
    if wait:
        time.sleep(wait)                   # give GitHub's Mac machines a moment
    api("/repos/%s/actions/runs/%s/rerun-failed-jobs" % (repo, run_id), method="POST", token=token)
    print("asked GitHub to re-run the failed jobs")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
