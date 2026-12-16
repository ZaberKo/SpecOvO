# Architecture & Taste Constitution

> **Authority**: Only explicit human admin approval may modify this document (synced via `spec-sync`, or hardened via user-approved `spec-reflect`). Agents must treat every rule below as an invariant.

## 1. Tech Stack & Dependency Allowlist

<!-- Approved runtime, language, package manager, and third-party libraries. Introducing any dependency outside this list requires explicit admin approval in proposal.md before implementation. -->
(Pending foundational setup)

## 2. Architectural & Security Redlines

<!-- Module boundaries, deterministic state-machine invariants, data and permission redlines. -->
(Pending foundational setup)

## 3. Product Taste & Communication Standards

- **Repository vs. Chat Language Split**: Write all repository prose, specs, skills, code, comments, and commit messages in crisp American English (quoting localized user-facing UI/bot literals only where product behavior requires them); converse with the user in Chinese unless the user switches language.
  - Good: `spec/changes/add-role-guard/proposal.md` written in English (quoting `"无操作权限"` only when specifying a required localized UI literal), summarized concisely in Chinese in chat.
  - Bad: Writing Chinese prose explanations inside `SKILL.md` or `spec/` files, or replying to a Chinese prompt with unrequested English walls of text.

<!-- Additional executable taste rules (Good vs. Bad examples) are appended via user-approved `spec-reflect` updates or accepted `spec-sync` global updates. -->
