#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
cd "$HOME/apps/tempo/repo-jobs"
source deploy/vps/assert-active-source.sh
# pnpm sort en erreur aussi si le registre est indisponible. Pas de mise à jour.
pnpm audit --prod --audit-level high
