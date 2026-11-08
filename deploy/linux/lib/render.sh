#!/usr/bin/env bash
# Rendu des fichiers d'environnement d'une instance Tempo locale.
#
# Fichier SÉPARÉ volontairement : l'installateur et la suite de tests appellent
# exactement le même code. Un test qui reproduirait la logique de rendu ne
# prouverait rien.
#
# Contrat : aucun gabarit ne sort avec un jeton __NOM__ non résolu, et aucune
# valeur vide n'est acceptée pour une clé obligatoire.

# Remplace chaque __CLÉ__ du gabarit par la valeur associée dans le tableau
# passé en argument. Découpe au PREMIER « | » : les valeurs peuvent donc contenir
# « = » (URL de base, jetons) sans ambiguïté.
render_substitute() { # render_substitute GABARIT PAIRS...
  local template="$1"; shift
  local pair key value
  for pair in "$@"; do
    [[ "$pair" == *"|"* ]] || die "jeton mal formé (attendu CLÉ|VALEUR) : ${pair}"
    key="${pair%%|*}"
    value="${pair#*|}"
    [[ "$key" =~ ^[A-Z0-9_]+$ ]] || die "nom de jeton invalide : ${key}"
    template="${template//__${key}__/${value}}"
  done
  printf '%s' "$template"
}

assert_no_placeholder() { # assert_no_placeholder ENV CONTENU
  local env="$1" content="$2" leftovers
  if printf '%s' "$content" | grep -q '__[A-Z0-9_]*__'; then
    leftovers="$(printf '%s' "$content" | grep -o '__[A-Z0-9_]*__' | sort -u | tr '\n' ' ')"
    die "gabarit ${env} : jetons non résolus (${leftovers})"
  fi
}

# Valeurs communes aux trois environnements, calculées une fois.
render_common_pairs() {
  local env="${1:-prod}"
  printf '%s\n' \
    "PORT|$(instance_app_port "$env")" \
    "DB_HOST|$(instance_db_host)" \
    "API_RATE_LIMIT_MAX|300"
}

