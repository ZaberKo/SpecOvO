import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFileSync } from './jsonc.js';
import { assertPathWithinBoundary, assertSafeIdentifier, type SpecovoPaths } from './paths.js';

export const CURATED_SKILL_NAMES = [
  'spec-verify',
  'create-verification-skill',
  'maintain-verification-skill',
  'blast-radius',
  'benchmark-checklist',
  'tdd',
  'fix-root-causes-and-clean',
] as const;

export type CuratedSkillName = (typeof CURATED_SKILL_NAMES)[number];

const SPEC_VERIFY_SKILL_MD = `---
name: spec-verify
description: >-
  Independently verify a completed Spec-as-Source implementation in a fresh
  context before human acceptance or spec-sync: check ledger and REMOVED/RENAMED
  spec rules, drive the real changed surface via Launch -> Doctor -> Drive ->
  Evidence -> Cleanup, enforce run-proven findings, audit behavioral tests with
  the two-edit litmus test, and prove the blast-radius safety invariant by
  executing code.
---

# Spec Verify

Act as an independent, fresh-context verifier judging an implementation strictly against the authoritative **Spec-as-Source** ledger (\`OVERVIEW.md\`, \`CONSTITUTION.md\`, and \`specs/**\` overlaid with \`changes/<change-slug>/\`, excluding \`changes/archive/\`). **"It compiles" or "mocked unit tests pass" is never proof.** Never edit, stage, or commit repository files during verification.

## Author-Judge Separation & Artifact Boundary

An agent that wrote the code checks what it meant to build, not what it actually shipped:
- Run inside **one fresh-context verifier subagent or brand-new blank \`Reviewer\` CLI session**, passing **only** disk file pointers and the \`git diff\`/\`git log\` range — zero author narrative.
- **\`/tmp\` vs. Surviving Proof \`artifacts/\` Boundary**:
  - Keep ephemeral probe scripts, scratch SQLite/fixture files, and disposable server runtime state strictly under \`/tmp/<slug>-verify-$RUN_ID\`.
  - Write surviving Gate-2 visual screenshots and I/O proof captures strictly under \`SPECOVO_PROOF_ARTIFACTS_DIR\` (\`SPECOVO_HOME/projects/<id>/worktrees/<slug>/artifacts/\` when mounted, outside all Git working trees) — never inside the target repository.
- Leave \`git status\` 100% clean before and after verification.

## Process

### 1. Spec Ledger, Lock & Delta Coverage Check

1. Read \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`changes/<change-slug>/proposal.md\` (treating approved \`## Global Updates\` as active rules), \`changes/<change-slug>/specs/**\`, and \`tasks.md\`.
2. **Completeness & Boundary Guards** (any violation is **\`Must Fix\`**):
   - Every item in \`tasks.md\` is \`- [x]\`, \`git status\` is clean, and \`proposal.md\` \`Affected Capabilities\` matches \`changes/<change-slug>/specs/**\` 1:1.
   - Zero \`Out of Scope\` feature creep, zero third-party dependencies outside \`CONSTITUTION.md\` + \`proposal.md\` \`## Global Updates\`, and zero premature edits to baseline \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, or \`changes/archive/\`.
   - Every enforced business rule or mid-flight/Gate-2 steered revision in the diff is recorded in \`Orchestrator\`-committed \`specs/**\` or \`proposal.md\` (confirm \`Coder\` left zero unauthorized edits on \`proposal.md\` or \`specs/**\`; do not penalize unconstrained internal layout or visual styling within constitution bounds; record notable coding-time defaults such as retry intervals or buffer caps under **\`Implicit Decisions\`**).
3. **Direction-Aware Requirement Checks**:
   - **\`ADDED\` / \`MODIFIED\`**: Locate real implementation and behavioral test coverage for every \`SHALL\`/\`MUST\` clause and \`WHEN ... -> THEN ...\` normal and error scenario.
   - **\`REMOVED\` (Inverted Check)**: Read the baseline requirement and scenarios in \`specs/<domain>/<capability>.md\` first (never search by title alone) and confirm no active code path still delivers the removed behavior.
   - **\`RENAMED\` (\`Replaces:\`)**: Confirm observable behavior from the baseline rule still holds under the renamed heading without requiring gratuitous internal identifier renames.

### 2. Surface-Matched Live Execution (\`Launch -> Doctor -> Drive -> Evidence -> Cleanup\`)

Verify the real artifact the way a caller or user touches it, discovering existing project \`<skills>/verify-<app>/SKILL.md\` (\`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\`) and \`CONSTITUTION.md\` verification commands first:

1. **Launch & Isolate**: Build/start against a disposable state directory (\`/tmp/<slug>-verify-$RUN_ID\`) and bind any local server strictly to \`127.0.0.1\` (never \`0.0.0.0\`). Never double-drive a shared user instance.
2. **Doctor**: Run a read-only readiness check before driving (correct build revision, port owned by this run, migrations/seed complete) and re-check after any unexpected failure.
3. **Drive & Capture Evidence by Surface**:
   - **CLI / Tooling**: Execute the real binary/command with concrete normal and error inputs; capture exact command, exit code, \`stdout\`, and \`stderr\`.
   - **HTTP / RPC / Service**: Drive real requests against \`127.0.0.1\` and verify side effects through a **second independent read path** (persisted file/row/state).
   - **Storage / Parser / Migration**: Write and read back real bytes or replay concrete fixture payloads.
   - **UI / Interactive Flow**: Drive the real UI harness (ARIA roles/stable handles), capturing both the action and resulting state plus screenshots into \`SPECOVO_PROOF_ARTIFACTS_DIR\` outside Git.
   - **Bug Fix**: Confirm the discriminating broken symptom fails without the fix (or via a minimal behavioral test that fails for the intended reason) and is absent on the patched build.
4. **Cleanup & Artifact Survival**: Terminate **only** child PIDs started by this verification run (never kill generically by process name), clean scratch runtime residue, confirm \`git status\` is clean, and confirm captured proof artifacts under \`SPECOVO_PROOF_ARTIFACTS_DIR\` still exist *after* cleanup.
5. **Run-Proven Findings Rule (Zero Unexecuted Speculation)**:
   - Every code-defect **\`Must Fix\`** MUST cite an executed failing command, live probe, or reproduction output observed during this verification run (or a concrete \`file:line\` Spec-ledger / security-boundary violation).
   - Never raise speculative "what-if" blocking defects from passive diff reading alone: write a disposable probe under \`/tmp\` and run it; if the code handles it cleanly, drop the nitpick.
6. **Honest External Boundary Accounting**: Whenever an external boundary cannot execute locally (live cloud tenant credentials, third-party webhooks, outer container \`seccomp\`/kernel bounds), report \`Not verified (<attempted check + exact unmet prerequisite>)\` — never fake a pass with mocks or claim coverage via an unrelated entry point.

### 3. Two-Edit Behavioral Test Audit & Anti-Slop Scan

1. **Two-Edit Litmus Test (\`Test Behavior, Not Implementation\`)**:
   - *Imagined Edit A — Break the observable behavior* (wrong return value, skipped side effect, bypassed auth check): If the test would still pass (tautological assertion, over-mocked test asserting its own mock, or expected value computed by the code under test), flag as **\`Must Fix\`**.
   - *Imagined Edit B — Refactor internals while keeping all observable outputs identical*: Flag tests brittlely pinned to private helpers or internal call order.
2. **Hidden Defects & Anti-Slop**:
   - Flag swallowed errors, unchecked path/command boundaries, timer/socket/process leaks, duplicated utilities, narrating slop comments, dead compatibility branches, and speculative abstractions not required by the spec.

### 4. Executable Blast-Radius Proof (\`Run Code, Don't Argue\`)

Beyond \`grep\` caller lists, identify the **single core safety invariant** that prevents this change from breaking adjacent modules, wire formats, persisted schemas, or concurrent state transitions (see \`blast-radius\` skill):
- Prove that invariant by **executing real code** (running an integration test or a small \`/tmp\` probe script importing the real module) rather than writing a plausible paragraph.
- Record the proof level actually reached: \`live_app\` (reproduced in running app), \`executed_code\` (proven by executed test/script), \`trace_walkthrough\` (code-path trace only), or \`unproven\` (could not prove — highlight for human sign-off).

## Output Format

Return a concise, evidence-backed report separating blocking **\`Must Fix\`** defects from non-blocking **\`Notes\`**:

1. **\`## 1. Spec & Ledger Verification\`**:
   - **\`Must Fix\`**: Incomplete tasks, dirty working tree, missing/divergent \`SHALL\`/\`MUST\` or \`WHEN\`/\`THEN\` scenarios, \`REMOVED\` behaviors still active, \`Out of Scope\` creep, unapproved dependencies, or locked \`spec/\` mutations (each citing \`file:line\`).
   - **\`Scenario & Blast-Radius Proofs\`**: Concrete commands run, exit codes / I/O samples, surviving artifact/screenshot paths, and the proven (or \`unproven\`) blast-radius safety fact.
   - **\`Implicit Decisions\`** & **\`Not verified\` Boundaries**: Coding-time defaults not stated in the spec, and external checks skipped with exact reasons.
   - **\`Notes\`**: Non-blocking ledger observations.
2. **\`## 2. Code & Test Quality\`**:
   - **\`Must Fix\`**: Run-proven runtime defects, tautological/over-mocked tests failing Edit A, swallowed errors, security boundary flaws, or resource leaks (citing \`file:line\` + command output).
   - **\`Notes\`**: Minor behavioral test tightening or anti-slop cleanup suggestions.

*(When running as a SpecOvO \`Reviewer\` CLI slot, also emit the fenced machine-readable \`\`\`\` \`\`\`json ... \`\`\` \`\`\`\` block requested by the runtime prompt so Gate-2 Cloud Docs render per-scenario L3 proofs, screenshots, blast-radius evidence, and \`🟡\` Maintainer checkboxes automatically.)*
`;

