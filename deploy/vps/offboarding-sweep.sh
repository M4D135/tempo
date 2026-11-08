#!/usr/bin/env bash
# Balayage nocturne des utilisateurs désactivés non traités (offboarding).
# Idempotent — chaque utilisateur n'est traité qu'une fois (offboardingProcessedAt).

set -euo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/assert-active-source.sh"
# Constat X6 : l'environnement vient de l'unité (EnvironmentFile=, sans
# expansion), jamais d'un `source` qui réinterprète $, &, ; ou les espaces.
[ -n "${DATABASE_URL:-}" ] || { echo "Environnement absent : lancez « systemctl --user start tempo-offboarding-sweep.service »." >&2; exit 1; }
cd "$HOME/apps/tempo/repo-jobs"
exec pnpm exec tsx scripts/run-offboarding-sweep.ts
