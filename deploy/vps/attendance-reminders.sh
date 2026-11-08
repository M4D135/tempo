#!/usr/bin/env bash
set -euo pipefail
ROOT="$HOME/apps/tempo/repo-jobs"
. "$(dirname "${BASH_SOURCE[0]}")/assert-active-source.sh"
# Constat X6 : l'environnement vient de l'unité (EnvironmentFile=, sans
# expansion), jamais d'un `source` qui réinterprète $, &, ; ou les espaces.
[ -n "${DATABASE_URL:-}" ] || { echo "Environnement absent : lancez « systemctl --user start tempo-attendance-reminders.service »." >&2; exit 1; }
cd "$ROOT"
exec pnpm exec tsx scripts/run-attendance-reminders.ts
