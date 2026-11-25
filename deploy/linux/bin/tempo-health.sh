#!/usr/bin/env bash
# Vérification d'une instance installée : santé, environnement annoncé, HTTPS
# réellement vérifié contre la CA locale, cookie de session Secure, sélecteur
# d'environnement, routes internes fermées, STAGING protégé.
#
# Aucune de ces vérifications ne publie de port : tout se fait depuis les
# conteneurs eux-mêmes. Aucun cookie Secure n'est désactivé pour faire passer un
# test : la CA exportée est utilisée pour une vérification TLS authentique.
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

ORIGIN_HOST="${TEMPO_LAN_HOST}"
ORIGIN_PORT=443
PROXY_IP="$(instance_proxy_ip)"
CA_FILE="${TEMPO_STATE_DIR}/caddy/tempo-lan-root-ca.crt"

for env in prod dev staging; do
  wait_healthy "tempo-${env}" 90 2
  body="$(compose exec -T "tempo-${env}" curl --fail --silent --show-error "http://127.0.0.1:$(instance_app_port "$env")/api/health")" \
    || die "tempo-${env} : /api/health ne répond pas."
  printf '%s' "$body" | grep -q "\"environment\":\"$(instance_runtime_env "$env")\"" \
    || die "tempo-${env} : l'environnement annoncé n'est pas « ${env} » (${body})."
  ok "tempo-${env} : /api/health ok, environnement « ${env} »"
done

# ── HTTPS, avec confiance réelle dans la CA locale ───────────────────────────
[[ -f "$CA_FILE" ]] || die "certificat public de l'autorité absent : ${CA_FILE}"
copy_into_container "$CA_FILE" tempo-prod /tmp/tempo-ca.crt
trap 'remove_from_container tempo-prod /tmp/tempo-ca.crt' EXIT

curl_tls() { # curl_tls SERVICE [ARG...]
  local service="$1"; shift
  compose exec -T "$service" curl --silent --show-error --cacert /tmp/tempo-ca.crt \
    --resolve "${ORIGIN_HOST}:${ORIGIN_PORT}:${PROXY_IP}" "$@"
}

# Le proxy tourne dans son propre conteneur : on l'interroge depuis un
# conteneur applicatif joignable par le réseau commun.
login_probe="$(curl_tls tempo-prod -o /dev/null -w '%{http_code} %{redirect_url}' "https://${ORIGIN_HOST}:${ORIGIN_PORT}/login")" \
  || die "le proxy ne répond pas en HTTPS sur ${ORIGIN_HOST}:${ORIGIN_PORT}."
status="${login_probe%% *}"
login_redirect="${login_probe#* }"
if [[ "$status" == "200" ]]; then
  ok "Proxy : page de connexion servie en HTTPS, certificat vérifié contre la CA locale"
elif [[ "$TEMPO_ADMIN_SETUP" == first-run && "$status" =~ ^30[2378]$ && "$login_redirect" == */premiere-installation ]]; then
  # Aucun compte n'existe encore : Tempo conduit à son assistant de première
  # installation. La page elle-même doit répondre, sinon rien n'est sain.
  setup_status="$(curl_tls tempo-prod -o /dev/null -w '%{http_code}' "https://${ORIGIN_HOST}:${ORIGIN_PORT}/premiere-installation")" \
    || die "le proxy ne répond pas en HTTPS sur ${ORIGIN_HOST}:${ORIGIN_PORT}."
  [[ "$setup_status" == "200" ]] || die "l'assistant de première installation ne répond pas 200 (statut ${setup_status})."
  ok "Proxy : assistant de première installation servi en HTTPS (aucun compte encore créé), certificat vérifié contre la CA locale"
else
  die "le proxy ne répond pas 200 sur la page de connexion (statut ${status})."
fi

# Les routes internes de l'autorité doivent rester invisibles côté client.
internal="$(curl_tls tempo-prod -o /dev/null -w '%{http_code}' "https://${ORIGIN_HOST}:${ORIGIN_PORT}/api/internal/identity/identities/get-status")"
[[ "$internal" == "404" ]] || die "la route interne d'identité répond ${internal} au lieu de 404."
ok "Proxy : /api/internal* fermé (404)"

# L'ancienne route /demo ne retombe jamais sur la production.
demo="$(curl_tls tempo-prod -o /dev/null -w '%{http_code}' "https://${ORIGIN_HOST}:${ORIGIN_PORT}/demo")"
[[ "$demo" == "404" ]] || die "l'ancienne route /demo répond ${demo} au lieu de 404."
ok "Proxy : /demo fermé (404)"

# STAGING reste protégé par une authentification Caddy (décision D2).
staging="$(curl_tls tempo-prod -o /dev/null -w '%{http_code}' \
  -H 'cookie: tempo_runtime=staging' "https://${ORIGIN_HOST}:${ORIGIN_PORT}/login")"
[[ "$staging" == "401" ]] || die "STAGING n'est pas protégé : le proxy répond ${staging} au lieu de 401."
ok "Proxy : STAGING protégé par authentification (401)"

# Le sélecteur d'environnement pose le cookie de routage HttpOnly/Secure.
selector="$(curl_tls tempo-prod -sS -D - -o /dev/null -X POST \
  -H "origin: https://${ORIGIN_HOST}$([[ "$TEMPO_HTTPS_PORT" == "443" ]] || printf ':%s' "$TEMPO_HTTPS_PORT")" \
  "https://${ORIGIN_HOST}:${ORIGIN_PORT}/__tempo/environment/dev")"
printf '%s' "$selector" | tr -d '\r' | grep -qi '^set-cookie: tempo_runtime=dev;.*httponly;.*secure' \
  || die "le sélecteur d'environnement ne pose pas le cookie de routage attendu."
ok "Proxy : sélecteur d'environnement pose un cookie de routage HttpOnly/Secure"

# Un jeton de session émis par l'application doit porter Secure. On ne le
# désactive jamais : la fonction du produit est appelée telle quelle.
compose exec -T tempo-prod node --import tsx -e '
import("@/lib/local-http-development").then((m) => {
  if (!m.secureAuthCookie()) { console.error("cookie Secure désactivé"); process.exit(1); }
}).catch(() => process.exit(1));
' || die "le cookie de session n'est pas Secure : APP_BASE_URL/HTTPS mal configurés."
ok "Cookie de session Secure actif"

compose exec -T tempo-prod sh -c 'rm -f /tmp/tempo-ca.crt' 2>/dev/null || true

"${HERE}/tempo-identity-check.sh" --state-dir "$TEMPO_STATE_DIR"

# Le tableau des conteneurs sert au diagnostic, pas à l'installation sans question.
[[ "${TEMPO_QUIET:-0}" == "1" ]] || compose ps
ok "Instance saine"
