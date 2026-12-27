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
  - at most 3 extra attempts right after each other, then (2026-12-27: 1.95.137
    and 1.95.140 used those up within 90 minutes and never got Mac files) one
    every hour, from the clock (--latest), until the run is 22 hours old: its
    model and packages are kept for one day, after that a re-run cannot work,
  - only when EVERY failed job is a Mac job that never got a machine (no
    runner name). A Mac job that ran and failed is a real fault: never retried.
Then it asks GitHub to re-run the failed jobs (their dependents follow).

  python3 tools/mac_retry.py RUN_ID [--dry-run] [--wait SECONDS]
  python3 tools/mac_retry.py --latest [--dry-run]      (the hourly one)
Needs GITHUB_REPOSITORY; GITHUB_TOKEN with actions: write to re-run.
"""
import datetime
import json
import os
import sys
import time
import urllib.request

MAC_JOBS = ("build-ar", "build-x64", "mac-smoke")
MAX_ATTEMPT = 4          # the first run + 3 quick retries; from here the hourly check goes on
LAST_ATTEMPT = 40        # (GitHub itself allows 50 re-runs of one run)
MAX_AGE_HOURS = 22       # the run's artifacts have retention-days: 1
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


def age_hours(run, now=None):
    """Hours since the run was first started (its artifacts are that old)."""
    made = datetime.datetime.strptime(run["created_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)
    return ((now or datetime.datetime.now(datetime.timezone.utc)) - made).total_seconds() / 3600.0


def decide(run, jobs, newer_done, hourly=False, now=None):
    """(retry?, reason) for one run attempt and its jobs.
    newer_done: a later build-zips run on main already succeeded (Macs have newer files).
    hourly: asked by the clock; it takes over where the quick retries stop, so
    the two never re-run the same attempt."""
    if run.get("head_branch") != "main" or run.get("event") != "push":
        return False, "not a push to main"
    if run.get("conclusion") not in ("failure", "cancelled"):
        return False, "run did not fail (%s)" % run.get("conclusion")
    tried = int(run.get("run_attempt") or 1)
    if hourly:
        if tried < MAX_ATTEMPT:
            return False, "the quick retries are not done yet (try %d)" % tried
        if tried >= LAST_ATTEMPT:
            return False, "already tried %d times" % tried
        if age_hours(run, now) > MAX_AGE_HOURS:
            return False, "too old: its packages are deleted after a day"
    elif tried >= MAX_ATTEMPT:
        return False, "already tried %d times, the hourly check goes on" % tried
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


def look(repo, run, later, token, hourly=False):
    """decide() for a run, with its jobs from GitHub."""
    attempt = run.get("run_attempt") or 1
    jobs = api("/repos/%s/actions/runs/%s/attempts/%s/jobs?per_page=100" % (repo, run["id"], attempt), token=token).get("jobs", [])
    newer_done = any(r.get("created_at", "") > run.get("created_at", "") for r in later)
    ok, why = decide(run, jobs, newer_done, hourly)
    print("run %s attempt %s: %s - %s" % (run["id"], attempt, "RETRY" if ok else "leave", why))
    return ok


def main(argv):
    args = [a for a in argv if not a.startswith("--")]
    dry = "--dry-run" in argv
    wait = 0
    if "--wait" in argv:
        wait = int(argv[argv.index("--wait") + 1])
        args = [a for a in args if a != str(wait)]
    if not args and "--latest" not in argv:
        print(__doc__)
        return 2
    repo = os.environ.get("GITHUB_REPOSITORY", "kaleb21-19/amharic_caption")
    token = os.environ.get("GITHUB_TOKEN") or None
    runs = "/repos/%s/actions/workflows/build.yml/runs?branch=main&event=push&per_page=20" % repo
    later = api(runs + "&status=success", token=token).get("workflow_runs", [])
    if "--latest" in argv:                 # the newest release that still waits for its Mac files
        young = [r for r in api(runs, token=token).get("workflow_runs", []) if age_hours(r) <= MAX_AGE_HOURS]
        if any(r.get("status") != "completed" for r in young):
            print("a release run is still going: wait for it")
            return 0
        run_id = next((r["id"] for r in young if look(repo, r, later, token, hourly=True)), None)
        ok = run_id is not None
        print("" if ok else "no release waits for a Mac machine")
    else:
        run_id = args[0]
        ok = look(repo, api("/repos/%s/actions/runs/%s" % (repo, run_id), token=token), later, token)
    if not ok or dry:
        return 0
    if wait:
        time.sleep(wait)                   # give GitHub's Mac machines a moment
    api("/repos/%s/actions/runs/%s/rerun-failed-jobs" % (repo, run_id), method="POST", token=token)
    print("asked GitHub to re-run the failed jobs")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
