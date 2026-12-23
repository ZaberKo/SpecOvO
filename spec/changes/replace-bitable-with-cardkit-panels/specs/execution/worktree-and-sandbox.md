# Delta: Trigger Paired `git revert` from Project Changes Dashboard Card

## MODIFIED Requirements

### Lock-Free Parallel Execution, `Spec`-First Serialized Merge & Paired `git revert`

Tasks MUST run in parallel without a pre-coding module-queue scheduler and serialize strictly at final Gate-2 merge under a per-project mutex executed only after backend TypeScript verifies a `Maintainer`'s Feishu ID:
1. Pull the latest `Spec` `baseBranch` into `Spec worktree`, unlock `post_gate_2_sync`, and wake `Orchestrator` (`Bot`) to execute `workflow/spec-sync/SKILL.md`—semantically merging `changes/<slug>/` deltas and `## Global Updates` into living `OVERVIEW.md`, `CONSTITUTION.md`, and `specs/**` without duplicate prose clutter, pausing for `Maintainer` arbitration if a concurrent change introduced a genuine business-rule contradiction, archiving `changes/<slug>/` to `changes/archive/` via `git mv` + commit, and verifying post-sync ledger completeness (`tasks.md` all `- [x]`, 1:1 non-retired capability files present, `changes/<slug>/` archived) in deterministic backend TypeScript.
2. Merge the latest `Code` `baseBranch` into `Code worktree`; if `Code` `baseBranch` advanced since branching or Git conflicts occur, invoke `Coder` + fresh `Reviewer` guided by the newly synced authoritative `spec/` and latest code until all tests and checks pass.
3. Advance both `Spec` and `Code` `baseBranch` refs via non-force merge commits in a single paired transaction, recording `specCommitSha` and `codeCommitSha` in `state/<slug>.jsonc` to support `Maintainer`-only 2-step paired `git revert` from the **Project Changes Dashboard Card**.

- **Scenario: Paired `git revert` from Project Changes Dashboard Card aborts safely on subsequent conflict**
  - **WHEN** a verified `Maintainer` triggers and confirms `[ Revert ]` in the `History` tab of the Project Changes Dashboard Card on a merged task
  - **THEN** backend TypeScript runs non-force `git revert` on both `codeCommitSha` and `specCommitSha` if clean, or aborts both reverts untouched and alerts the `Maintainer` if later commits conflict.
