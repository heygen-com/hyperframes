#!/usr/bin/env bash
# Prepares a base worktree for the Studio timeline viewport gate's head-vs-base comparison.
# Reuses prebuilt workspace package outputs when none of those packages changed since base.
set -euo pipefail

base_dir="${1:?base worktree path required}"
workspace="${GITHUB_WORKSPACE:-$(pwd)}"
base="$(git cat-file -p HEAD | awk '/^parent /{print $2; exit}')"
if [ -z "$base" ]; then
  echo "FAIL: HEAD has no parent commit to compare against" >&2
  exit 1
fi

git fetch --no-tags --depth=1 origin "$base"
GIT_LFS_SKIP_SMUDGE=1 git worktree add --detach "$base_dir" "$base"

prereqs=(bun.lock package.json tsconfig.json packages/parsers packages/lint packages/studio-server packages/core)
reuse_prereqs=0
if git diff --quiet "$base" HEAD -- "${prereqs[@]}"; then
  reuse_prereqs=1
fi

(
  cd "$base_dir"
  PUPPETEER_SKIP_DOWNLOAD=true bash scripts/ci/install-workspace-dependencies.sh
  if (( reuse_prereqs == 1 )); then
    for pkg in parsers lint studio-server core; do
      mkdir -p "packages/${pkg}/dist"
      cp -R "${workspace}/packages/${pkg}/dist/." "packages/${pkg}/dist/"
    done
    if [ -d "${workspace}/packages/core/src/generated" ]; then
      mkdir -p packages/core/src/generated
      cp -R "${workspace}/packages/core/src/generated/." packages/core/src/generated/
    fi
  else
    bun run --filter '@hyperframes/{parsers,lint,studio-server}' build
    bun run --cwd packages/core build
  fi
  mkdir -p packages/studio/data
  cp -R "${workspace}/packages/studio/data/." packages/studio/data/
)
