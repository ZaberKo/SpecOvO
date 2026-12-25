# 1:1 `spec/` Cloud Docs Mirror, Structured TextFold Review Docs & In-Thread TextFold-Zoomable Approval Cards

## Concepts & State

- **1:1 `<repo>/spec/` Cloud Docs Tree**: Per-project Cloud Docs root folder mirroring `<repo>/spec/` (`OVERVIEW`, `CONSTITUTION`, `specs/<domain>/<capability>`, and `changes/archive/<YYYY-MM-DD>-<slug>/`).
- **Single Structured TextFold Review JSON Contract (`specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`)**:
  - Validated strictly via `TypeBox` (`ReviewSubmissionSchema`, `additionalProperties: false`, reading `--file` strictly from `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/` [`projects/<project>/artifacts/`], `worktrees/<slug>/`, `/tmp`, or `os.tmpdir()`):
    - `title`: Concise human-readable review title.
    - `goal`: 1-sentence goal displayed in the pinned top callout and card lead.
    - `outOfScope?: string[]` & `removedOrBreaking?: string[]`: Explicit boundaries highlighted upfront.
    - `revisionDeltas?: Array<{ priorFeedback: string; resolutionSummary: string; quote?: string; targetFile?: string; relatedItemId?: string }>`: Displayed on Round `>= 2` (auto-synthesizing a fallback entry on Round `>= 2` if omitted).
    - `blockingFindings?: string[]`: Optional unresolved external or non-converging blockers rendered as a `🔴` Blocking Issues banner on the in-thread Approval Card (`riskTier: "red"`), disabling direct `[ Approve ]` in favor of a 2-step override (`[ Override Blocking Issue... ]` -> mandatory non-empty `override_reason` + confirm dialog).
    - `items: Array<{ id: string; tier: "yellow" | "green"; takeaway: string; key: string; full: string; sourcePath?: string; ioSampleCode?: string; screenshots?: Array<string | { filePath: string; caption?: string }>; touchedInCurrentRound?: boolean }>` (`minLength: 1`).
  - Simultaneously drives **two** native Feishu surfaces from one single source of truth:
    1. **Single-Page Folded Review Cloud Doc (`docx`)**: Pinned top callout + L1 `takeaway` heading (`🟡`/`🟢`) -> L2 `key` rationale/trade-offs (`🟡` `folded: false`, `🟢` `folded: true`) -> L3 `full` verbatim Spec clauses or executed commands/outputs + uploaded `artifacts/<slug>/` or `artifacts/tmp/` screenshots (`folded: true`).
    2. **In-Thread Linear-Grade Approval Card (`schema: "2.0"`)**: Posted directly at the bottom of the active project group Thread (never hidden in DM), creating **separate timeline card instances** for `phase: "plan"` and `phase: "acceptance"`.

## MODIFIED Requirements

### Single-Page Inlined Review Doc & 3-Layer Risk-Asymmetric `TextStyle.folded` Layout

When `Orchestrator` runs `specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`, SpecOvO MUST validate the JSON file against `ReviewSubmissionSchema` (accepting `--file` inside `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/` [`projects/<project>/artifacts/`], `worktrees/<slug>/`, or `/tmp`, persisting a canonical copy to `projects/<project>/artifacts/<slug>/review-<phase>-r<round>.json` for post-restart lazy re-hydration, and resolving any `screenshots` strictly within `projects/<project>/artifacts/<slug>/`, `projects/<project>/artifacts/tmp/`, or `/tmp` while rejecting any escape to other `SPECOVO_HOME` paths or sibling projects) and render **1 unified single-page Feishu Cloud Doc** structured with native `docx` callouts and 3-layer `TextStyle.folded` collapsible headings:
1. **Pinned Top Callout (Unfolded)**: States the 1-sentence `goal`, explicit `outOfScope` items, `removedOrBreaking` behaviors, and (on Round `>= 2`) `revisionDeltas` mapping each prior feedback item to its resolution while collapsing untouched items (`touchedInCurrentRound: false`).
2. **L1 Decision / Outcome Headings (`takeaway`, Always Visible)**: Concrete decision statement or verified scenario outcome prefixed with `🟡` (attention/implicit decision/unverified boundary) or `🟢` (routine).
3. **L2 Rationale & Trade-Offs (`key`, Risk-Asymmetric Default)**: `🟡` headings default to **`folded: false` (expanded)**; `🟢` headings default to **`folded: true` (collapsed)**.
4. **L3 Verbatim Clauses / Live Execution Proofs (`full`, Default `folded: true`)**: Nested collapsible blocks holding verbatim `Spec` clauses (Plan Review) or executed commands, observed I/O samples (`ioSampleCode`), and uploaded verification screenshots (Outcome Acceptance).

- **Scenario: Review JSON and screenshots stored under `projects/<project>/artifacts/tmp/` or `projects/<project>/artifacts/<slug>/` publish cleanly while sibling `SPECOVO_HOME` paths are rejected**
  - **WHEN** `Orchestrator` writes `projects/alpha/artifacts/tmp/review-add-oauth.json` referencing screenshots inside `projects/alpha/artifacts/add-oauth/` and `projects/alpha/artifacts/tmp/`, vs. a malicious screenshot path pointing to `SPECOVO_HOME/.env` or `projects/beta/artifacts/other/shot.png`
  - **THEN** `specovo-bot card approval` accepts the `projects/alpha/artifacts/tmp/` JSON and uploads both `projects/alpha/artifacts/{add-oauth,tmp}` screenshots cleanly, while rejecting the `SPECOVO_HOME/.env` and `projects/beta/...` paths with a sandbox boundary error.
- **Scenario: Multi-item review submission rendered on Round 1 and Round 2**
  - **WHEN** `Orchestrator` submits a `ReviewSubmissionSchema` JSON with 1 `🟡` item and 4 `🟢` items on Round 1, and later submits Round 2 with `revisionDeltas`
  - **THEN** Round 1 renders all 5 items in 1 single-page Cloud Doc with only the `🟡` item's L2 expanded (`folded: false`) and all L3 blocks collapsed (`folded: true`), and Round 2 pins `revisionDeltas` in the top callout.
