#!/usr/bin/env bash
# Outil opérateur ponctuel ; jamais appelé par install, deploy ou un timer.
set -euo pipefail
umask 077
readonly REPOSITORY=/home/ddd/apps/tempo/repo-jobs
cd "$REPOSITORY"
exec pnpm exec tsx scripts/reset-environment.ts "$@"