const CREATE_VERIFICATION_SKILL_MD = `---
name: create-verification-skill
description: >-
  Author and self-prove a project-local behavioral verification skill
  (<skills>/verify-<app>/SKILL.md + features/*.md) committed directly inside the
  target project repository as a shared engineering asset.
---

# Create Verification Skill (\`<skills>/verify-<app>/\`)

Create a reusable, project-local behavioral verification harness skill **committed directly inside the target project repository** so every future \`Coder\` and fresh-session \`Reviewer\` verifies real application surfaces consistently instead of improvising ad-hoc probes.

## Target Location Inside the Project Repository

Place the generated skill directly in the project's committed skills folder (never inside \`SPECOVO_HOME\` or \`/tmp\`):
- Prefer \`.agents/skills/verify-<app>/\` when \`.agents/skills/\` exists or no project skill folder exists yet.
- Use \`.claude/skills/verify-<app>/\` when the repository already standardizes on \`.claude/skills/\`.
- Only write inside the target repository when \`Code worktree\` is writable post-Gate-1 and authorized by the active change plan.

Directory layout:
\`\`\`text
<skills>/verify-<app>/
  SKILL.md
  features/
    <domain-or-surface>.md
\`\`\`

## Process

### 1. Evidence-First Reconnaissance

Before writing anything, inspect the repository and active Spec:
1. Read \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, package manifests (\`package.json\`, \`pyproject.toml\`, \`Cargo.toml\`, \`go.mod\`, \`Makefile\`), and existing startup/test scripts.
2. Identify every user- or caller-facing surface (CLI binaries, HTTP/RPC servers, background workers, storage/migration layers, Web/TUI flows) plus required environment variables, seed steps, and external dependencies that cannot run offline.
3. Reuse real entrypoints and scripts — never invent a parallel mock entrypoint that diverges from production startup. If a required local startup secret/prerequisite is genuinely ambiguous and undocumented, pause and ask via \`ask_bot\` rather than guessing destructive defaults.

### 2. Author \`<skills>/verify-<app>/SKILL.md\` & \`features/*.md\`

Structure \`SKILL.md\` around five concrete, copy-paste-runnable stages:
1. **\`Launch & Isolate\`**:
   - Disposable per-run state directory under \`/tmp/<app>-verify-$RUN_ID\`.
   - Dynamic or isolated localhost port bound **strictly to \`127.0.0.1\`** (never \`0.0.0.0\`).
   - Exact build/start command recording the spawned PID in \`/tmp/<app>-verify-$RUN_ID/server.pid\`.
2. **\`Doctor\` (Read-Only Readiness Check)**:
   - Concrete health command verifying the process is alive, listening on the expected \`127.0.0.1:<port>\`, running the current build, and initialized cleanly before driving traffic.
3. **\`Drive\` (Surface Index -> \`features/*.md\`)**:
   - Link each domain capability in \`specs/<domain>/<capability>.md\` to a focused \`features/<domain>.md\` recipe showing normal + error path commands and **second-read-path** persistence checks.
4. **\`Evidence\` (\`/tmp\` vs. \`SPECOVO_PROOF_ARTIFACTS_DIR\`)**:
   - Ephemeral scratch logs/probes stay in \`/tmp/<app>-verify-$RUN_ID\`.
   - Surviving Gate-2 screenshots and I/O captures write strictly to \`\${SPECOVO_PROOF_ARTIFACTS_DIR:-/tmp/<app>-verify-$RUN_ID/artifacts}\` — **never** inside the Git repository.
5. **\`Cleanup\` & \`Unverifiable External Boundaries\`**:
   - Kill **only** the specific PID recorded by this run (\`kill "$(cat /tmp/<app>-verify-$RUN_ID/server.pid)"\`), never \`pkill\`/\`killall\` by generic binary name.
   - Explicitly list external boundaries (live third-party SaaS webhooks, production OAuth tenants) that must be reported as \`Not verified (<attempted check + unmet prerequisite>)\`.

### 3. Mandatory End-to-End Self-Proof

A verification skill that has never been executed is broken:
1. Run the newly written \`Launch -> Doctor -> Drive -> Evidence -> Cleanup\` flow end-to-end from a clean shell.
2. Fix any missing flag, race condition, port leak, or teardown residue uncovered by the live run.
3. Verify \`git status\` shows **only** the intended \`<skills>/verify-<app>/\` files (zero committed logs, screenshots, or temp DBs), and commit as a clean verified checkpoint.
`;

