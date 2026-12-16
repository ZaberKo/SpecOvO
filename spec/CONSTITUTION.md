# SpecOvO Architecture & Taste Constitution

> **Authority**: Only explicit human admin approval may modify this document. Agents must treat every rule below as an invariant.

## 1. Tech Stack & Dependency Allowlist

<!-- Approved runtime, language, package manager, and third-party libraries. Introducing any dependency outside this list is an L3 Red-Gate change requiring prior admin approval. -->
(Pending foundational `spec-grill` interview)

## 2. Architectural & Security Redlines

<!-- Module boundaries, deterministic state-machine invariants, data and permission redlines. -->
(Pending foundational `spec-grill` interview)

## 3. Product Taste & Communication Standards

- **Repository vs. Chat Language Split**: Write every committed file (`spec/**`, `.agents/**`, code, comments, commit messages) in crisp English; converse with the user in Chinese.
  - Good: `spec/changes/add-feishu-intake/proposal.md` written in English, presented to the user in chat with a concise Chinese summary.
  - Bad: Writing Chinese prose inside `SKILL.md` or `spec/` markdown files, or replying to the user in English walls of text.

<!-- Additional executable taste rules (Good vs. Bad examples) are appended via the `spec-reflect` flywheel whenever outputs are rejected. -->

## 4. Risk Tier Gates (L1 - L3)

- **L1 Low Risk (Green)**: Copy tweaks, internal cleanups preserving external behavior, isolated deterministic bug fixes.
- **L2 Standard Change (Yellow)**: New or modified capabilities, user-facing flows, or business rules. Requires `proposal + specs` sign-off before coding and black-box evidence before syncing.
- **L3 Architectural / High Risk (Red)**: New third-party dependencies, core state-machine or schema changes, auth/permission boundaries, or irreversible operations. Must be explicitly highlighted in `proposal.md` and receive dedicated admin sign-off.
