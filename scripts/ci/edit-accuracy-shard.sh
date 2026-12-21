#!/usr/bin/env bash
# edit-accuracy-shard.sh <i/n>: runs one edit accuracy shard into /tmp/edit-accuracy, then re-runs twice each case
# whose verdict differs from the base branch (/tmp/base-edit-accuracy.json). A slow runner makes the bench exit 75;
# a harness error exits 3, and its cases go on to the re-runs and the gate, which counts them as failed.
set -euo pipefail
export HF_WRITE_TRACE="/tmp/edit-accuracy/write-trace-${1//\//-}.log"
mkdir -p /tmp/edit-accuracy
bench() { bun run --cwd packages/studio test:edit-accuracy -- --grid "$EDIT_ACCURACY_GRID" --jobs 2 --frames shared "$@" || { local code=$?; [ "$code" -eq 3 ] || return "$code"; }; }
bench --shard "$1" --out /tmp/edit-accuracy/run1
mapfile -t FLIPPED < <(node packages/studio/tests/e2e/edit-accuracy/ratchet.mjs flipped \
  /tmp/base-edit-accuracy.json /tmp/edit-accuracy/run1/results.json)
if (( ${#FLIPPED[@]} > 0 )); then
  FILTER="^($(IFS='|'; echo "${FLIPPED[*]}"))$"
  for run in 2 3; do bench --filter "$FILTER" --rerun --out "/tmp/edit-accuracy/run${run}"; done
  # The merge queue's sealed shards measure the same cases as often on the base build (base/), for the gate.
  if [ -f "${EDIT_ACCURACY_BASE_CLI:-}" ]; then
    for run in 1 2 3; do bench --filter "$FILTER" --rerun --cli "$EDIT_ACCURACY_BASE_CLI" --out "/tmp/edit-accuracy/base/run${run}"; done
  fi
fi
