#!/usr/bin/env bash
# Valide le vhost Tempo candidat AVANT la bascule de release (constat X7) : ce
# Caddy est partagé avec une autre application, une erreur de syntaxe dans le
# bloc Tempo bloquerait l'applicateur pour tout le monde. Le fichier est
# assemblé comme apply-vhosts.sh (Caddyfile racine, puis vhosts.d où le
# candidat remplace l'ancien bloc Tempo), avec les variables d'accès chargées.
# Usage : validate-vhost.sh <vhost candidat>
set -euo pipefail

candidate="${1:?vhost candidat requis}"
readonly root_caddyfile="${CADDY_ROOT_FILE:-/etc/caddy/Caddyfile}"
readonly vhosts_dir="$HOME/apps/caddy-shared/vhosts.d"
readonly env_file="$HOME/.config/tempo/nonprod-auth.env"
readonly caddy_bin="${CADDY_BIN:-/usr/bin/caddy}"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp "$root_caddyfile" "$work/Caddyfile"
for f in "$vhosts_dir"/*.Caddyfile; do
    [ -e "$f" ] || continue
    case "$(basename "$f")" in tempo.estrasse.fr.Caddyfile|staging.estrasse.fr.Caddyfile) continue ;; esac
    printf '\n' >>"$work/Caddyfile"
    cat "$f" >>"$work/Caddyfile"
done
printf '\n' >>"$work/Caddyfile"
cat "$candidate" >>"$work/Caddyfile"

# Lecture ligne à ligne, jamais par le shell : une empreinte bcrypt contient
# des « $ » (constat X6).
env_args=()
if [ -r "$env_file" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in TEMPO_NONPROD_USER=*|TEMPO_NONPROD_HASH=*) env_args+=("$line") ;; esac
    done <"$env_file"
fi
env ${env_args[@]+"${env_args[@]}"} "$caddy_bin" adapt --config "$work/Caddyfile" --adapter caddyfile >/dev/null
