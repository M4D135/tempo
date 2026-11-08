#!/usr/bin/env bash
# Clôture annuelle des soldes Tempo (CARRYOVER/EXPIRATION).
# Lancé par le timer systemd ou par « systemctl --user start tempo-closeout.service ».
# Idempotent — rejouable sans effet de bord.

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/assert-active-source.sh"
# Constat X6 : l'environnement vient de l'unité (EnvironmentFile=, sans
# expansion), jamais d'un `source` qui réinterprète $, &, ; ou les espaces.
[ -n "${DATABASE_URL:-}" ] || { echo "Environnement absent : lancez « systemctl --user start tempo-closeout.service »." >&2; exit 1; }
cd "$HOME/apps/tempo/repo-jobs"
exec pnpm exec tsx scripts/close-year.ts