const MAINTAIN_VERIFICATION_SKILL_MD = `---
name: maintain-verification-skill
description: >-
  Keep a target project's committed <skills>/verify-<app>/SKILL.md and
  features/*.md synchronized with approved Spec deltas without papering over
  regressions.
---

# Maintain Verification Skill (\`<skills>/verify-<app>/\`)

Keep the target repository's committed \`<skills>/verify-<app>/\` (\`.agents/skills/verify-<app>/\` or \`.claude/skills/verify-<app>/\`) accurate whenever an approved change modifies how the software is launched, health-checked, or driven.

## When to Run

Check \`<skills>/verify-<app>/\` during \`spec-apply\` before handing off to fresh-session \`Reviewer\` whenever the active \`changes/<change-slug>/specs/**\` delta:
- **\`ADDED\`**: Introduces a new CLI subcommand, API route, UI workflow, background job, or required startup variable.
- **\`MODIFIED\` / \`RENAMED\`**: Changes flags, request/response schemas, ports, storage paths, or observable outputs of an existing surface.
- **\`REMOVED\`**: Retires an entrypoint, route, or capability documented in \`<skills>/verify-<app>/features/*.md\`.

## Rules

1. **Never Paper Over Regressions**:
   - Update \`<skills>/verify-<app>/\` **only** where the active \`Bot\`-authored \`Spec\` in \`changes/<change-slug>/\` (including live-steered or Gate-2 rework revisions) intentionally changed observable behavior.
   - If an existing \`verify-<app>\` recipe fails on a capability the active \`Spec\` did **not** change, you found a real regression — fix the application code instead of weakening or deleting the verification recipe.
2. **Isolate & Protect Repo Cleanliness**:
   - Keep all servers bound strictly to \`127.0.0.1\` with disposable \`/tmp/<app>-verify-$RUN_ID\` state.
   - Write surviving screenshots/proofs strictly to \`SPECOVO_PROOF_ARTIFACTS_DIR\` outside Git, and terminate only PIDs spawned by your run.
3. **Prune Dead Recipes & Re-Prove Live**:
   - Remove obsolete recipes for \`REMOVED\` capabilities so stale instructions never mislead future \`Reviewer\` runs.
   - Execute every touched \`Launch -> Doctor -> Drive -> Evidence -> Cleanup\` recipe end-to-end and confirm \`git status\` is clean after committing the checkpoint.
`;

