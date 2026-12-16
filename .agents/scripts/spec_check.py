#!/usr/bin/env python3
"""Deterministic stateless state & guardrail checker for the Spec-as-Source workflow.

Zero external dependencies (Python 3 stdlib only). Does NOT generate prompts;
only inspects disk state and enforces mechanical repository invariants:
  - python3 .agents/scripts/spec_check.py status [slug]
  - python3 .agents/scripts/spec_check.py gate <slug> --phase <plan|apply|sync> [--post-merge]
"""

from __future__ import annotations

import argparse
from datetime import date
from pathlib import Path
import re
import sys

REPO_ROOT = Path(__file__).resolve().parents[2]
SPEC_ROOT = REPO_ROOT / "spec"
LIVING_SPECS_DIR = SPEC_ROOT / "specs"
CHANGES_DIR = SPEC_ROOT / "changes"
ARCHIVE_DIR = CHANGES_DIR / "archive"

CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
CHECKBOX_RE = re.compile(r"^\s*-\s*\[([^\]]*)\]\s*(.*)$")
CAP_PATH_RE = re.compile(r"(?:spec/specs/|specs/)?([a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)+\.md)")
DATE_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}-")


def check_english_only() -> list[str]:
    """Ensure committed workflow/spec markdown & scripts contain zero CJK prose."""
    errors: list[str] = []
    targets: list[Path] = []
    agents_md = REPO_ROOT / "AGENTS.md"
    if agents_md.is_file():
        targets.append(agents_md)
    for folder in (SPEC_ROOT, REPO_ROOT / ".agents"):
        if folder.is_dir():
            targets.extend(sorted(p for p in folder.rglob("*") if p.is_file() and p.suffix in {".md", ".py"}))

    for path in targets:
        rel = path.relative_to(REPO_ROOT)
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            if CJK_RE.search(line):
                errors.append(f"{rel}:{lineno}: contains non-English CJK characters (rewrite in English per AGENTS.md).")
                break
    return errors


def parse_expected_capabilities(proposal_path: Path) -> tuple[list[str], bool]:
    """Return (expected relative capability .md paths, explicit_none)."""
    lines = proposal_path.read_text(encoding="utf-8").splitlines()
    in_section = False
    section_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if re.match(r"^#{1,4}\s+.*affected capabilities", stripped, re.IGNORECASE) or re.match(
            r"^\*\*affected capabilities\*\*", stripped, re.IGNORECASE
        ):
            in_section = True
            section_lines.append(stripped)
            continue
        if in_section:
            if re.match(r"^#{1,4}\s+", stripped) or (
                stripped.startswith("- **") and "affected capabilities" not in stripped.lower()
            ):
                break
            section_lines.append(stripped)

    blob = "\n".join(section_lines) if section_lines else "\n".join(lines)
    paths: list[str] = []
    for match in CAP_PATH_RE.finditer(blob):
        rel = match.group(1)
        if rel not in paths:
            paths.append(rel)
    explicit_none = bool(re.search(r"\bnone\b", blob, re.IGNORECASE)) and not paths
    return paths, explicit_none


def parse_tasks(tasks_path: Path) -> dict:
    """Parse checkboxes from tasks.md."""
    done = 0
    pending: list[tuple[int, str]] = []
    invalid: list[tuple[int, str]] = []
    for lineno, line in enumerate(tasks_path.read_text(encoding="utf-8").splitlines(), start=1):
        match = CHECKBOX_RE.match(line)
        if not match:
            continue
        marker, desc = match.group(1).strip(), match.group(2).strip()
        if marker in {"x", "X"}:
            done += 1
        elif marker == "":
            pending.append((lineno, desc or "(empty task description)"))
        else:
            invalid.append((lineno, marker))
    return {
        "done": done,
        "total": done + len(pending) + len(invalid),
        "pending": pending,
        "invalid": invalid,
    }


def list_active_changes() -> list[Path]:
    if not CHANGES_DIR.is_dir():
        return []
    dirs = [
        p
        for p in CHANGES_DIR.iterdir()
        if p.is_dir() and p.name != "archive" and not p.name.startswith(".")
    ]
    return sorted(dirs, key=lambda d: max((f.stat().st_mtime for f in d.rglob("*") if f.is_file()), default=d.stat().st_mtime), reverse=True)


def inspect_change(change_dir: Path) -> dict:
    proposal = change_dir / "proposal.md"
    tasks = change_dir / "tasks.md"
    design = change_dir / "design.md"
    specs_dir = change_dir / "specs"
    actual_specs = (
        sorted(str(p.relative_to(specs_dir).as_posix()) for p in specs_dir.rglob("*.md"))
        if specs_dir.is_dir()
        else []
    )
    expected_specs: list[str] = []
    explicit_none = False
    if proposal.is_file():
        expected_specs, explicit_none = parse_expected_capabilities(proposal)
    missing_specs = [p for p in expected_specs if p not in actual_specs]
    task_info = parse_tasks(tasks) if tasks.is_file() else {"done": 0, "total": 0, "pending": [], "invalid": []}

    return {
        "slug": change_dir.name,
        "has_proposal": proposal.is_file(),
        "has_tasks": tasks.is_file(),
        "has_banned_design": design.exists(),
        "actual_specs": actual_specs,
        "expected_specs": expected_specs,
        "explicit_none": explicit_none,
        "missing_specs": missing_specs,
        "tasks": task_info,
    }


