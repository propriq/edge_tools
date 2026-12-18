#!/usr/bin/env python3
"""Extract or synthesize user-facing release notes for Edge Tools.

Priority order:
1. Matching version section in CHANGELOG.md (e.g. `## [v0.2.5] - 2026-12-18`)
2. Annotated git tag message body (`refs/tags/<tag>`)
3. Smart grouped & cleaned fallback derived from `git log <prev_tag>..HEAD`

Outputs:
- App update notes (`--output-app`): concise user-facing Markdown for `latest.json`
- Release page notes (`--output-release`): user-facing Markdown + compare link for GitHub/Gitee Release
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

SCOPE_LABELS: dict[str, str] = {
    "devices": "设备管理",
    "device": "设备管理",
    "fleet": "设备库",
    "files": "文件管理",
    "file": "文件管理",
    "explorer": "文件侧栏",
    "transfer": "文件传输",
    "terminal": "终端",
    "logs": "日志",
    "log": "日志",
    "mqtt": "MQTT 调试",
    "ssh": "SSH 连接",
    "runtime": "连接管理",
    "tunnel": "端口转发",
    "devweb": "设备网页",
    "web": "设备网页",
    "updater": "软件更新",
    "update": "软件更新",
    "settings": "设置",
    "ui": "界面体验",
    "chrome": "顶栏与导航",
    "dock": "设备胶囊栏",
    "linux": "Linux 适配",
    "windows": "Windows 适配",
    "win": "Windows 适配",
    "macos": "macOS 适配",
    "mac": "macOS 适配",
    "window": "窗口管理",
    "lifecycle": "应用生命周期",
    "storage": "数据存储",
    "editor": "文本编辑",
}

INTERNAL_TYPES = {"ci", "chore", "docs", "test", "style", "build", "refactor"}

CONVENTIONAL_RE = re.compile(
    r"^(?P<type>[a-zA-Z]+)(?:\((?P<scope>[^)]+)\))?!?:\s*(?P<desc>.+)$"
)


def run_git(args: list[str], cwd: Path | None = None) -> str:
    try:
        res = subprocess.run(
            ["git", *args],
            cwd=str(cwd) if cwd else None,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if res.returncode != 0:
            return ""
        return res.stdout.strip()
    except OSError:
        return ""


def normalize_version(tag: str) -> str:
    return tag.strip().lstrip("vV")


def extract_from_changelog(changelog_path: Path, tag: str) -> str | None:
    """Return the Markdown body under `## [vX.Y.Z]` or `## vX.Y.Z` or `## X.Y.Z`."""
    if not changelog_path.is_file():
        return None
    target_ver = normalize_version(tag)
    if not target_ver:
        return None

    text = changelog_path.read_text(encoding="utf-8")
    heading_re = re.compile(
        r"^##\s+\[?v?(?P<ver>[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$)"
    )

    lines = text.splitlines()
    collecting = False
    collected: list[str] = []
    for line in lines:
        m = heading_re.match(line.strip())
        if m:
            if collecting:
                break
            if normalize_version(m.group("ver")) == target_ver:
                collecting = True
            continue
        if collecting:
            collected.append(line)

    if not collecting:
        return None

    body = "\n".join(collected).strip()
    return body or None


def extract_from_tag_body(tag: str, cwd: Path | None = None) -> str | None:
    raw = run_git(["for-each-ref", f"refs/tags/{tag}", "--format=%(contents:body)"], cwd=cwd)
    if not raw:
        return None
    cleaned = "\n".join(line for line in raw.splitlines() if line.strip() or True).strip()
    return cleaned or None


def map_scope_label(raw_scope: str | None) -> str | None:
    if not raw_scope:
        return None
    parts = [p.strip().lower() for p in re.split(r"[,/]", raw_scope) if p.strip()]
    mapped: list[str] = []
    for part in parts:
        label = SCOPE_LABELS.get(part)
        if label and label not in mapped:
            mapped.append(label)
    if mapped:
        return "与".join(mapped[:2])
    return None


def synthesize_from_git_log(prev_tag: str | None, ref: str = "HEAD", cwd: Path | None = None) -> str:
    if prev_tag:
        raw = run_git(["log", f"{prev_tag}..{ref}", "--no-merges", "--pretty=format:%s"], cwd=cwd)
    else:
        raw = run_git(["log", ref, "-n", "15", "--no-merges", "--pretty=format:%s"], cwd=cwd)

    feats: list[str] = []
    perfs: list[str] = []
    fixes: list[str] = []
    others: list[str] = []

    for line in raw.splitlines():
        subj = line.strip()
        if not subj:
            continue
        m = CONVENTIONAL_RE.match(subj)
        if m:
            ctype = m.group("type").lower()
            scope = m.group("scope")
            desc = m.group("desc").strip()
            if ctype in INTERNAL_TYPES:
                continue
            label = map_scope_label(scope)
            bullet = f"- **{label}**：{desc}" if label else f"- {desc}"
            if ctype == "feat":
                feats.append(bullet)
            elif ctype == "perf":
                perfs.append(bullet)
            elif ctype == "fix":
                fixes.append(bullet)
            else:
                others.append(bullet)
        else:
            if subj.startswith(("Merge ", "Revert ")):
                continue
            others.append(f"- {subj}")

    sections: list[str] = []
    if feats:
        sections.append("### 新功能\n" + "\n".join(feats))
    if perfs:
        sections.append("### 体验优化\n" + "\n".join(perfs))
    if fixes:
        sections.append("### 问题修复\n" + "\n".join(fixes))
    if others and not sections:
        sections.append("### 更新内容\n" + "\n".join(others))

    if not sections:
        return "### 优化与修复\n- 常规维护与稳定性改进"
    return "\n\n".join(sections)


def detect_prev_tag(tag: str, cwd: Path | None = None) -> str | None:
    tags = run_git(["tag", "--list", "v*", "--sort=-v:refname"], cwd=cwd).splitlines()
    for t in tags:
        t = t.strip()
        if t and t != tag:
            return t
    return None


def build_release_page_notes(app_notes: str, prev_tag: str | None, tag: str, repo: str | None) -> str:
    parts = [app_notes.strip()]
    if prev_tag and repo and tag:
        parts.append(f"**完整对比**：https://github.com/{repo}/compare/{prev_tag}...{tag}")
    return "\n\n".join(p for p in parts if p) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Extract user-facing release notes for Edge Tools.")
    parser.add_argument("--tag", required=True, help="Release tag, e.g. v0.2.5")
    parser.add_argument("--changelog", default="CHANGELOG.md", help="Path to CHANGELOG.md")
    parser.add_argument("--prev-tag", default="", help="Previous release tag for fallback & compare link")
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""), help="owner/repo for compare link")
    parser.add_argument("--ref", default="HEAD", help="Git ref to inspect when synthesizing fallback notes")
    parser.add_argument("--output-app", default="", help="Write clean app update notes (for latest.json) to file")
    parser.add_argument("--output-release", default="", help="Write GitHub/Gitee release page notes to file")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify that --tag exists in CHANGELOG.md and exit non-zero if missing",
    )
    args = parser.parse_args()

    repo_root = Path.cwd()
    changelog_path = Path(args.changelog)
    prev_tag = args.prev_tag.strip() or detect_prev_tag(args.tag, cwd=repo_root)

    from_changelog = extract_from_changelog(changelog_path, args.tag)
    if args.check:
        if from_changelog:
            print(f"[OK] Found release notes for {args.tag} in {changelog_path}:")
            print(from_changelog)
            return 0
        sys.stderr.write(f"[ERR] Missing section for {args.tag} in {changelog_path}\n")
        return 1

    source = "changelog"
    app_notes = from_changelog
    if not app_notes:
        app_notes = extract_from_tag_body(args.tag, cwd=repo_root)
        source = "tag"
    if not app_notes:
        app_notes = synthesize_from_git_log(prev_tag, ref=args.ref, cwd=repo_root)
        source = "git-log-fallback"

    app_notes = app_notes.strip()
    release_notes = build_release_page_notes(app_notes, prev_tag, args.tag, args.repo.strip() or None)

    if args.output_app:
        Path(args.output_app).write_text(app_notes + "\n", encoding="utf-8")
    if args.output_release:
        Path(args.output_release).write_text(release_notes, encoding="utf-8")
    if not args.output_app and not args.output_release:
        print(release_notes, end="")
    else:
        print(f"Prepared release notes for {args.tag} (source={source}, prev_tag={prev_tag or 'none'})")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
