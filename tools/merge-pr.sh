#!/usr/bin/env bash
# merge-pr.sh — gated merge path for agents working in this repo.
#
# Agents may merge here because AGENTS.md opts in ("Merge all PRs you want").
# The gate is deliberately small: it proves the PR is what it claims to be,
# records the merge where a human can audit it, and only then merges.
#
# Usage:
#   tools/merge-pr.sh <pr-number> [--dry-run] [--merge|--rebase]
#
# Default is squash, because the title carries the closing keyword and a
# title-only squash is the form that auto-closes the issue.
set -Eeuo pipefail

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

pr=""
dry_run=0
method="--squash"
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --merge)   method="--merge" ;;
    --rebase)  method="--rebase" ;;
    -h|--help) usage ;;
    *[!0-9]*)  printf 'not a PR number: %s\n' "$arg" >&2; usage ;;
    *)         pr="$arg" ;;
  esac
done
[[ -n "$pr" ]] || usage

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"

command -v gh >/dev/null || { echo "merge-pr: gh not installed" >&2; exit 1; }
command -v python3 >/dev/null || { echo "merge-pr: python3 not installed" >&2; exit 1; }

repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
default_branch="$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)"

# --- opt-in -----------------------------------------------------------------
# Refuse unless this repo's AGENTS.md authorises agent merging, or an explicit
# marker file is present. Keeps the script safe to copy into a repo that has
# not opted in.
opted_in=0
[[ -f tools/agent-merge-allowed ]] && opted_in=1
if [[ -f AGENTS.md ]] && grep -qiE 'merge all prs|agents? may merge|merge-policy:[[:space:]]*agents' AGENTS.md; then
  opted_in=1
fi
(( opted_in )) || {
  echo "merge-pr: $repo has not opted in." >&2
  echo "  add 'tools/agent-merge-allowed' or an AGENTS.md line like 'Merge all PRs you want.'" >&2
  exit 1
}

# --- gate -------------------------------------------------------------------
# Waits for GitHub to finish computing mergeability, then refuses on anything
# that would make the merge a guess.
eval "$(gh pr view "$pr" --json \
  number,title,state,isDraft,baseRefName,headRefName,mergeable,mergeStateStatus,url \
  --jq '@sh "n=\(.number) title=\(.title) state=\(.state) draft=\(.isDraft) base=\(.baseRefName) head=\(.headRefName) mergeable=\(.mergeable) mstatus=\(.mergeStateStatus) url=\(.url)"')"

fail() { printf 'merge-pr: REFUSED — %s\n' "$1" >&2; exit 1; }

[[ "$state" == "OPEN" ]]  || fail "PR #$n is $state"
[[ "$draft" == "false" ]] || fail "PR #$n is a draft"
[[ "$base" == "$default_branch" ]] || fail "PR #$n targets $base, default is $default_branch"

for _ in $(seq 1 15); do
  [[ "$mergeable" == "UNKNOWN" ]] || break
  sleep 2
  eval "$(gh pr view "$pr" --json mergeable,mergeStateStatus --jq '@sh "mergeable=\(.mergeable) mstatus=\(.mergeStateStatus)"')"
done
[[ "$mergeable" == "MERGEABLE" ]] || fail "PR #$n is not mergeable ($mergeable)"
case "$mstatus" in
  BLOCKED|DIRTY|DRAFT|UNSTABLE) fail "PR #$n merge state is $mstatus" ;;
esac

files="$(gh pr view "$pr" --json files --jq '.files | length')"
(( files > 0 )) || fail "PR #$n changes no files"

# --- symlink gate -----------------------------------------------------------
# A worktree avoids re-installs by symlinking node_modules or a model folder
# from the primary checkout; `git add -A` then commits the link and breaks
# every other machine. Refuse a symlink the PR adds unless it is a relative
# path that stays inside the repo.
git fetch --quiet origin \
  "+refs/pull/$pr/head:refs/remotes/pr/$pr" \
  "+refs/heads/$default_branch:refs/remotes/origin/$default_branch"
while IFS=$'\t' read -r meta path; do
  [[ "$(awk '{print $2}' <<<"$meta")" == 120000 ]] || continue
  target="$(git cat-file blob "refs/remotes/pr/$pr:$path" 2>/dev/null || true)"
  real="$(realpath -m -- "$(dirname -- "$path")/${target:-/dev/null}" 2>/dev/null || true)"
  [[ -n "$target" && "$target" != /* && "$real" == "$root"/* ]] ||
    fail "PR #$n adds a symlink out of the repo: $path -> ${target:-<unreadable>}"
done < <(git diff --raw --diff-filter=AM "refs/remotes/origin/$default_branch...refs/remotes/pr/$pr")

# The other half of this workspace's PR discipline: the title must carry the
# closing keyword, because a title-only squash merge is what auto-closes.
grep -qiE 'closes #[0-9]+' <<<"$title" || {
  echo "merge-pr: WARNING — title has no 'closes #N'; the issue will not auto-close" >&2
}

echo "== merge $repo PR #$n =="
echo "   title: $title"
echo "   head : $head -> $base"
echo "   files: $files"
echo "   state: $mergeable / $mstatus"
echo "   url  : $url"

if (( dry_run )); then
  echo "== dry run: gate passed, not merging =="
  exit 0
fi

# --- record -----------------------------------------------------------------
# Write the intent BEFORE merging, so a crash mid-merge still leaves a trace.
stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
state_dir="${BELLBOT_MERGE_STATE:-$HOME/.local/state/bellbot-merge}"
mkdir -p "$state_dir"
record="$state_dir/merges.jsonl"
python3 - "$record" "$stamp" "$repo" "$n" "$head" "$base" "$files" "${TITLE:-$title}" <<'PY'
import json, sys
path, stamp, repo, n, head, base, files, title = sys.argv[1:9]
with open(path, "a", encoding="utf-8") as f:
    f.write(json.dumps({
        "ts": stamp, "repo": repo, "pr": int(n), "head": head, "base": base,
        "files": int(files), "title": title, "by": "merge-pr.sh",
    }) + "\n")
PY
echo "   record: $record"

# --- merge ------------------------------------------------------------------
gh pr merge "$pr" "$method" --delete-branch

# --- verify -----------------------------------------------------------------
final="$(gh pr view "$pr" --json state --jq .state)"
[[ "$final" == "MERGED" ]] || { echo "merge-pr: merged call returned but state is $final" >&2; exit 1; }

git fetch --quiet origin
sha="$(gh pr view "$pr" --json mergeCommit --jq '.mergeCommit.oid // ""')"
echo "== merged: $repo #$pr (${sha:0:12}) =="
