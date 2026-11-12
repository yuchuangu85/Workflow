# Jira Reader Verification

Date: 2026-11-12 (Asia/Shanghai).

## Scope

Repair the configured Jira downloader's JSON entry point. Preserve the positional CLI,
the existing source worktree changes, and all Jira write-stage confirmation gates.
The controlled JSON path reuses the bounded adapter from repository history, inside
the existing `skills/jira-log-downloader/scripts/jira_log_downloader.py` entry point.

## Executed Checks

- Before the fix, the download regression suite reproduced missing `download_jira`
  and argparse exit code 2 for the host's JSON request.
- `python -B -X utf8 test/download.test.py`: 25 tests, 23 passed, 2 skipped.
- `python -B -X utf8 test/jira-log-downloader.test.py`: 35 tests, 34 passed, 1 skipped.
- `node --test test/download-entry.test.mjs`: 5 tests passed.
- The download-specific routing assertions passed; the full routing file has 15 passed
  and 3 unrelated pre-existing failures.
- The three skips require Windows symbolic-link privileges unavailable to this account.
- Python AST syntax checks passed for the downloader and its download regression suite.
- `node --check src/skills.mjs` and `node --check bin/jira-agent.mjs` passed.
- Full `node test/run.mjs`: 57 tests, 51 passed, 3 skipped, 3 unrelated pre-existing failures.
  The failures are the existing bugfix signature assertion, the existing Node-script
  inventory assertion, and the existing generic commit-template assertion.
- `git diff --check`: passed.
- `npm run lint`: blocked by the installed npm 12.2.1 / Node 20.16.0 mismatch.
  The project requires Node 22.5 or later. No dependency or runtime installation was performed.

## Live Readback

A read-only HTTPS request returned HTTP 200 for `LAUNCHER-2507` before code changes.
The issue is the 2022 Demo mode grid-reset / disappearing clock-widget defect,
not `LAUNCHER-25072`. Jira reported it closed, last updated on 2022-09-28;
its final comment records validation on the historical release.

After the fix, the actual configured `SkillRunner.call("download", ...)` subprocess
successfully returned the issue title and description and downloaded its log attachment.
The host registered and re-verified the attachment hash:

- Attachment ID: `879695`.
- Bytes: `3473822`.
- SHA-256: `abed184ea3b0ae78a870d45f3a1ac0113864f9e4ece13e06e61804c4ca817062`.
- Local receipt: `D:/download/LAUNCHER-2507/2026-11-12T02-34-36-583Z-download-smoke/verification.json`.
- The same run's `stages/001-download.json` contains the actual adapter response.
- Two HTML screenshot links use a different Jira domain and remain explicitly unavailable.

This proves the ticket/download stage, not full issue analysis or device reproduction.
The repaired mode did not disable TLS verification, follow redirects, extract archives,
post comments, transition Jira, install an APK, commit, or push.

## Remaining Gaps

- Full analysis is still gated on all required evidence and the relevant analysis adapters.
- No Demo mode reset was performed on the connected device; historical Jira closure
  does not prove the issue absent from the currently installed Launcher.
- Lint and supported-runtime certification remain separate from the executed syntax,
  offline regression, and live download-stage checks.