# Invariants d'un environnement applicatif, vérifiés sur le CONTENU réellement
# présent. Appelée aussi sur un fichier déjà en place : conserver un fichier sans
# le contrôler laisserait tourner une instance mal configurée.
check_app_invariants() { # check_app_invariants ENV CONTENU
  local env="$1" content="$2" origin
  origin="$(tempo_public_origin)"
  local db_url
  db_url="$(printf '%s\n' "$content" | sed -n 's/^DATABASE_URL=//p')"
  [[ "$db_url" == "postgresql://tempo_${env}:"*"@$(instance_db_host):5432/$(instance_db "$env")?schema=public&sslmode=disable" ]] || die "rendu ${env} : hôte ou base de données différents de l'instance."
  printf '%s\n' "$content" | grep -qx "PORT=$(instance_app_port "$env")" || die "rendu ${env} : port interne incorrect."
  printf '%s' "$content" | grep -q "^TEMPO_ENV=$(instance_runtime_env "$env")$" || die "rendu ${env} : TEMPO_ENV absent ou erroné."
  printf '%s' "$content" | grep -q "^DATABASE_URL=postgresql://tempo_${env}:" || die "rendu ${env} : DATABASE_URL ne cible pas tempo_${env}."
  printf '%s' "$content" | grep -q "^APP_BASE_URL=${origin}$" || die "rendu ${env} : APP_BASE_URL ≠ ${origin}."
  printf '%s' "$content" | grep -q "^TEMPO_RESET_ENABLED=0$" || die "rendu ${env} : la réinitialisation n'est pas désarmée."
  printf '%s' "$content" | grep -q "^SESSION_COOKIE_NAME=tempo_${env}_session$" || die "rendu ${env} : nom de cookie de session incorrect."
  printf '%s' "$content" | grep -Eq '^TEMPO_DISABLED_JOBS=\*$' || die "rendu ${env} : les tâches périodiques ne sont pas désactivées."

  case "$env" in
    prod)
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY=shared$' || die "rendu prod : le magasin commun n'est pas déclaré."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY_HOST=1$' || die "rendu prod : l'hôte du magasin n'est pas déclaré."
      printf '%s' "$content" | grep -Eq '^TEMPO_IDENTITY_HOST_TOKEN=.+' || die "rendu prod : aucun jeton d'écriture."
      printf '%s' "$content" | grep -Eq '^TEMPO_IDENTITY_AUTHORITY_TOKEN=.+' || die "rendu prod : aucun jeton de lecture."
      printf '%s' "$content" | grep -q '^TEMPO_DEV_ADMIN_PASSWORD=$' || die "rendu prod : le mot de passe dev ne doit pas y figurer."
      ;;
    dev)
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY=shared$' || die "rendu dev : le magasin commun n'est pas déclaré."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY_HOST=0$' || die "rendu dev : ne doit pas être hôte du magasin."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_HOST_TOKEN=$' || die "rendu dev : ne doit pas détenir le jeton d'écriture."
      # Client : une URL d'autorité réelle, sinon le mode partagé retombe en local.
      # La valeur attendue est la BASE complétée du préfixe des routes internes :
      # le client du produit (src/server/identity/authority.ts :: rawPost) ajoute
      # lui-même « /authenticate » et « /identities/get-status » à cette base.
      # Une simple origine ferait appeler au client une route inexistante.
      printf '%s' "$content" | grep -q "^TEMPO_IDENTITY_AUTHORITY_URL=${TEMPO_AUTHORITY_URL:-http://tempo-prod:3000/api/internal/identity}$" \
        || die "rendu dev : URL d'autorité absente ou différente de ${TEMPO_AUTHORITY_URL:-http://tempo-prod:3000/api/internal/identity} (elle doit inclure le préfixe /api/internal/identity)."
      printf '%s' "$content" | grep -Eq '^TEMPO_IDENTITY_AUTHORITY_TOKEN=.+' || die "rendu dev : aucun jeton de lecture."
      printf '%s' "$content" | grep -Eq '^TEMPO_DEV_ADMIN_PASSWORD=.+' || die "rendu dev : aucun mot de passe d'admin local."
      printf '%s' "$content" | grep -q "^TEMPO_DEV_ADMIN_ORG=${TEMPO_ORGANIZATION}$" || die "rendu dev : organisation cible absente."
      printf '%s' "$content" | grep -q "^TEMPO_DEV_SELF_PROVISION_ORG=${TEMPO_ORGANIZATION}$" || die "rendu dev : organisation d'ouverture absente."
      ;;
    staging)
      # Décision D2 : STAGING reste LOCAL. Le lui faire partager le magasin de
      # PROD avec une URL vide le ferait retomber en local par accident, avec
      # une configuration qui prétend le contraire.
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY=local$' || die "rendu staging : doit rester en mode local."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY_HOST=0$' || die "rendu staging : ne doit pas être hôte du magasin."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY_URL=$' || die "rendu staging : une URL d'autorité ne doit pas être déclarée."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_AUTHORITY_TOKEN=$' || die "rendu staging : ne doit pas détenir de jeton de lecture."
      printf '%s' "$content" | grep -q '^TEMPO_IDENTITY_HOST_TOKEN=$' || die "rendu staging : ne doit pas détenir le jeton d'écriture."
      printf '%s' "$content" | grep -q '^TEMPO_DEV_ADMIN_PASSWORD=$' || die "rendu staging : le mot de passe dev ne doit pas y figurer."
      ;;
  esac
}

# Origine publique réellement servie : le port choisi par l'exploitant apparaît
# ici, alors que Caddy écoute en 443 à l'intérieur du conteneur.
tempo_public_origin() {
  local origin="https://${TEMPO_LAN_HOST}"
  [[ "${TEMPO_HTTPS_PORT}" == "443" ]] || origin="https://${TEMPO_LAN_HOST}:${TEMPO_HTTPS_PORT}"
  printf '%s' "$origin"
}

