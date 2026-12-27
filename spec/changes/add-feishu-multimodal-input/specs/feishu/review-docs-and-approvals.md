# Delta: `feishu/review-docs-and-approvals.md`

## Purpose & Scope

Owns per-project Feishu Cloud Docs (`docx`) synchronization of `<repo>/spec/`, single-page Plan Review and Outcome Acceptance Cloud Docs rendered deterministically from structured TextFold JSON (`takeaway` -> `key` -> `full` + `projects/<project>/artifacts/` screenshot uploads), in-thread Linear-grade TextFold-zoomable Approval Cards (recording sent card `messageId -> clean Markdown summary` into `projects/<project>/state/bot-cards.json` for quote-reply lookup), bound-group member 1-click `[ Approve ]` and 2-step inline `🔴` `blockingFindings` override, automatic Review Cloud Doc unresolved-comment context pickup on in-thread user messages (including multimodal turns), busy-thread approval wake queueing, automatic stale-card superseding/closing, and structured `[System Approval Verified]` wake events.

## MODIFIED Requirements

### Single-Page Inlined Review Doc & 3-Layer Risk-Asymmetric `TextStyle.folded` Layout

When `Orchestrator` runs `specovo-bot card approval --phase <plan|acceptance> --file <json-path> [--workflow <slug>]`, SpecOvO MUST validate the JSON file against `ReviewSubmissionSchema` — accepting `--file` and `screenshots` anywhere inside the unified `projects/<project>/artifacts/` directory (`$SPECOVO_ARTIFACTS_DIR`, including `artifacts/<slug>/`, `artifacts/attachments/`, and `artifacts/tmp/`), `worktrees/<slug>/`, or `/tmp`, while rejecting any path escaping to other `SPECOVO_HOME` paths or sibling projects — persist a canonical copy to `projects/<project>/artifacts/<slug>/review-<phase>-r<round>.json`, render the single-page 3-layer folded Review Cloud Doc, post the in-thread Approval Card, and record the posted Approval Card's `messageId -> Markdown summary` in `projects/<project>/state/bot-cards.json` so subsequent in-thread quote-replies (`parent_id`) targeting the Approval Card resolve its structured summary text cleanly.

- **Scenario: Review JSON and screenshots anywhere under `projects/<project>/artifacts/` publish cleanly and index the posted Approval Card for quote lookup**
  - **WHEN** `Orchestrator` runs `specovo-bot card approval --phase acceptance --file projects/alpha/artifacts/review-acc.json` referencing a screenshot in `projects/alpha/artifacts/attachments/img-a1b2c3d4.png`
  - **THEN** `specovo-bot card approval` publishes the Review Cloud Doc and Approval Card (`om_appr_9`) cleanly and records `om_appr_9`'s readable summary in `projects/alpha/state/bot-cards.json`.
