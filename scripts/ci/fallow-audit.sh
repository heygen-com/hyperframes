#!/usr/bin/env bash
set -eu

# Fallow keeps a base snapshot per checkout. Give this audit its own temporary directory.
audit_tmp=$(mktemp -d "${TMPDIR:-/tmp}/fallow.XXXXXXXX")
trap 'rm -rf -- "${audit_tmp:?}"' EXIT
TMPDIR="$audit_tmp" node_modules/.bin/fallow audit --base origin/main --fail-on-issues "$@"
