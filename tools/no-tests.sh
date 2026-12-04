#!/usr/bin/env bash
# no-tests.sh — the one rule that keeps unit tests out of this repository.
#
# Tests are replaced by tools/e2e.sh (the live end-to-end check). A test file or a node:test
# import in this tree fails this guard, one line per offender. Invoked by `pnpm lint` and at
# the start of tools/e2e.sh.
set -uo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"

# Tracked and untracked files, minus gitignored ones (node_modules, .build-*): a test file
# fails here the moment it is written, before it is ever committed.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  files="$(git ls-files --cached --others --exclude-standard)"
else
  files="$(find . -type f -not -path './.git/*' -not -path '*/node_modules/*' | sed 's|^\./||')"
fi

offenders=""
named=""
while IFS= read -r file; do
  case "$file" in
    *.test.ts | *.test.tsx | *.test.mjs | *.test.js | test_*.py | */test_*.py)
      offenders="$offenders$file\n"
      named="$named$file\n" ;;
  esac
done <<< "$files"

# A mention of node:test in any script file is a test even when the file is not named like one.
while IFS= read -r file; do
  case "$file" in
    *.ts | *.tsx | *.mts | *.cts | *.js | *.mjs | *.cjs)
      printf '%b' "$named" | grep -qxF "$file" && continue
      if grep -q 'node:test' "$file" 2>/dev/null; then
        offenders="$offenders$file (mentions node:test)\n"
      fi ;;
  esac
done <<< "$files"

if [ -n "$offenders" ]; then
  printf '%b' "$offenders" | while IFS= read -r line; do
    [ -n "$line" ] && printf 'no-tests: %s — tests are replaced by tools/e2e.sh, the live end-to-end check; delete this file.\n' "$line"
  done
  exit 1
fi
echo "no-tests: clean (tests are replaced by tools/e2e.sh)"