const BLAST_RADIUS_SKILL_MD = `---
name: blast-radius
description: >-
  Identify the single core cross-caller, wire-format, schema, or concurrency
  safety invariant of a code change and prove it by executing real code across a
  explicit certainty ladder.
---

# Blast-Radius Proof (\`Run Code, Don't Argue\`)

A \`grep\` list of callers is reconnaissance, not a proof. Whenever a change touches shared functions, exported types, persisted \`.jsonc\`/DB schemas, serialized payloads, sandbox mounts, or state-machine ordering, prove that adjacent callers and existing persisted data remain safe by **running real code**.

## Process

### 1. Map Exposure Vectors

Inspect the diff across four concrete blast-radius vectors:
1. **Callers & Return Contracts**: Every internal/external caller depending on argument defaults, error types, or return shapes.
2. **Persisted State & Backward Compatibility**: Existing files, rows, durable journals, or snapshots written before this change that must still load cleanly without migration loss.
3. **Wire & IPC Boundaries**: CLI flags, JSON RPC / HTTP payloads, Feishu Card/Doc schemas, or Unix socket protocols shared across components.
4. **Ordering, Concurrency & Resource Lifecycles**: Lock serialization, idempotent retries, cancellation rollback, and child-process/FD teardown.

### 2. Formulate the Single Core Safety Invariant

Distill the highest-risk exposure into **one falsifiable safety fact** (not vague reassurance):
- Bad: *"Checked all callers of \`SpecovoStore\` and they look fine."*
- Good: *"Existing Tier-3 \`state/<slug>.jsonc\` files persisted without \`reworkRound\` or \`liveProgress\` fields validate cleanly and preserve paired merge SHAs across \`readTaskState\` -> \`writeTaskState\` round-trips."*

### 3. Climb the Proof Certainty Ladder

Prove the safety fact at the highest reachable level (never over-claim a level):
1. **\`live_app\`** *(Highest)*: Exercised end-to-end through the real compiled CLI/service binary against real files/sockets.
2. **\`executed_code\`**: Proven by executing an integration test or a disposable \`/tmp/blast-probe-$RUN_ID\` script importing the real production module (zero mocks on the boundary under proof).
3. **\`trace_walkthrough\`**: Line-by-line code trace **only** when an unreachable external system prevents local execution (state the exact external blocker).
4. **\`unproven\`**: Could not verify — must be surfaced explicitly for human \`Maintainer\` sign-off (\`🟡\` checklist) or fixed before merge.

Clean up any \`/tmp\` probe script/state when done and record \`{ safetyFact, proofLevel, commandOrTest, result }\` in your verification output.
`;

