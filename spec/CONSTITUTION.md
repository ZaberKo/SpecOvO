# Architecture & Taste Constitution

> **Authority**: Only explicit human admin approval may modify this document. Agents must treat every rule below as an invariant.

## 1. Tech Stack & Dependency Allowlist

<!-- Approved runtime, language, package manager, and third-party libraries. Introducing any dependency outside this list is an L3 Red-Gate change requiring prior admin approval. -->
(Pending foundational `spec-grill` interview)

## 2. Architectural & Security Redlines

<!-- Module boundaries, deterministic state-machine invariants, data and permission redlines. -->
(Pending foundational `spec-grill` interview)

## 3. Product Taste & Communication Standards

- **Repository vs. Chat Language Split**: Write all repository prose, specs, skills, code, comments, and commit messages in crisp American English (quoting localized user-facing UI/bot literals only where product behavior requires them); converse with the user in Chinese unless the user switches language.
  - Good: `spec/changes/add-role-guard/proposal.md` written in English (quoting `"无操作权限"` only when specifying a required localized UI literal), summarized concisely in Chinese in chat.
  - Bad: Writing Chinese prose explanations inside `SKILL.md` or `spec/` files, or replying to a Chinese prompt with unrequested English walls of text.

<!-- Additional executable taste rules (Good vs. Bad examples) are appended via user-approved `spec-reflect` updates whenever outputs are rejected. -->

## 4. Risk Tier Gates (L1 - L3)

- **L1 Low Risk (Green)**: Unambiguous copy tweaks, behavior-preserving internal cleanups, or isolated deterministic bug fixes with zero spec/constitution conflict. May skip `spec-grill` straight to `spec-plan`; still requires Gate-1 plan approval (recording any bug/copy rule in `specs/`), automated verification, and Gate-2 acceptance before `spec-sync`.
- **L2 Standard Change (Yellow)**: New or modified capabilities, user-facing flows, or business rules. Requires `spec-grill` alignment (whenever open decisions exist), Gate-1 `spec-plan` approval, parallel two-axis referee verification in `spec-apply`, and Gate-2 acceptance before `spec-sync`.
- **L3 Architectural / High Risk (Red)**: New third-party dependencies, core state-machine or persistent schema changes, auth/permission boundaries, irreversible operations, or `.agents/` workflow edits. Requires explicit `L3` callout of proposed `CONSTITUTION.md` amendments in `proposal.md`, dedicated admin sign-off at Gate 1, and `CONSTITUTION.md` sync during `spec-sync`.
