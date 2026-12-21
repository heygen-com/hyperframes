#!/usr/bin/env bash

set -u

max_attempts=3
retry_delay_seconds="${HF_BUN_INSTALL_RETRY_DELAY_SECONDS:-5}"
# A registry request that never answers leaves `bun install` waiting with no error (7 to 23 min seen in CI);
# a normal install takes about 15 s.
attempt_seconds="${HF_BUN_INSTALL_ATTEMPT_SECONDS:-120}"

# GNU timeout runs the attempt in its own process group and signals the whole group, so install scripts go too.
limit=()
if timeout --version 2>/dev/null | grep -q coreutils; then
  limit=(timeout --kill-after=10 "$attempt_seconds")
else
  echo "::notice::No GNU timeout on this runner; Bun install attempts are not time-limited."
fi

for ((attempt = 1; attempt <= max_attempts; attempt += 1)); do
  if ${limit[@]+"${limit[@]}"} bun install --frozen-lockfile "$@"; then
    exit 0
  else
    install_status=$?
  fi

  if ((install_status == 124 || install_status == 137)); then
    echo "::warning::Bun dependency install did not finish in ${attempt_seconds}s."
    # Bun moves a package into its cache only once it is fully extracted, but a stopped attempt can leave
    # node_modules half linked, and the next attempt would trust it.
    rm -rf node_modules packages/*/node_modules
  fi

  if ((attempt == max_attempts)); then
    echo "::error::Bun dependency install failed after ${max_attempts} attempts."
    exit "$install_status"
  fi

  next_attempt=$((attempt + 1))
  echo "::warning::Bun dependency install failed; retrying dependency install (attempt ${next_attempt}/${max_attempts})."
  sleep "$((retry_delay_seconds * attempt))"
done
