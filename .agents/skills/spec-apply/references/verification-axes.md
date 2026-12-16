# Independent Two-Axis Verification Briefs

After completing all `tasks.md` slices, launch two parallel fresh-context referee subagents via `invoke_subagent`. Keep their reports separate so passing one axis never masks failing the other.

---

## Referee A: Spec & Adversarial Black-Box Axis

**Inputs passed to Subagent**:
- `spec/changes/<change-slug>/proposal.md` and `spec/changes/<change-slug>/specs/**`
- Related living specs under `spec/specs/**` (if any)
- Read and command-execution access to run the real artifact and test suites (must not edit production source files)

**Referee A Mandate**:
1. **Prove It Works**: For every requirement and `WHEN -> THEN` scenario in `changes/<slug>/specs/**`, run real commands, test suites, or black-box probes and inspect actual output. Any check not backed by an executed run must be marked `NOT VERIFIED`, never assumed passing.
2. **Adversarial Probing**: Actively try to break the change with edge-case inputs (empty payloads, duplicate events, unauthorized actors, malformed strings, timeouts/cancellations). Keep ONLY findings proven by an actual failing run and command output; discard speculative nitpicks.
3. **Three-Part Verdict**:
   - **Missing or Broken Behaviour**: Quote the spec clause, the exact command executed, actual output, and expected output.
   - **Scope Boundaries & Feedback Capture**: Flag behaviour that violates `proposal.md` `Out of Scope`, contradicts `specs/**`, or implements user-requested fixes/logic from the run without recording them in `specs/**`. **Do NOT penalize reasonable UI design, visual layout, or implementation choices in areas `specs/**` deliberately left unconstrained.**
   - **Regression Status**: Confirm existing test suites and touched living specs remain green.

---

## Referee B: Constitution & Engineering Standards Axis

**Inputs passed to Subagent**:
- [spec/CONSTITUTION.md](../../../../spec/CONSTITUTION.md) and [spec/OVERVIEW.md](../../../../spec/OVERVIEW.md)
- Exact Git diff range `git diff <Base-Commit>..HEAD` (from `Base-Commit:` in `tasks.md`, plus `git status` to confirm no untracked/uncommitted drift)

**Referee B Mandate**:
1. **Constitution Redlines (Hard Failures)**:
   - Did `package.json` or lockfiles add any dependency outside `CONSTITUTION.md`?
   - Does any code violate architectural redlines (e.g., delegating deterministic state gates to LLM prompts, swallowing errors, skipping permission/idempotency guards), taste standards, or the English-only repository file policy?
   - Do public types, modules, or field names violate `OVERVIEW.md` canonical glossary terms or use `_Avoid_` synonyms?
2. **Engineering & Test Smell Audit**:
   - Flag tautological tests, mock drift, or implementation-coupled mocks of internal logic.
   - Flag duplicated logic, shallow pass-through wrappers, or speculative generality (hooks/abstractions not required by the current spec).
   - Separate **Hard Violations** (constitution breaches or fake tests — must fix before handoff) from **Judgement Calls** (code smell suggestions).
