#!/usr/bin/env bash
# Alerte d'échec d'une tâche planifiée (OnFailure=tempo-alert@%n.service).
# 1. Toujours : une ligne au journal.
# 2. Au mieux : une notification interne, une par unité et par heure
#    (sourceKey), par le service notify de l'application : aux
#    superadministrateurs actifs, ou, s'il n'en existe aucun, aux porteurs de
#    user.manage de chaque organisation (scripts/notify-job-failure.ts). Le
#    script tourne dans le checkout des tâches (repo-jobs, aligné sur la
#    release active) : la release ne contient ni scripts/ ni dépendances. Seules
#    DATABASE_URL et TEMPO_ENV sont lues dans env.prod, la seconde parce que
#    src/server/db.ts refuse la base de production sans TEMPO_ENV=prod.
# 3. Seulement si une URL est fournie hors dépôt : un signal sortant. Sans URL,
#    rien ne sort ; le choix d'un service externe revient à David.
# Aucun fichier d'environnement n'est lu par le shell : une valeur peut
# contenir des « $ » (constat X6).
set -uo pipefail
unit="${1:-inconnue}"
case "$unit" in tempo-*.service) ;; *) echo "tempo-alert: unité refusée ($unit)" >&2; exit 0 ;; esac
echo "tempo-alert: échec de l'unité $unit sur $(hostname) à $(date -Is)" >&2

read_env() { # read_env FICHIER CLÉ → valeur brute, sans interprétation
    [ -r "$1" ] || return 0
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in "$2="*) printf '%s' "${line#*=}"; return 0 ;; esac
    done < "$1"
}

jobs_dir="$HOME/apps/tempo/repo-jobs"
database_url="$(read_env "$HOME/apps/tempo/shared/env.prod" DATABASE_URL)"
tempo_env="$(read_env "$HOME/apps/tempo/shared/env.prod" TEMPO_ENV)"
if [ -n "$database_url" ] && [ -d "$jobs_dir" ]; then
    (cd "$jobs_dir" && TEMPO_ENV="$tempo_env" DATABASE_URL="$database_url" timeout 60 pnpm exec tsx scripts/notify-job-failure.ts "$unit") \
        || echo "tempo-alert: notification interne impossible pour $unit" >&2
fi

alert_url="$(read_env "$HOME/.config/tempo/alert.env" TEMPO_ALERT_URL)"
if [ -n "$alert_url" ]; then
    curl -fsS -m 10 -X POST --data-urlencode "unit=$unit" --data-urlencode "host=$(hostname)" "$alert_url" >/dev/null \
        || echo "tempo-alert: signal sortant impossible pour $unit" >&2
fi
exit 0