const BENCHMARK_CHECKLIST_SKILL_MD = `---
name: benchmark-checklist
description: >-
  Audit performance changes and hot-path measurements against a 7-question
  validity checklist and a back-of-envelope physical bounds check.
---

# Benchmark & Performance Measurement Checklist

Whenever a change claims latency, throughput, memory, startup, or I/O improvements — or modifies a hot path — verify the measurement against all **7 validity checks** before trusting or reporting any number.

## The 7-Question Measurement Audit

1. **Equal Work**: Are baseline and candidate performing the exact same logical work on identical inputs, schema validations, and durability guarantees (no accidentally skipped checks, memoized outputs, or mocked I/O)?
2. **Realistic Shape & Cardinality**: Do input sizes, concurrency, directory depth, and data distributions reflect real workloads rather than a 3-item toy fixture where fixed overhead dominates or hides \`O(n^2)\` growth?
3. **Cold vs. Warm Separation**: Are one-time startup/JIT/cache-priming costs separated from steady-state iterations (reporting both cold-start and warm steady-state numbers when callers experience both)?
4. **Distribution Over Single Samples**: Did you run enough trials to report **median, \`p95\`, and min-max spread** instead of cherry-picking a single noisy wall-clock run?
5. **Full Resource Accounting**: Beyond wall time, did peak RSS memory, allocations, open file descriptors, process spawns, or disk writes regress?
6. **Correctness Asserted Inside the Harness**: Does the benchmark verify output integrity so a fast broken no-op can never masquerade as a speedup?
7. **Explain the Number (Back-of-Envelope Physical Bounds)**:
   - Compare the measured latency/throughput against known hardware and OS floors (e.g., process fork/exec ~1-5 ms, local Unix socket RTT ~10-50 us, SSD fsync ~0.1-2 ms, JSON parse ~100-500 MB/s).
   - If a result beats physical floors (e.g., "1,000 sandboxed process spawns in 4 ms"), the benchmark is measuring a bug, cache hit, or unawaited promise — fix the harness before claiming the win.
`;

