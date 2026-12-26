"""Git 管理 sidecar。

宿主用内置的 embeddable Python 拉起本脚本，通过 stdin/stdout 私有协议调用：

    git.inspect -> 只读读取本机仓库的当前分支、工作区状态与最近提交
    ping        -> 运行时信息，排查问题用

插件 Worker 没有文件系统和子进程权限，所以本地 Git 读取交给 sidecar。
所有 git 调用都使用参数数组直接执行（不经过 shell），只执行只读命令：
rev-parse、status --porcelain=v2、log。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

from sidecar_rt import serve

MAX_REPOS = 8
MAX_INPUT_PATHS = 20
MAX_COMMITS = 12
COMMAND_TIMEOUT = 4.5
MAX_ERROR_CHARS = 180
MAX_WORKERS = 8
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

_GIT_CACHE = None
_GIT_VERSION_CACHE = None


class GitNotFound(RuntimeError):
    """本机没有找到可执行的 git。"""


def _find_git() -> str:
    global _GIT_CACHE
    if _GIT_CACHE:
        return _GIT_CACHE
    candidates = []
    found = shutil.which("git")
    if found:
        candidates.append(found)
    if os.name == "nt":
        for root in (
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ):
            if root:
                candidates.append(os.path.join(root, "Git", "cmd", "git.exe"))
                candidates.append(os.path.join(root, "Git", "bin", "git.exe"))
        local = os.environ.get("LOCALAPPDATA")
        if local:
            candidates.append(os.path.join(local, "Programs", "Git", "cmd", "git.exe"))
    else:
        candidates.extend(["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"])
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            _GIT_CACHE = candidate
            return candidate
    raise GitNotFound("未找到 Git：请先安装 Git 并确保 git 在 PATH 中")


def _run_git(args, cwd, timeout=COMMAND_TIMEOUT):
    """直接以参数数组运行只读 git 命令，不经过 shell。"""
    env = os.environ.copy()
    env.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_PAGER": "cat",
        "PAGER": "cat",
        "GCM_INTERACTIVE": "never",
    })
    command = [
        _find_git(),
        "-C",
        str(cwd),
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "-c",
        "i18n.logOutputEncoding=UTF-8",
        *[str(arg) for arg in args],
    ]
    try:
        proc = subprocess.run(
            command,
            shell=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            env=env,
            creationflags=CREATE_NO_WINDOW,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("读取超时（git 响应超过 4.5 秒）") from exc
    except OSError as exc:
        raise RuntimeError(f"无法启动 git：{exc}") from exc
    stdout = proc.stdout.decode("utf-8", errors="replace")
    stderr = proc.stderr.decode("utf-8", errors="replace")
    return proc.returncode, stdout, stderr


def _error_text(stderr: str) -> str:
    text = ""
    for line in str(stderr or "").splitlines():
        line = line.strip()
        if line:
            text = line
            break
    lower = text.lower()
    if "not a git repository" in lower:
        return "不是 Git 仓库"
    if "dubious ownership" in lower:
        return "Git 拒绝访问：仓库所有者与当前用户不一致（safe.directory）"
    if "cannot change to" in lower or "no such file or directory" in lower:
        return "路径不存在或无法访问"
    if "permission denied" in lower:
        return "没有权限访问该仓库"
    return text[:MAX_ERROR_CHARS] if text else "git 命令执行失败"


def _normalize_path(raw):
    text = str(raw or "").strip()
    if not text or "\x00" in text:
        return ""
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        text = text[1:-1].strip()
    if not text or "\x00" in text:
        return ""
    text = os.path.expandvars(os.path.expanduser(text))
    return os.path.abspath(text)


def _repo_root(path: str) -> str:
    rc, out, err = _run_git(["rev-parse", "--show-toplevel"], cwd=path)
    if rc != 0 or not out.strip():
        raise RuntimeError(_error_text(err))
    return os.path.normpath(out.strip().splitlines()[-1].strip())


def _git_version() -> str:
    global _GIT_VERSION_CACHE
    if _GIT_VERSION_CACHE is not None:
        return _GIT_VERSION_CACHE
    try:
        proc = subprocess.run(
            [_find_git(), "--version"],
            shell=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=2.0,
            creationflags=CREATE_NO_WINDOW,
            check=False,
        )
        text = proc.stdout.decode("utf-8", errors="replace").strip()
        _GIT_VERSION_CACHE = text.replace("git version", "").split()[0] if text else ""
    except Exception:
        _GIT_VERSION_CACHE = ""
    return _GIT_VERSION_CACHE


def _parse_status(output: str):
    branch = ""
    detached = False
    oid = ""
    upstream = None
    ahead = 0
    behind = 0
    staged = 0
    unstaged = 0
    untracked = 0
    conflicted = 0

    for raw_line in output.splitlines():
        line = raw_line.rstrip("\r")
        if line.startswith("# branch.oid "):
            oid = line[len("# branch.oid "):].strip()
            continue
        if line.startswith("# branch.head "):
            head = line[len("# branch.head "):].strip()
            if head == "(detached)":
                detached = True
            elif head:
                branch = head
            continue
        if line.startswith("# branch.upstream "):
            upstream = line[len("# branch.upstream "):].strip() or None
            continue
        if line.startswith("# branch.ab "):
            tokens = line.split()
            if len(tokens) >= 4:
                try:
                    ahead = max(0, int(tokens[2].lstrip("+")))
                    behind = max(0, int(tokens[3].lstrip("-")))
                except ValueError:
                    ahead = 0
                    behind = 0
            continue
        if line.startswith("1 ") or line.startswith("2 "):
            parts = line.split(" ", 2)
            if len(parts) >= 2 and len(parts[1]) == 2:
                x, y = parts[1][0], parts[1][1]
                if x not in (".", " "):
                    staged += 1
                if y not in (".", " "):
                    unstaged += 1
            continue
        if line.startswith("u "):
            conflicted += 1
            continue
        if line.startswith("? "):
            untracked += 1
            continue

    empty = oid == "(initial)" or not oid
    head_short = oid[:7] if oid and oid != "(initial)" else ""
    if detached:
        branch = "HEAD"
    elif not branch:
        branch = "HEAD"
    return {
        "branch": branch,
        "detached": detached,
        "headShort": head_short,
        "upstream": upstream,
        "ahead": ahead,
        "behind": behind,
        "empty": empty,
        "status": {
            "staged": staged,
            "unstaged": unstaged,
            "untracked": untracked,
            "conflicted": conflicted,
        },
    }


def _parse_refs(text: str, local_names):
    refs = []
    seen = set()
    for item in str(text or "").split(","):
        item = item.strip()
        if not item:
            continue
        if item.startswith("HEAD -> "):
            ref = {"type": "head", "name": item[8:].strip()}
        elif item == "HEAD":
            ref = {"type": "head", "name": "HEAD"}
        elif item.startswith("tag: "):
            ref = {"type": "tag", "name": item[5:].strip()}
        elif " -> " in item:
            target = item.split(" -> ", 1)[1].strip()
            ref = {"type": "local" if target in local_names else "remote", "name": target}
        else:
            ref = {"type": "local" if item in local_names else "remote", "name": item}
        key = (ref["type"], ref["name"])
        if ref["name"] and key not in seen:
            seen.add(key)
            refs.append(ref)
    return refs[:4]


def _read_branches(root: str):
    rc, out, err = _run_git(
        [
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(HEAD)%00%(refname:short)%00%(objectname:short)%00%(upstream:short)%00%(subject)%00%(authordate:iso-strict)",
            "refs/heads",
        ],
        cwd=root,
    )
    if rc != 0:
        return []
    branches = []
    for raw_line in out.splitlines():
        line = raw_line.rstrip("\r")
        if not line:
            continue
        parts = line.split("\x00")
        if len(parts) < 6:
            continue
        branches.append({
            "name": parts[1].strip(),
            "current": parts[0].strip() == "*",
            "headShort": parts[2].strip(),
            "upstream": parts[3].strip() or None,
            "subject": parts[4].strip(),
            "date": parts[5].strip(),
        })
    return branches


def _read_releases(root: str):
    rc, out, err = _run_git(
        [
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname:short)%00%(objecttype)%00%(objectname:short)%00%(*objectname:short)%00%(creatordate:iso-strict)%00%(subject)%00%(taggername)",
            "refs/tags",
        ],
        cwd=root,
    )
    if rc != 0:
        raise RuntimeError(_error_text(err))
    releases = []
    for raw_line in out.splitlines():
        line = raw_line.rstrip("\r")
        if not line:
            continue
        parts = line.split("\x00")
        if len(parts) < 7:
            continue
        name = parts[0].strip()
        if not name:
            continue
        tag_short = parts[2].strip()
        releases.append({
            "name": name,
            "type": parts[1].strip() or "commit",
            "tagShort": tag_short,
            "targetShort": parts[3].strip() or tag_short,
            "date": parts[4].strip(),
            "subject": parts[5].strip(),
            "tagger": parts[6].strip(),
        })
    releases.sort(key=_release_sort_key, reverse=True)
    return releases


def _release_sort_key(release):
    """按创建时间倒序，同一秒内按版本名倒序稳定打破平局（v1.0.0 在 v0.9.0 前）。"""
    raw = str(release.get("date") or "").strip()
    stamp = 0.0
    if raw:
        try:
            stamp = datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
        except ValueError:
            stamp = 0.0
    return (stamp, str(release.get("name") or ""))


def _read_commits(root: str, limit: int, local_names):
    rc, out, err = _run_git(
        [
            "log",
            f"-n{limit}",
            "--encoding=UTF-8",
            "--date=iso-strict",
            "--pretty=format:%h%x1f%H%x1f%s%x1f%an%x1f%aI%x1f%D",
        ],
        cwd=root,
    )
    if rc != 0:
        lower = (err or "").lower()
        if "does not have any commits yet" in lower:
            return []
        raise RuntimeError(_error_text(err))
    commits = []
    for raw_line in out.splitlines():
        line = raw_line.strip("\r")
        if not line:
            continue
        parts = line.split("\x1f")
        if len(parts) < 5:
            continue
        commits.append({
            "shortHash": parts[0].strip(),
            "hash": parts[1].strip(),
            "subject": parts[2].strip(),
            "author": parts[3].strip(),
            "date": parts[4].strip(),
            "refs": _parse_refs(parts[5] if len(parts) > 5 else "", local_names),
        })
        if len(commits) >= limit:
            break
    return commits


def _inspect_repo(path: str, limit: int):
    started = time.perf_counter()
    raw_input = str(path or "")
    normalized = _normalize_path(raw_input)
    base = {"input": raw_input, "name": Path(normalized).name if normalized else raw_input.strip() or "仓库"}
    if not normalized:
        return {**base, "error": "仓库路径为空"}
    if not os.path.exists(normalized):
        return {**base, "error": "路径不存在"}
    if not os.path.isdir(normalized):
        return {**base, "error": "路径不是文件夹"}
    try:
        root = _repo_root(normalized)
    except GitNotFound as exc:
        return {**base, "error": str(exc)}
    except RuntimeError as exc:
        return {**base, "error": str(exc)}

    name = Path(root).name or root
    try:
        rc, out, err = _run_git(
            ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
            cwd=root,
        )
        if rc != 0:
            return {**base, "name": name, "root": root, "error": _error_text(err)}
        info = _parse_status(out)
        branches = _read_branches(root)
        for branch in branches:
            branch["current"] = bool(branch["name"] == info["branch"] and not info["detached"])
        if not branches and info["branch"]:
            branches = [{
                "name": info["branch"],
                "current": not info["detached"],
                "headShort": info["headShort"],
                "upstream": info["upstream"],
                "subject": "",
                "date": "",
            }]
        local_names = {branch["name"] for branch in branches if branch.get("name")}
        if info["branch"]:
            local_names.add(info["branch"])
        commits = []
        commit_error = None
        releases = []
        release_count = 0
        release_error = None
        if not info["empty"]:
            try:
                commits = _read_commits(root, limit, local_names)
            except GitNotFound as exc:
                return {**base, "name": name, "root": root, "error": str(exc)}
            except RuntimeError as exc:
                commit_error = str(exc)
            try:
                all_releases = _read_releases(root)
                release_count = len(all_releases)
                releases = all_releases[:20]
            except RuntimeError as exc:
                release_error = str(exc)
        result = {
            "input": raw_input,
            "name": name,
            "root": root,
            **info,
            "branches": branches,
            "commits": commits,
            "releases": releases,
            "releaseCount": release_count,
            "durationMs": round((time.perf_counter() - started) * 1000),
        }
        if commit_error:
            result["warning"] = f"最近提交读取失败：{commit_error}"
        elif release_error:
            result["warning"] = f"Release 标签读取失败：{release_error}"
        return result
    except GitNotFound as exc:
        return {**base, "name": name, "root": root, "error": str(exc)}
    except RuntimeError as exc:
        return {**base, "name": name, "root": root, "error": str(exc)}


def _child_repos(base: str):
    children = []
    try:
        with os.scandir(base) as iterator:
            entries = sorted(
                iterator,
                key=lambda entry: (0 if entry.name.lower() == "main" else 1, entry.name.lower()),
            )
    except OSError:
        return []
    for entry in entries:
        if len(children) >= MAX_REPOS:
            break
        if entry.name.startswith("."):
            continue
        try:
            if not entry.is_dir():
                continue
            if os.path.exists(os.path.join(entry.path, ".git")):
                children.append(entry.path)
        except OSError:
            continue
    return children


def _truthy(value, fallback=True):
    if value is None:
        return fallback
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value).strip().lower()
    if text in ("0", "false", "no", "off", ""):
        return False
    return True


def inspect_repos(paths, limit=5, scan_children=True):
    started = time.perf_counter()
    find_git_error = None
    try:
        _find_git()
    except GitNotFound as exc:
        find_git_error = str(exc)

    limit = max(1, min(MAX_COMMITS, int(limit) if str(limit).lstrip("-").isdigit() else 5))
    raw_paths = paths if isinstance(paths, list) else [paths]
    raw_paths = [item for item in raw_paths if str(item or "").strip()][:MAX_INPUT_PATHS]
    if find_git_error:
        return {"repos": [], "error": find_git_error, "truncated": 0, "durationMs": 0}

    discovered = []
    seen = set()

    def add(candidate):
        if not candidate:
            return
        key = os.path.normcase(os.path.abspath(candidate)) if os.name == "nt" else os.path.abspath(candidate)
        if key in seen:
            return
        seen.add(key)
        discovered.append(candidate)

    for raw in raw_paths:
        normalized = _normalize_path(raw)
        if not normalized:
            add(str(raw))
            continue
        root = None
        if os.path.isdir(normalized):
            try:
                root = _repo_root(normalized)
            except GitNotFound as exc:
                return {"repos": [], "error": str(exc), "truncated": 0, "durationMs": 0}
            except RuntimeError:
                root = None
        if root:
            add(root)
            continue
        children = _child_repos(normalized) if (scan_children and os.path.isdir(normalized)) else []
        if children:
            for child in children:
                add(child)
        else:
            add(normalized)

    truncated = max(0, len(discovered) - MAX_REPOS)
    candidates = discovered[:MAX_REPOS]
    repos = []
    if candidates:
        workers = max(1, min(MAX_WORKERS, len(candidates)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(_inspect_repo, candidate, limit) for candidate in candidates]
            for future in futures:
                try:
                    repos.append(future.result())
                except Exception as exc:  # noqa: BLE001 - 单个仓库异常不能影响其他仓库
                    repos.append({"input": "", "name": "仓库", "error": f"读取异常：{exc}"})
    return {
        "repos": repos,
        "truncated": truncated,
        "durationMs": round((time.perf_counter() - started) * 1000),
        "gitVersion": _git_version(),
        "python": sys.version.split()[0],
    }


def handle_git_inspect(ctx, params):
    params = params if isinstance(params, dict) else {}
    paths = params.get("paths")
    if isinstance(paths, str):
        paths = [line.strip() for line in paths.splitlines() if line.strip()]
    elif not isinstance(paths, list):
        paths = []
    try:
        limit = int(params.get("limit", 5))
    except (TypeError, ValueError):
        limit = 5
    return inspect_repos(paths, limit=limit, scan_children=_truthy(params.get("scanChildren"), True))


def handle_ping(ctx, params):
    return {
        "pong": True,
        "python": sys.version.split()[0],
        "pluginId": ctx.plugin_id,
        "dataDir": ctx.data_dir,
        "trust": ctx.trust,
    }


if __name__ == "__main__":
    serve({
        "git.inspect": handle_git_inspect,
        "ping": handle_ping,
    })