#!/usr/bin/env bash
# Exporte UNIQUEMENT le certificat public de la CA locale de Caddy, pour que les
# postes du LAN fassent confiance à l'instance.
#
# La clé privée de l'autorité ne sort JAMAIS du volume : ce script ne copie que
# root.crt et intermediate.crt, refuse tout chemin contenant « .key », échoue si
# le certificat est absent, et vérifie les permissions du résultat.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "${HERE}/../lib/common.sh"

while (( $# )); do
  case "$1" in
    --state-dir) TEMPO_STATE_DIR="${2:?}"; shift ;;
    *) die "Option inconnue : $1" ;;
  esac
  shift
done
[[ -n "$TEMPO_STATE_DIR" ]] || die "--state-dir requis."
state_load
state_export

OUT_DIR="${TEMPO_STATE_DIR}/caddy"
install -d -m 0755 "$OUT_DIR"
CONTAINER="$(compose ps -q proxy)"
[[ -n "$CONTAINER" ]] || die "Conteneur proxy introuvable : impossible d'exporter la CA."

exported=0
for name in root.crt intermediate.crt; do
  src="/data/caddy/pki/authorities/local/${name}"
  case "$src" in
    *.key) die "chemin refusé : une clé privée ne doit jamais être exportée" ;;
  esac
  if docker exec "$CONTAINER" test -f "$src" 2>/dev/null; then
    docker exec "$CONTAINER" cat "$src" >"${OUT_DIR}/${name}"
    chmod 0644 "${OUT_DIR}/${name}"
    exported=$(( exported + 1 ))
    ok "Certificat public exporté : ${OUT_DIR}/${name}"
  fi
done
(( exported > 0 )) || die "aucun certificat public trouvé dans le volume du proxy : l'autorité locale n'est pas encore amorcée."

# Le certificat racine doit être lisible par curl : on le vérifie réellement.
openssl x509 -in "${OUT_DIR}/root.crt" -noout -subject >/dev/null 2>&1 \
  || die "le certificat exporté n'est pas un certificat X.509 lisible."
install -m 0644 "${OUT_DIR}/root.crt" "${OUT_DIR}/tempo-lan-root-ca.crt"

# Filet de sécurité : aucune clé privée ne doit traîner dans le dossier d'export.
if find "$OUT_DIR" -maxdepth 1 -type f -name '*.key' | grep -q .; then
  find "$OUT_DIR" -maxdepth 1 -type f -name '*.key' -delete
  die "une clé privée avait été copiée par erreur : supprimée. Signalez ce comportement."
fi

# En installation sans question, l'écran final dit l'essentiel ; ce mode d'emploi
# par système reste donné par le menu (« Exporter le certificat »).
[[ "${TEMPO_QUIET:-0}" != "1" ]] || exit 0
cat <<EOF

Pour faire confiance à l'instance depuis un poste du LAN :
  Debian/Ubuntu : sudo cp ${OUT_DIR}/tempo-lan-root-ca.crt /usr/local/share/ca-certificates/tempo-lan.crt && sudo update-ca-certificates
  Windows       : importez ${OUT_DIR}/tempo-lan-root-ca.crt dans « Autorités de certification racines de confiance »
  macOS         : sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${OUT_DIR}/tempo-lan-root-ca.crt

Il s'agit du certificat PUBLIC de l'autorité locale. La clé privée reste dans le
volume du proxy et n'est jamais copiée ici.
EOF
