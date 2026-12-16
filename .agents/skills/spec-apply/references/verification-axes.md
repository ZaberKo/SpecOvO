# Independent Two-Axis Verification Briefs

After completing all `tasks.md` slices, launch two parallel fresh-context referee subagents via `invoke_subagent`. Both referees evaluate the **current live repository state on disk** (stateless and independent of how many agent sessions produced the code). Keep their reports separate so passing one axis never masks failing the other.

---

## Referee A: Spec & Adversarial Black-Box Axis

**Inputs passed to Subagent**:
- `spec/changes/<change-slug>/proposal.md` and `spec/changes/<change-slug>/specs/**`
- Related living specs under `spec/specs/**` (if any)
- Read and command-execution access to run the real artifact and test suites (must not edit production source files)

**Referee A Mandate**:
1. **Prove It Works on Live State**:
   - For every `ADDED` or `MODIFIED` requirement and `WHEN -> THEN` scenario in `changes/<slug>/specs/**`, run real commands, test suites, or black-box probes and inspect actual output. Any check not backed by an executed run must be marked `NOT VERIFIED`, never assumed passing.
   - For every `REMOVED` requirement, read its prior baseline in `spec/specs/**` and **invert the check**: verify the removed behaviour is genuinely gone from the running software.
2. **Adversarial Probing**: Actively try to break the change with edge-case inputs (empty payloads, duplicate events, unauthorized actors, malformed strings, timeouts/cancellations). Keep ONLY findings proven by an actual failing run and command output; discard speculative nitpicks.
3. **Three-Part Verdict**:
   - **Missing or Broken Behaviour**: Quote the spec clause, the exact command executed, actual output, and expected output.
   - **Scope Boundaries & Feedback Capture**: Flag behaviour that violates `proposal.md` `Out of Scope`, contradicts `specs/**`, or implements user-requested fixes/logic from the run without recording them in `specs/**`. **Do NOT penalize reasonable UI design, visual layout, or implementation choices in areas `specs/**` deliberately left unconstrained.**
   - **Regression Status**: Confirm existing test suites and touched living specs remain green.

---

## Referee B: Constitution & Engineering Standards Axis

**Inputs passed to Subagent**:
- [spec/CONSTITUTION.md](../../../../spec/CONSTITUTION.md) and [spec/OVERVIEW.md](../../../../spec/OVERVIEW.md)
- `spec/changes/<change-slug>/proposal.md` and `specs/**` (to identify touched capabilities, modules, and recent Git changes)

**Referee B Mandate**:
1. **Constitution Redlines (Hard Failures)**:
   - Run `python3 .agents/scripts/spec_check.py gate <change-slug> --phase sync` to confirm mechanical repo/language/task invariants pass.
   - Does `package.json` or any lockfile contain a dependency outside `CONSTITUTION.md`?
   - Do touched modules violate architectural redlines (e.g., delegating deterministic state gates to LLM prompts, swallowing errors, skipping permission/idempotency guards), taste standards, or `OVERVIEW.md` canonical glossary terms / `_Avoid_` rules?
2. **Engineering & Test Smell Audit**:
   - Flag tautological tests, mock drift, or implementation-coupled mocks of internal logic.
   - Flag duplicated logic, shallow pass-through wrappers, or speculative generality (hooks/abstractions not required by the current spec).
   - Separate **Hard Violations** (constitution breaches or fake tests — must fix before handoff) from **Judgement Calls** (code smell suggestions).
