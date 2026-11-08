#!/usr/bin/env bash
# Applicateur PARTAGÉ des vhosts runtime de Caddy (compte ddd, sans root).
#
# Construit : /etc/caddy/Caddyfile (base, root) + tous les blocs de
# ~/apps/caddy-shared/vhosts.d/*.Caddyfile, adapte en JSON, active l'émission
# ACME pour chaque domaine géré, compare à la config vivante et charge via
# l'API locale de Caddy si nécessaire.
#
# ⚠️ Ce script REMPLACE l'applicateur mono-application de VIGIE
# (vigie-caddy-apply.timer doit rester désactivé) : deux applicateurs
# indépendants s'écraseraient mutuellement toutes les 60 secondes.
# Le bloc VIGIE est inclus via le symlink vhosts.d/s.estrasse.fr.Caddyfile
# → /home/ddd/apps/vigie-sante/current/deploy/vps/s.estrasse.fr.Caddyfile,
# qui suit automatiquement les releases VIGIE.
#
# Un administrateur root peut rendre les vhosts persistants dans
# /etc/caddy/Caddyfile puis ajouter le marqueur SHARED-VHOSTS-PERSISTENT
# pour désactiver ce relais.

set -euo pipefail

readonly SOURCE_CADDYFILE=/etc/caddy/Caddyfile
readonly VHOSTS_DIR="$HOME/apps/caddy-shared/vhosts.d"
readonly CADDY_API=http://127.0.0.1:2019
readonly ACME_EMAIL=admin@vps-8c0a93cf.vps.ovh.net

if grep -Fq '# SHARED-VHOSTS-PERSISTENT' "$SOURCE_CADDYFILE"; then
    exit 0
fi

# Domaines gérés = noms de fichiers *.Caddyfile
domains=()
blocks=()
for f in "$VHOSTS_DIR"/*.Caddyfile; do
    [ -e "$f" ] || continue
    base=$(basename "$f" .Caddyfile)
    # Refus si le vhost est déjà persistant dans le Caddyfile de base
    if grep -Eq "^[[:space:]]*${base//./\\.}[[:space:]]*\\{" "$SOURCE_CADDYFILE"; then
        printf 'Caddy: vhost %s déjà persistant dans %s sans marqueur; refus.\n' \
            "$base" "$SOURCE_CADDYFILE" >&2
        exit 1
    fi
    domains+=("$base")
    blocks+=("$f")
done

if [ "${#domains[@]}" -eq 0 ]; then
    echo 'Caddy: aucun vhost dans vhosts.d — rien à faire.' >&2
    exit 0
fi

work_dir=$(mktemp -d /tmp/caddy-shared-apply.XXXXXX)
trap 'rm -rf -- "$work_dir"' EXIT

cp "$SOURCE_CADDYFILE" "$work_dir/Caddyfile"
printf '\n# -- vhosts géres au runtime (caddy-shared-apply) --------------------\n' \
    >>"$work_dir/Caddyfile"
for f in "${blocks[@]}"; do
    printf '\n' >>"$work_dir/Caddyfile"
    cat "$f" >>"$work_dir/Caddyfile"
done

# Le fichier assemblé est temporaire et ne modifie jamais le Caddyfile root.
# Le formater avant l'adaptation évite un warning à chaque passage du timer.
/usr/bin/caddy fmt --overwrite "$work_dir/Caddyfile"

/usr/bin/caddy adapt \
    --config "$work_dir/Caddyfile" \
    --adapter caddyfile \
    >"$work_dir/config.json"

# Le Caddyfile de base désactive l'auto-HTTPS et charge des certificats
# statiques : on déclare explicitement les sujets gérés par ACME.
#
# L'adaptateur file_server ajoute automatiquement le chemin du Caddyfile à
# chaque liste `hide`. Sans normalisation, le chemin mktemp change à chaque
# exécution et la comparaison avec la configuration vivante déclenche un
# /load inutile toutes les minutes. On remplace uniquement ce chemin généré
# par le chemin stable du Caddyfile source (qui reste ainsi masqué lui aussi).
python3 - \
    "$work_dir/config.json" \
    "$work_dir/Caddyfile" \
    "$SOURCE_CADDYFILE" \
    "$ACME_EMAIL" \
    "${domains[@]}" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
generated_caddyfile = sys.argv[2]
stable_caddyfile = sys.argv[3]
email = sys.argv[4]
domains = sys.argv[5:]
config = json.loads(path.read_text())


def normalize_generated_hide(value):
    if isinstance(value, dict):
        for key, child in value.items():
            if key == "hide" and isinstance(child, list):
                value[key] = [
                    stable_caddyfile if item == generated_caddyfile else item
                    for item in child
                ]
            else:
                normalize_generated_hide(child)
    elif isinstance(value, list):
        for child in value:
            normalize_generated_hide(child)


normalize_generated_hide(config)

tls = config.setdefault("apps", {}).setdefault("tls", {})
certificates = tls.setdefault("certificates", {})
certificates["automate"] = domains
automation = tls.setdefault("automation", {})
policies = automation.setdefault("policies", [])
policies.insert(
    0,
    {
        "subjects": domains,
        "issuers": [
            {"module": "acme", "email": email},
            {
                "module": "acme",
                "ca": "https://acme.zerossl.com/v2/DV90",
                "email": email,
            },
        ],
    },
)

servers = config["apps"]["http"]["servers"]
for server in servers.values():
    if ":443" not in server.get("listen", []):
        continue
    connection_policies = server.setdefault("tls_connection_policies", [])
    connection_policies.insert(0, {"match": {"sni": domains}})

path.write_text(json.dumps(config, separators=(",", ":")) + "\n")
PY

if curl --fail --silent --show-error \
    --connect-timeout 3 --max-time 10 \
    "$CADDY_API/config/" >"$work_dir/live-config.json" \
    && python3 - "$work_dir/live-config.json" "$work_dir/config.json" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as live_stream:
    live = json.load(live_stream)
with open(sys.argv[2], encoding="utf-8") as desired_stream:
    desired = json.load(desired_stream)
raise SystemExit(0 if live == desired else 1)
PY
then
    exit 0
fi

curl --fail --silent --show-error \
    --request POST \
    --header 'Content-Type: application/json' \
    --data-binary "@$work_dir/config.json" \
    "$CADDY_API/load" \
    >/dev/null
echo "Caddy: configuration rechargée (${domains[*]})."
