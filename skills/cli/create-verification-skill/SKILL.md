---
name: create-verification-skill
description: >-
  Author and self-prove a project-local behavioral verification skill
  (<skills>/verify-<app>/SKILL.md + features/*.md) committed directly inside the
  target project repository as a shared engineering asset.
---

# Create Verification Skill (`<skills>/verify-<app>/`)

Create a reusable, project-local behavioral verification harness skill **committed directly inside the target project repository** so every future `Coder` and fresh-session `Reviewer` verifies real application surfaces consistently instead of improvising ad-hoc probes.

## Target Location Inside the Project Repository

Place the generated skill directly in the project's committed skills folder (never inside `SPECOVO_HOME` or `/tmp`):
- Prefer `.agents/skills/verify-<app>/` when `.agents/skills/` exists or no project skill folder exists yet.
- Use `.claude/skills/verify-<app>/` when the repository already standardizes on `.claude/skills/`.
- Only write inside the target repository when `Code worktree` is writable post-Gate-1 and authorized by the active change plan.

Directory layout:
```text
<skills>/verify-<app>/
  SKILL.md
  features/
    <domain-or-surface>.md
```

## Process

### 1. Evidence-First Reconnaissance

Before writing anything, inspect the repository and active Spec:
1. Read `OVERVIEW.md`, `CONSTITUTION.md`, `specs/**`, package manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`), and existing startup/test scripts.
2. Identify every user- or caller-facing surface (CLI binaries, HTTP/RPC servers, background workers, storage/migration layers, Web/TUI flows) plus required environment variables, seed steps, and external dependencies that cannot run offline.
3. Reuse real entrypoints and scripts — never invent a parallel mock entrypoint that diverges from production startup. If a required local startup secret/prerequisite is genuinely ambiguous and undocumented, pause immediately and output **one** clear blocking question directly in your interactive terminal (so the supervising `Subagent` watching `Herdr` relays it to the thread) rather than guessing destructive defaults.

### 2. Author `<skills>/verify-<app>/SKILL.md` & `features/*.md`

Structure `SKILL.md` around five concrete, copy-paste-runnable stages:
1. **`Launch & Isolate`**:
   - Disposable per-run state directory under `/tmp/<app>-verify-$RUN_ID`.
   - Dynamic or isolated localhost port bound **strictly to `127.0.0.1`** (never `0.0.0.0`).
   - Exact build/start command recording the spawned PID in `/tmp/<app>-verify-$RUN_ID/server.pid`.
2. **`Doctor` (Read-Only Readiness Check)**:
   - Concrete health command verifying the process is alive, listening on the expected `127.0.0.1:<port>`, running the current build, and initialized cleanly before driving traffic.
3. **`Drive` (Surface Index -> `features/*.md`)**:
   - Link each domain capability in `specs/<domain>/<capability>.md` to a focused `features/<domain>.md` recipe showing normal + error path commands and **second-read-path** persistence checks.
4. **`Evidence` (`/tmp` vs. `SPECOVO_PROOF_ARTIFACTS_DIR`)**:
   - Ephemeral scratch logs/probes stay in `/tmp/<app>-verify-$RUN_ID`.
   - Surviving Gate-2 screenshots and I/O captures write strictly to `${SPECOVO_PROOF_ARTIFACTS_DIR:-/tmp/<app>-verify-$RUN_ID/artifacts}` — **never** inside the Git repository.
5. **`Cleanup` & `Unverifiable External Boundaries`**:
   - Kill **only** the specific PID recorded by this run (`kill "$(cat /tmp/<app>-verify-$RUN_ID/server.pid)"`), never `pkill`/`killall` by generic binary name.
   - Explicitly list external boundaries (live third-party SaaS webhooks, production OAuth tenants) that must be reported as `Not verified (<attempted check + unmet prerequisite>)`.

### 3. Mandatory End-to-End Self-Proof

A verification skill that has never been executed is broken:
1. Run the newly written `Launch -> Doctor -> Drive -> Evidence -> Cleanup` flow end-to-end from a clean shell.
2. Fix any missing flag, race condition, port leak, or teardown residue uncovered by the live run.
3. Verify `git status` shows **only** the intended `<skills>/verify-<app>/` files (zero committed logs, screenshots, or temp DBs), and commit as a clean verified checkpoint.
