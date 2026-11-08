#!/usr/bin/env bash
# Met en place l'autorité d'identité commune PROD ↔ DEV sur l'instance locale.
#
# Rôles déclarés par l'exploitant, jamais par le navigateur :
#   PROD  : hôte du magasin IdentitySubject (seul à l'écrire) ;
#   DEV   : client, jeton de LECTURE uniquement ;
#   STAGING : reste en mode local, protégé (décision D2).
#
# Le jeton de lecture est PARTAGÉ entre PROD et PROD/DEV : des jetons de lecture
# différents rendraient le jeton configuré sur DEV invérifiable par l'hôte.
#
# Idempotent : les jetons déjà en place sont réutilisés ; rejouer ce script ne
# régénère rien, ne fait tourner aucun jeton, ne modifie aucune empreinte, aucun
# sujet d'identité ni aucune session active.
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

SECRETS_DIR="${TEMPO_STATE_DIR}/secrets"
READ_TOKEN="$(secret_value "${SECRETS_DIR}/env.secrets" IDENTITY_READ_TOKEN)"
HOST_TOKEN="$(secret_value "${SECRETS_DIR}/env.secrets" IDENTITY_HOST_TOKEN)"
[[ "$READ_TOKEN" != "$HOST_TOKEN" ]] || die "Jeton de lecture identique au jeton d'écriture : configuration refusée."

# ── 1. Les trois processus doivent porter la configuration attendue ──────────
read_key() { sed -n "s/^$2=//p" "$1" | tail -n1 | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; }

prod_mode="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY)"
prod_host="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY_HOST)"
prod_read="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_AUTHORITY_TOKEN)"
prod_write="$(read_key "${SECRETS_DIR}/env.prod" TEMPO_IDENTITY_HOST_TOKEN)"
dev_mode="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY)"
dev_host="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_HOST)"
dev_read="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_TOKEN)"
dev_write="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_HOST_TOKEN)"
dev_url="$(read_key "${SECRETS_DIR}/env.dev" TEMPO_IDENTITY_AUTHORITY_URL)"

[[ "$prod_mode" == "shared" ]] || die "PROD n'est pas déclaré en mode partagé."
[[ "$prod_host" == "1" ]]      || die "PROD n'est pas déclaré comme hôte du magasin."
[[ "$dev_mode" == "shared" ]]  || die "DEV n'est pas déclaré en mode partagé."
case "$(printf '%s' "$dev_host" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on) die "DEV est déclaré hôte du magasin : il doit être client." ;;
esac
[[ -n "$prod_read" ]]  || die "Aucun jeton de lecture configuré sur PROD : l'autorité répondrait 503."
[[ -n "$prod_write" ]] || die "Aucun jeton d'écriture configuré sur PROD."
[[ -n "$dev_read" ]]   || die "Aucun jeton de lecture configuré sur DEV."
[[ "$dev_read" == "$prod_read" ]] || die "Jeton de lecture différent entre PROD et DEV : l'authentification DEV échouerait."
[[ "$dev_read" != "$prod_write" ]] || die "Jeton de lecture identique au jeton d'écriture."
[[ -z "$dev_write" ]]  || die "DEV détient un jeton d'écriture sur le magasin commun."
# Contrat du client d'autorité (src/server/identity/authority.ts :: rawPost) :
# la valeur configurée est une BASE à laquelle le produit ajoute « /authenticate »
# et « /identities/get-status ». Sans le préfixe, le client appelle une route
# inexistante : le mode partagé tombe en panne technique alors qu'une sonde
# manuelle bien formée, elle, passerait. La vérification porte donc sur la base
# COMPLÈTE, et une configuration héritée de l'ancienne valeur est refusée plutôt
# que réécrite : ce script n'écrit dans aucun fichier d'environnement.
AUTHORITY_BASE="$(state_get authorityUrl)"
[[ "$dev_url" == "$AUTHORITY_BASE" ]] \
  || die "URL d'autorité de DEV inattendue : « ${dev_url} ». Attendue : « ${AUTHORITY_BASE} » (le préfixe /api/internal/identity fait partie de la valeur, car le client du produit y ajoute lui-même /authenticate et /identities/get-status). Corrigez l'état d'instance et relancez le rendu ; rien n'a été modifié automatiquement."

# ── 2. Préparation réelle du magasin de l'hôte ───────────────────────────────
# Le script versionné du dépôt fait le travail ; aucune réinvention ici.
# --dry-run ne suffit pas : la préparation doit réellement rattacher les comptes
# actifs existants à un sujet, sinon rien ne peut s'authentifier en mode partagé.
info "Préparation du magasin d'identités de l'hôte (PROD)"
export TEMPO_IDENTITY_HOST_TOKEN="$HOST_TOKEN"
compose run --rm --no-deps \
  -e TEMPO_IDENTITY_HOST_TOKEN \
  tempo-prod node --import tsx scripts/migrate-identity-host.ts \
  || die "Préparation du magasin d'identités refusée (conflit ou panne)."
unset TEMPO_IDENTITY_HOST_TOKEN

# ── 3. Rechargement des trois processus, puis preuve d'authentification ──────
compose up -d tempo-prod tempo-dev tempo-staging >/dev/null
for env in prod dev staging; do
  wait_healthy "tempo-${env}" 90 2
done

# ── 3. Rechargement des trois processus, puis preuve d'authentification ──────
# Preuve PRÉALABLE À PUBLICATION uniquement : le proxy n'est pas encore publié à
# ce stade de l'installation. La fermeture publique est assertie par
# tempo-identity-check.sh --phase post, une fois le proxy démarré. Aucune garde
# n'est sautée : les deux preuves ont lieu, chacune quand elle a un sens.
"${HERE}/tempo-identity-check.sh" --state-dir "$TEMPO_STATE_DIR" --phase pre
ok "Autorité d'identité commune vérifiée (DEV authentifié auprès de PROD)"
