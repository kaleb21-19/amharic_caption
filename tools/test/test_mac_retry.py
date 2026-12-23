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

print("ALL PASS" if not FAILS else "FAILURES: %d" % len(FAILS))
sys.exit(1 if FAILS else 0)
