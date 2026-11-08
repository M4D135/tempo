#!/usr/bin/env bash
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/assert-active-source.sh"
# Constat X6 : l'environnement vient de l'unité (EnvironmentFile=, sans
# expansion), jamais d'un `source` qui réinterprète $, &, ; ou les espaces.
[ -n "${DATABASE_URL:-}" ] || { echo "Environnement absent : lancez « systemctl --user start tempo-projection.service »." >&2; exit 1; }
cd "$HOME/apps/tempo/repo-jobs"
exec pnpm exec tsx scripts/run-projection-alerts.ts