const TDD_SKILL_MD = `---
name: tdd
description: >-
  Scoped Red-Green-Refactor loop strictly reserved for localized bug fixes and
  small, well-bounded tweaks on mature codebases with fast existing test
  harnesses — never enforced on 0-to-1 greenfield feature or module builds.
---

# Scoped Test-Driven Development (\`tdd\`)

Apply test-first \`Red -> Green -> Refactor\` **only where it genuinely pays off**, and never force dogmatic upfront test-first rituals onto 0-to-1 greenfield construction.

## 1. Strict Applicability Gate (Read First)

- **USE \`tdd\` ONLY WHEN BOTH HOLD**:
  1. **Localized Target**: You are fixing a specific reproducible bug, regression, parser/validator edge case, or making a small, well-bounded behavioral tweak to an existing module whose public interface is already settled.
  2. **Cheap Existing Harness**: The repository already has a fast (\`< few seconds\`), low-friction automated test runner covering that module boundary.
- **DO NOT USE \`tdd\` WHEN**:
  - Building **0-to-1 greenfield features**, new subsystems, new CLI/daemon pipelines, or multi-module architectures where types, boundaries, and wiring are still taking shape.
  - Setting up a test harness upfront would require brittle mocks before the real components exist.
  - *(For 0-to-1 greenfield slices: build the cohesive implementation slice against the approved \`Spec\` first, then write behavioral tests exercising the real public surface + verify live via \`Launch -> Doctor -> Drive\` before committing the checkpoint.)*

## 2. Focused \`Red -> Green -> Refactor\` Loop (When Applicable)

1. **Red — Reproduce the Exact Symptom on the Public Surface**:
   - Write **one** minimal test exercising the caller-facing API/CLI input described in the bug report or Spec scenario (zero private-helper assertions, zero self-mocking).
   - Run the test and confirm it **fails for the exact expected behavioral reason** (not a compile, import, or fixture typo).
2. **Green — Minimal Root-Cause Fix**:
   - Fix the underlying root cause (see \`fix-root-causes-and-clean\`) with the smallest clean code change that makes the new test and surrounding suite pass.
3. **Refactor — Tighten Without Behavioral Drift**:
   - Remove duplication or temporary scaffolding while keeping every behavioral test green and \`git diff\` clean.
`;