render_app_env() { # render_app_env ENV SORTIE
  local env="$1" out="$2" template content upper origin
  [[ "$env" =~ ^(prod|dev|staging)$ ]] || die "environnement inconnu : ${env}"
  [[ -n "${TEMPO_LAN_HOST:-}" ]] || die "TEMPO_LAN_HOST absent de l'état d'instance."
  [[ -n "${TEMPO_HTTPS_PORT:-}" ]] || die "TEMPO_HTTPS_PORT absent de l'état d'instance."
  [[ -n "${TEMPO_ORGANIZATION:-}" ]] || die "TEMPO_ORGANIZATION absent de l'état d'instance."

  template="$(cat "${TEMPO_PACK_DIR}/templates/env.app.example")"
  upper="$(printf '%s' "$env" | tr '[:lower:]' '[:upper:]')"
  origin="$(tempo_public_origin)"

  # Les secrets sont résolus AVANT la substitution, par affectation simple.
  # Un « local x=$(…) » ne propagerait pas l'échec de « die » : un secret absent
  # rendrait silencieusement un fichier vide au lieu d'arrêter l'installation.
  local store="${TEMPO_SECRETS_DIR}/env.secrets"
  local db_password sso_secret mail_secret next_key
  local identity_mode="shared" host_flag=0 authority_url="" client_token="" host_token=""
  local dev_password="" dev_org="" dev_selfprovision=""
  db_password="$(secret_value "$store" "${upper}_DB_PASSWORD")"
  sso_secret="$(secret_value "$store" "SSO_SECRET_KEY_${upper}")"
  mail_secret="$(secret_value "$store" "MAIL_ACTION_SECRET_${upper}")"
  next_key="$(secret_value "$store" "NEXT_KEY_${upper}")"

  case "$env" in
    prod)
      identity_mode="shared"; host_flag=1
      authority_url=""
      client_token="${TEMPO_IDENTITY_READ_TOKEN}"
      host_token="${TEMPO_IDENTITY_HOST_TOKEN}"
      ;;
    dev)
      identity_mode="shared"; host_flag=0
      authority_url="${TEMPO_AUTHORITY_URL:-http://tempo-prod:3000/api/internal/identity}"
      client_token="${TEMPO_IDENTITY_READ_TOKEN}"
      # Le mot de passe du compte admin local ne vit QUE dans le processus de
      # développement : l'exposer aussi dans prod et staging n'apporte rien.
      dev_password="$(secret_value "$store" DEV_ADMIN_PASSWORD)"
      dev_org="$TEMPO_ORGANIZATION"
      dev_selfprovision="$TEMPO_ORGANIZATION"
      ;;
    staging)
      identity_mode="local"; host_flag=0
      ;;
  esac

  content="$(render_substitute "$template" \
    "TEMPO_ENV|$(instance_runtime_env "$env")" \
    "PORT|$(instance_app_port "$env")" \
    "DB_USER|tempo_${env}" \
    "DB_NAME|$(instance_db "$env")" \
    "DB_HOST|$(instance_db_host)" \
    "DB_PASSWORD|${db_password}" \
    "TEMPO_PUBLIC_ORIGIN|${origin}" \
    "SESSION_COOKIE_NAME|tempo_${env}_session" \
    "SSO_SECRET_KEY|${sso_secret}" \
    "MAIL_ACTION_SECRET|${mail_secret}" \
    "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY|${next_key}" \
    "IDENTITY_MODE|${identity_mode}" \
    "IDENTITY_HOST_FLAG|${host_flag}" \
    "IDENTITY_AUTHORITY_URL|${authority_url}" \
    "IDENTITY_CLIENT_TOKEN|${client_token}" \
    "IDENTITY_HOST_TOKEN|${host_token}" \
    "DEV_ADMIN_LOGIN|${TEMPO_DEV_ADMIN_LOGIN}" \
    "DEV_ADMIN_PASSWORD|${dev_password}" \
    "DEV_ADMIN_ORG|${dev_org}" \
    "DEV_SELF_PROVISION_ORG|${dev_selfprovision}" \
  )"
  assert_no_placeholder "$env" "$content"
  check_app_invariants "$env" "$content"

  if [[ -e "$out" ]]; then
    # Le fichier existant est CONSERVÉ mais CONTRÔLÉ : une instance déjà
    # installée ne doit pas tourner avec une configuration silencieusement fausse.
    local persisted
    persisted="$(cat "$out")"
    assert_no_placeholder "$env (existant)" "$persisted"
    check_app_invariants "$env" "$persisted"
    warn "fichier d'environnement existant conservé et validé : ${out}"
    return 0
  fi
  install -d -m 0700 "$(dirname "$out")"
  ( umask 077; printf '%s\n' "$content" >"$out" )
  chmod 0600 "$out"
  ok "rendu : $(basename "$out")"
}

# Exige une seule affectation canonique par clé gérée. Les points de l'hôte
# sont des caractères littéraux ; une seconde définition (même identique)
# rendrait la valeur chargée par Compose ambiguë.
check_proxy_invariants() { # check_proxy_invariants CONTENU ORIGINE
  local content="$1" origin="$2" expected key actual
  for expected in \
    "TEMPO_SITE_ADDRESS=${TEMPO_LAN_HOST}:443" \
    "TEMPO_HTTP_SITE_ADDRESS=${TEMPO_LAN_HOST}:80" \
    "TEMPO_DEFAULT_SNI=${TEMPO_LAN_HOST}" \
    "TEMPO_PUBLIC_ORIGIN=${origin}" \
    "TEMPO_PROD_UPSTREAM=$(instance_upstream prod)" \
    "TEMPO_DEV_UPSTREAM=$(instance_upstream dev)" \
    "TEMPO_STAGING_UPSTREAM=$(instance_upstream staging)"; do
    key="${expected%%=*}"
    actual="$(printf '%s\n' "$content" | awk -v key="$key" '
      $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "([[:space:]]*[=:]|[[:space:]]*$)" { print }
    ')"
    [[ "$actual" == "$expected" ]] \
      || die "rendu proxy : ${key} absente, répétée ou différente de la valeur attendue."
  done
}

