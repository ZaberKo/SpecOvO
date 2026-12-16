# Independent Two-Axis Verification Briefs

After completing all `tasks.md` slices, launch two parallel fresh-context referee subagents via `invoke_subagent` using **`TypeName: "self"`** (so referees have full search, shell, and browser verification tools). Both referees evaluate the **current live repository state on disk** and report back via `send_message`. Keep their reports separate so passing one axis never masks failing the other.

**Mandatory Non-Mutation & Isolation Rule (include verbatim in BOTH referee prompts)**:
> "You are a black-box/audit referee. Do NOT edit, format, stage, or commit any workspace or repository files. Write any temporary adversarial probe scripts or scratch test data exclusively under `/tmp` and use ephemeral ports, cleaning up background processes before returning so `git status` remains completely untouched."

---

## Referee A: Spec & Adversarial Black-Box Axis (Dynamic Execution Owner)

**Inputs passed to Subagent** (file pointers only — zero implementation narrative):
- `spec/changes/<change-slug>/proposal.md` and `spec/changes/<change-slug>/specs/**`
- Related living specs under `spec/specs/**` (if any)

**Referee A Mandate**:
1. **Prove It Works on Live State**:
   - **When delta files exist under `changes/<slug>/specs/**`**:
     - For every requirement and `WHEN -> THEN` scenario in a **new** capability file, and every `ADDED` or `MODIFIED` requirement/scenario in a **modified** capability delta, run real commands, test suites, CLI invocations, or browser probes and inspect actual output. Any check not backed by an executed run must be marked `NOT VERIFIED`, never assumed passing.
     - For every `REMOVED` requirement (including retired capabilities), read its prior baseline in `spec/specs/**` and **invert the check**: verify the removed behavior is genuinely gone from the running software.
   - **When `proposal.md` declares `Affected Capabilities: None` (pure internal refactor / tooling)**: Verify the stated refactor/tooling outcome works live and run full living-spec/regression suites to prove zero external behavioral change.
2. **Adversarial Probing**: Actively try to break the change with edge-case inputs (empty payloads, duplicate events, unauthorized actors, malformed strings, timeouts/cancellations). Keep ONLY findings proven by an actual failing run and command output; discard speculative nitpicks.
3. **Three-Part Verdict**:
   - **Missing or Broken Behavior**: Quote the spec clause, exact command executed, actual output, and expected output.
   - **Scope Boundaries & Disk Completeness**: Flag behavior that violates `proposal.md` `Out of Scope` or contradicts `specs/**`. Also compare slice commit messages (`git log`), behavioral test assertions, and externally observable code branches against `specs/**`: flag any enforced business rule or bug-fix assertion in code/tests that is missing from `specs/**`. **Do NOT penalize unconstrained UI design, visual layout, or internal structure choices.**
   - **Regression Status**: Confirm existing test suites and touched living specs remain green.

---

## Referee B: Constitution & Engineering Standards Axis (Static & Structural Audit Owner)

*To avoid parallel race conditions on shared build directories, ports, or test databases while Referee A runs dynamic tests, Referee B performs static repository, diff, dependency, and read-only type/lint inspection.*

**Inputs passed to Subagent** (file pointers only):
- [spec/CONSTITUTION.md](../../../../spec/CONSTITUTION.md) and [spec/OVERVIEW.md](../../../../spec/OVERVIEW.md)
- `spec/changes/<change-slug>/proposal.md`, `specs/**`, `tasks.md` (and `grill.md` if present)

**Referee B Mandate**:
1. **Constitution & Workflow Redlines (Hard Violations)**:
   - Confirm `tasks.md` has zero unchecked `- [ ]` items, `proposal.md` `Affected Capabilities` matches `changes/<slug>/specs/**` 1:1, and no `design.md` or stray files exist (only `proposal.md`, `specs/**`, `tasks.md`, and optional `grill.md`). Also confirm `spec/OVERVIEW.md`, `spec/CONSTITUTION.md`, and `spec/specs/**` were not mutated prematurely before `spec-sync`.
   - If `grill.md` exists in `spec/changes/<change-slug>/`, confirm every settled requirement or `[GLOBAL]` decision in `grill.md` was compiled into `specs/**` or `proposal.md` (unless explicitly superseded in `proposal.md`/`specs/**`), so archiving `grill.md` at `spec-sync` never drops user intent.
   - Check dependency manifests and lockfiles: every dependency MUST appear either in `spec/CONSTITUTION.md`'s Dependency Allowlist **or** as an approved entry in `spec/changes/<change-slug>/proposal.md` under `## Global Updates`.
   - Confirm all repository prose, comments, and identifiers follow American English (allowing quoted localized UI/bot copy literals and i18n fixtures where required by product behavior).
   - Check touched modules against `spec/CONSTITUTION.md` and `spec/OVERVIEW.md` overlaid with `proposal.md` `## Global Updates` (architectural redlines, taste rules, and canonical glossary terms / `_Avoid_` list).
2. **Engineering & Test Smell Audit**:
   - Flag tautological assertions, mock drift, or implementation-coupled mocks of internal logic.
   - Flag duplicated logic, shallow pass-through wrappers, or speculative generality (hooks/abstractions not required by the current spec).
   - Separate **Hard Violations** (constitution/workflow breaches or fake tests — must fix before Gate 2) from **Judgment Calls** (non-blocking code smell notes).