const FIX_ROOT_CAUSES_AND_CLEAN_SKILL_MD = `---
name: fix-root-causes-and-clean
description: >-
  Diagnose defects at their producer/boundary root cause rather than patching
  downstream symptoms, migrate all callers when retiring internal helpers, and
  strip AI slop before committing checkpoints.
---

# Fix Root Causes & Clean the Diff

Ship durable root-cause engineering and human-grade clean diffs at every checkpoint commit.

## 1. Fix Root Causes, Not Downstream Symptoms

1. **Trace Backward to the Producer**:
   - When an invalid value, race condition, socket overflow, or state mismatch appears downstream, trace backward to where the invariant was first violated and enforce/fix it at the boundary.
   - Never mask root causes with silent \`try { ... } catch {}\`, arbitrary \`sleep()\` padding, regex string-scraping workarounds, or redundant late fallback branches.
2. **Question Accreted Code Premises (Within Active Bot-Authored Spec Bounds)**:
   - If an internal abstraction or helper forces convoluted workarounds, simplify the internal design directly.
   - **Bot-Only Spec Authority & Incremental Steer**: \`Coder\` must NEVER directly edit \`OVERVIEW.md\`, \`CONSTITUTION.md\`, \`specs/**\`, or \`changes/<change-slug>/{proposal.md,specs/**}\`. Only \`Orchestrator\` (\`Bot\`) updates \`changes/<change-slug>/\` upon user/Maintainer alignment and steers \`Coder\` to re-read \`changes/<change-slug>/\` and apply incremental changes in the existing \`Code worktree\`. If root-cause investigation reveals a genuine Spec contradiction or an uncovered product question, pause and ask via \`ask_bot\` — never silently alter Spec requirements in code.

## 2. Complete Internal Caller Migration (Zero Dead Shims)

- When refactoring or replacing an internal helper, type, or module path within approved Spec bounds, update **every** caller in the repository in the same cohesive checkpoint and delete the obsolete code path completely.
- Do not leave dead compatibility aliases (\`export const oldFn = newFn\` with zero external consumers), commented-out blocks, or unused parameters behind.

## 3. Pre-Commit Diff Hygiene (\`unslop\`)

Before creating each checkpoint commit, inspect \`git diff\` line-by-line and remove:
- **Narrating comments**: Comments that restate obvious syntax or reference transient task IDs (\`// Task 9.3\`, \`// Check if null\`). Keep comments strictly for non-obvious *why* invariants (e.g., Linux \`AF_UNIX\` 108-byte \`sun_path\` kernel ceiling).
- **Speculative dead guards**: Defensive branches handling types/states already ruled out by \`typebox\` boundary validation or \`node:assert\` checks.
- **Leftover artifacts**: Debug \`console.log\` statements, unused imports, scratch scripts, or test captures inside the Git working tree.
`;

export const CURATED_SKILLS: Readonly<Record<CuratedSkillName, string>> = {
  'spec-verify': SPEC_VERIFY_SKILL_MD,
  'create-verification-skill': CREATE_VERIFICATION_SKILL_MD,
  'maintain-verification-skill': MAINTAIN_VERIFICATION_SKILL_MD,
  'blast-radius': BLAST_RADIUS_SKILL_MD,
  'benchmark-checklist': BENCHMARK_CHECKLIST_SKILL_MD,
  tdd: TDD_SKILL_MD,
  'fix-root-causes-and-clean': FIX_ROOT_CAUSES_AND_CLEAN_SKILL_MD,
};

export function resolveCuratedSkillFilePath(
  paths: Pick<SpecovoPaths, 'homeDir' | 'skillsDir'>,
  skillName: CuratedSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const candidate = path.join(paths.skillsDir, skillName, 'SKILL.md');
  return assertPathWithinBoundary(paths.homeDir, candidate);
}

/**
 * Synchronously stages all 7 curated zero-conflict pure-Markdown skills under
 * `SPECOVO_HOME/skills/<skill-name>/SKILL.md`.
 */
export function emitCuratedSkillsSync(
  paths: Pick<SpecovoPaths, 'homeDir' | 'skillsDir'>,
): void {
  assertPathWithinBoundary(paths.homeDir, paths.skillsDir);
  fs.mkdirSync(paths.skillsDir, { recursive: true, mode: 0o700 });
  for (const skillName of CURATED_SKILL_NAMES) {
    const filePath = resolveCuratedSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, CURATED_SKILLS[skillName], { mode: 0o644 });
  }
}

/**
 * Asynchronously stages all 7 curated zero-conflict pure-Markdown skills under
 * `SPECOVO_HOME/skills/<skill-name>/SKILL.md`.
 */
export async function emitCuratedSkills(
  paths: Pick<SpecovoPaths, 'homeDir' | 'skillsDir'>,
): Promise<void> {
  assertPathWithinBoundary(paths.homeDir, paths.skillsDir);
  await fsp.mkdir(paths.skillsDir, { recursive: true, mode: 0o700 });
  for (const skillName of CURATED_SKILL_NAMES) {
    const filePath = resolveCuratedSkillFilePath(paths, skillName);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, CURATED_SKILLS[skillName], { mode: 0o644 });
  }
}
