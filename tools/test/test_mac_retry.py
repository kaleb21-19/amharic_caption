"""tools/mac_retry.py: which failed release runs get their Mac jobs re-run."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import mac_retry as M  # noqa: E402

FAILS = []


def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what)
    if not ok:
        FAILS.append(what)


def run(**k):
    r = {"head_branch": "main", "event": "push", "conclusion": "failure", "run_attempt": 1, "head_sha": "abc"}
    r.update(k)
    return r


def job(name, concl="success", runner="GitHub Actions 1"):
    return {"name": name, "conclusion": concl, "runner_name": runner}


ARM = "mac-smoke (macos-15, package-mac-arm64, amharic-captions-mac-arm64.zip)"
ok_jobs = [job("model"), job("test"), job("build-win"), job("publish-ready")]

# the real cases of 2026-12-23 (GitHub: "not acquired by Runner of type hosted")
check(M.decide(run(), ok_jobs + [job("build-x64", "cancelled", "")], False)[0], "the Intel build got no machine: retry")
check(M.decide(run(), ok_jobs + [job("build-ar", "cancelled", None), job("build-x64", "cancelled", "")], False)[0], "both Mac builds got no machine: retry")
check(M.decide(run(), ok_jobs + [job(ARM, "cancelled", "")], False)[0], "the arm64 Mac test got no machine: retry")
# never
check(not M.decide(run(), ok_jobs + [job("build-ar", "failure")], False)[0], "a Mac build that RAN and failed is a real fault: no retry")
check(not M.decide(run(), ok_jobs + [job("build-x64", "cancelled", ""), job("publish-ready", "failure")], False)[0], "another job really failed: no retry")
check(M.decide(run(head_sha="old"), ok_jobs + [job("build-x64", "cancelled", "")], False)[0], "main moved on but no newer release has Mac files yet: still retry (Macs move forward)")
check(not M.decide(run(), ok_jobs + [job("build-x64", "cancelled", "")], True)[0], "a newer release already brought the Mac files: no retry")
check(not M.decide(run(run_attempt=4), ok_jobs + [job("build-x64", "cancelled", "")], False)[0], "after 3 retries: stop")
check(not M.decide(run(head_branch="ci/build-x"), ok_jobs + [job("build-x64", "cancelled", "")], False)[0], "a branch run: never")
check(not M.decide(run(event="workflow_dispatch"), ok_jobs + [job("build-x64", "cancelled", "")], False)[0], "not a push: never")
check(not M.decide(run(conclusion="success"), ok_jobs, False)[0], "a good run: nothing to do")
check(not M.decide(run(), ok_jobs + [job("build-winx", "cancelled", "")], False)[0], "a non-Mac job without a machine: not ours")

# 2026-12-27: the hourly check goes on where the quick retries stop
import datetime  # noqa: E402
NOW = datetime.datetime(2026, 12, 27, 18, 23, tzinfo=datetime.timezone.utc)
starved = ok_jobs + [job("build-ar", "cancelled", "")]


def hourly(jobs=starved, newer=False, **k):
    r = {"run_attempt": 4, "created_at": "2026-12-27T13:25:00Z"}
    r.update(k)
    return M.decide(run(**r), jobs, newer, True, NOW)[0]


check(hourly(), "hourly: the quick retries are used up (1.95.140): try again")
check(hourly(run_attempt=20), "hourly: ... and again")
check(not hourly(run_attempt=3), "hourly: the quick retries are still at it: leave it to them")
check(not hourly(run_attempt=M.LAST_ATTEMPT), "hourly: it ends some time")
check(hourly(created_at="2026-12-26T21:00:00Z") and not hourly(created_at="2026-12-26T19:00:00Z"), "hourly: only while the packages still exist (one day)")
check(not hourly(newer=True), "hourly: a newer release already brought the Mac files: stop")
check(not hourly(jobs=ok_jobs + [job("build-ar", "failure")]), "hourly: a Mac build that ran and failed is a real fault")

# --latest, with GitHub played: what is asked, and which run is started again
NEW = datetime.datetime.now(datetime.timezone.utc)
ago = lambda h: (NEW - datetime.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%SZ")


def latest(runs, *flags):
    asked = []

    def api(path, method="GET", token=None):
        if method == "POST":
            asked.append(path.split("/runs/")[1])
            return {}
        if "/attempts/" in path:
            return {"jobs": starved}
        return {"workflow_runs": [r for r in runs if "status=success" not in path or r["conclusion"] == "success"]}
    was, M.api = M.api, api
    try:
        M.main(["--latest"] + list(flags))
    finally:
        M.api = was
    return asked


one = lambda i, h, **k: run(**dict({"id": i, "status": "completed", "run_attempt": 4, "created_at": ago(h)}, **k))
check(latest([one(9, 2), one(8, 5)]) == ["9/rerun-failed-jobs"], "--latest: the newest waiting release, once")
check(latest([one(9, 2), one(8, 5)], "--dry-run") == [], "--latest --dry-run: starts nothing")
check(latest([one(9, 1, status="queued", conclusion=None), one(8, 5)]) == [], "--latest: a release run is still going: wait for it")
check(latest([one(9, 1, conclusion="success"), one(8, 5)]) == [], "--latest: the newer release has its Mac files: nothing to do")
check(latest([one(9, 30)]) == [], "--latest: too old")

print("ALL PASS" if not FAILS else "FAILURES: %d" % len(FAILS))
sys.exit(1 if FAILS else 0)