def cmd_status(slug: str | None) -> int:
    lang_errors = check_english_only()
    if lang_errors:
        print("WARNING: Language policy violations detected:", file=sys.stderr)
        for err in lang_errors:
            print(f"  - {err}", file=sys.stderr)

    changes = [CHANGES_DIR / slug] if slug else list_active_changes()
    if slug and not (CHANGES_DIR / slug).is_dir():
        print(f"ERROR: Active change '{slug}' not found under spec/changes/.", file=sys.stderr)
        return 1

    if not changes:
        print("Active changes: 0 (spec/changes/ has no in-flight changes)")
        return 0

    print(f"Active changes ({len(changes)}, most recent first):")
    for idx, cdir in enumerate(changes):
        info = inspect_change(cdir)
        t = info["tasks"]
        rec = " (Recommended)" if idx == 0 and len(changes) > 1 else ""
        print(
            f"- {info['slug']}{rec}: tasks {t['done']}/{t['total']} | "
            f"proposal={'ok' if info['has_proposal'] else 'MISSING'} | "
            f"delta_specs={len(info['actual_specs'])}"
            + (f" (missing: {', '.join(info['missing_specs'])})" if info["missing_specs"] else "")
        )
        if t["pending"]:
            line_no, desc = t["pending"][0]
            print(f"  next pending -> tasks.md:{line_no}: {desc}")
    return 0


def cmd_gate(slug: str, phase: str, post_merge: bool) -> int:
    change_dir = CHANGES_DIR / slug
    errors: list[str] = []

    if not change_dir.is_dir():
        print(f"FAIL: Change directory 'spec/changes/{slug}' does not exist.", file=sys.stderr)
        return 1

    errors.extend(check_english_only())
    info = inspect_change(change_dir)

    if info["has_banned_design"]:
        errors.append(f"spec/changes/{slug}/design.md exists. Remove design.md; changes allow only proposal.md, specs/, and tasks.md.")
    if not info["has_proposal"]:
        errors.append(f"spec/changes/{slug}/proposal.md is missing.")
    if not info["has_tasks"]:
        errors.append(f"spec/changes/{slug}/tasks.md is missing.")
    if info["missing_specs"]:
        errors.append(
            f"spec/changes/{slug}/specs/ is missing capability file(s) declared in proposal.md: {', '.join(info['missing_specs'])}."
        )
    if info["has_proposal"] and not info["actual_specs"] and not info["explicit_none"]:
        errors.append(
            f"spec/changes/{slug}/specs/ has no delta .md files, and proposal.md does not declare 'Affected Capabilities: None'."
        )

    t = info["tasks"]
    if info["has_tasks"]:
        if t["total"] == 0:
            errors.append(f"spec/changes/{slug}/tasks.md has zero tracked '- [ ]' or '- [x]' items.")
        for lineno, marker in t["invalid"]:
            errors.append(f"spec/changes/{slug}/tasks.md:{lineno}: unsupported checkbox marker '[{marker}]' (use '[ ]' or '[x]').")

    if phase == "sync":
        if t["pending"]:
            errors.append(
                f"spec/changes/{slug}/tasks.md still has {len(t['pending'])} unfinished '- [ ]' task(s) (first at line {t['pending'][0][0]})."
            )
        target_name = slug if DATE_PREFIX_RE.match(slug) else f"{date.today().isoformat()}-{slug}"
        archive_target = ARCHIVE_DIR / target_name
        if archive_target.exists():
            errors.append(f"Archive target 'spec/changes/archive/{target_name}' already exists; resolve collision before archiving.")
        if post_merge:
            proposal_text = (change_dir / "proposal.md").read_text(encoding="utf-8") if info["has_proposal"] else ""
            retires = "retire" in proposal_text.lower()
            for rel_spec in info["actual_specs"]:
                if not (LIVING_SPECS_DIR / rel_spec).is_file() and not retires:
                    errors.append(f"Post-merge check failed: living spec 'spec/specs/{rel_spec}' was not created/synced.")

    if errors:
        print(f"GATE FAILED ({phase}) for '{slug}':", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(f"GATE PASSED ({phase}{', post-merge' if post_merge else ''}) for '{slug}' ({t['done']}/{t['total']} tasks).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Stateless Spec-as-Source checker")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_status = sub.add_parser("status", help="Inspect active in-flight changes and task progress")
    p_status.add_argument("slug", nargs="?", help="Optional change slug")

    p_gate = sub.add_parser("gate", help="Run deterministic phase gate checks on a change")
    p_gate.add_argument("slug", help="Change slug under spec/changes/")
    p_gate.add_argument("--phase", choices=["plan", "apply", "sync"], required=True)
    p_gate.add_argument("--post-merge", action="store_true", help="Verify living specs exist after sync merge")

    args = parser.parse_args()
    if args.cmd == "status":
        return cmd_status(args.slug)
    return cmd_gate(args.slug, args.phase, args.post_merge)


if __name__ == "__main__":
    raise SystemExit(main())