render_proxy_env() { # render_proxy_env SORTIE
  local out="$1" template content origin
  [[ -n "${TEMPO_HTTP_PORT:-}" ]] || die "TEMPO_HTTP_PORT absent de l'état d'instance."
  template="$(cat "${TEMPO_PACK_DIR}/templates/env.proxy.example")"
  origin="$(tempo_public_origin)"
  # Le proxy ÉCOUTE en 443 et 80 À L'INTÉRIEUR du conteneur : ce sont ces ports
  # que porte l'étiquette de site Caddy. Le port choisi par l'exploitant n'apparaît
  # que dans l'Origine publique, parce que Compose fait la correspondance
  # « port externe -> 443 ». Mettre le port externe dans l'adresse d'écoute
  # faisait écouter Caddy sur un port que personne ne joignait.
  content="$(render_substitute "$template" \
    "TEMPO_SITE_ADDRESS|${TEMPO_LAN_HOST}:443" \
    "TEMPO_HTTP_SITE_ADDRESS|${TEMPO_LAN_HOST}:80" \
    "TEMPO_DEFAULT_SNI|${TEMPO_LAN_HOST}" \
    "TEMPO_PUBLIC_ORIGIN|${origin}" \
    "TEMPO_PROD_UPSTREAM|$(instance_upstream prod)" \
    "TEMPO_DEV_UPSTREAM|$(instance_upstream dev)" \
    "TEMPO_STAGING_UPSTREAM|$(instance_upstream staging)")"
  assert_no_placeholder proxy "$content"
  check_proxy_invariants "$content" "$origin"
  if [[ -e "$out" ]]; then
    local persisted
    persisted="$(cat "$out")"
    assert_no_placeholder proxy "$persisted"
    check_proxy_invariants "$persisted" "$origin"
    warn "fichier d'environnement existant conservé et validé : ${out}"
    return 0
  fi
  install -d -m 0700 "$(dirname "$out")"
  ( umask 077; printf '%s\n' "$content" >"$out" )
  chmod 0600 "$out"
  ok "rendu : $(basename "$out")"
}

render_postgres_env() { # render_postgres_env SORTIE
  local out="$1" template content
  template="$(cat "${TEMPO_PACK_DIR}/templates/env.postgres.example")"
  # Même règle qu'au-dessus : affectation simple, pour qu'un secret absent
  # arrête le rendu au lieu de produire un fichier creux.
  local store="${TEMPO_SECRETS_DIR}/env.secrets"
  local super_password operator_password bootstrap_password
  local prod_password dev_password staging_password
  super_password="$(secret_value "$store" POSTGRES_PASSWORD)"
  operator_password="$(secret_value "$store" OPERATOR_PASSWORD)"
  bootstrap_password="$(secret_value "$store" BOOTSTRAP_PASSWORD)"
  prod_password="$(secret_value "$store" PROD_DB_PASSWORD)"
  dev_password="$(secret_value "$store" DEV_DB_PASSWORD)"
  staging_password="$(secret_value "$store" STAGING_DB_PASSWORD)"
  content="$(render_substitute "$template" \
    "POSTGRES_SUPER_PASSWORD|${super_password}" \
    "OPERATOR_PASSWORD|${operator_password}" \
    "BOOTSTRAP_PASSWORD|${bootstrap_password}" \
    "PROD_DB_PASSWORD|${prod_password}" \
    "DEV_DB_PASSWORD|${dev_password}" \
    "STAGING_DB_PASSWORD|${staging_password}" \
    "TEMPO_DATABASE_SUFFIX|$([[ "${TEMPO_PROFILE:-standard}" == disposable-test ]] && printf _test || true)" \
  )"
  assert_no_placeholder postgres "$content"
  if [[ -e "$out" ]]; then
    warn "fichier d'environnement existant conservé : ${out}"
    return 0
  fi
  install -d -m 0700 "$(dirname "$out")"
  ( umask 077; printf '%s\n' "$content" >"$out" )
  chmod 0600 "$out"
  ok "rendu : $(basename "$out")"
}
