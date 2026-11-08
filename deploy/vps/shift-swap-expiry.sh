#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/assert-active-source.sh"
[ -n "${DATABASE_URL:-}" ] || { echo 'Environnement absent : lancez tempo-shift-swap-expiry.service.' >&2; exit 1; }
cd "$HOME/apps/tempo/repo-jobs"
exec pnpm exec tsx scripts/run-shift-swap-expiry.ts
