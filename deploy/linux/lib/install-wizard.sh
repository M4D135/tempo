#!/usr/bin/env bash
# install-wizard.sh — fonctions de l'assistant d'installation Tempo en terminal.
#
# Sourceé par bin/tempo-install-wizard.sh. CE FICHIER NE MODIFIE RIEN sur
# l'hôte : il questionne, valide avec les validateurs de lib/common.sh, résume,
# puis confie TOUTE modification système (apt, Docker, état, migrations,
# Compose) au véritable installateur bin/install-tempo.sh, après confirmation
# explicite de l'exploitant. Il ne duplique ni bootstrap, ni secrets, ni
# migrations, ni Compose.
#
# Dépendances : bash et outils système usuels uniquement. Node n'est requis que
# pour relire l'état d'une instance existante — l'installateur l'installe lui-même
# plus tard, sous l'accord obtenu à l'étape de confirmation.
#
# Aucun secret n'est demandé, stocké ni affiché par l'assistant : mots de passe
# et jetons restent générés par l'installateur seul, dans le magasin privé de
# l'instance. La relance ne lit que les champs PUBLICS de instance.json, par
# l'implémentation exportée de tempo-state.mjs, et refuse un état invalide.
#
# Compte administrateur : par défaut, l'assistant ne demande NI organisation NI
# administrateur. Tempo ouvre son propre assistant de première installation au
# premier lancement, dans le navigateur (option --first-run-setup du backend).
# L'ancien parcours, où l'installateur crée lui-même l'administrateur à partir
# de questions posées ici, reste disponible sur opt-in d'exploitant :
# TEMPO_WIZARD_ADMIN_SETUP=installer.

# ── Valeurs collectées (aucune valeur secrète) ───────────────────────────────
WIZ_STATE_DIR="/var/lib/tempo-linux"
WIZ_LAN_HOST=""
WIZ_LAN_BIND="0.0.0.0"
WIZ_HTTPS_PORT="443"
WIZ_HTTP_PORT="80"
WIZ_ORGANIZATION=""
WIZ_ADMIN_SETUP="first-run"
WIZ_ADMIN_EMAIL=""
WIZ_ADMIN_FIRST="Administrateur"
WIZ_ADMIN_LAST="Tempo"
WIZ_PACK_ROOT=""
WIZ_EXISTING_INSTANCE=0
WIZ_INSTALLER_STARTED=0
WIZ_PROFILE="standard"
WIZ_DISPOSABLE_TEST=0
WIZ_SKIP_DOCKER_INSTALL=0
WIZ_ERROR=""
WIZ_CANDIDATES=()
WIZ_INSTALLER_ARGS=()

# Retire les couleurs des messages repris aux validateurs. Construit une seule
# fois, sans sous-coquille imbriquée dans une substitution elle-même citée.
WIZ_ANSI_SED="s/$(printf '\033')\[[0-9;]*m//g"

# Guillemets pour les commandes rendues copiables : les chemins acceptés par
# l'installateur contiennent des espaces et des métacaractères.
WIZ_SQ="$(printf '\047')"
WIZ_BSQ="$(printf '\134')"

wizard_shell_quote() { # wizard_shell_quote VALEUR -> stdout, citée pour coller tel quel
  local value="$1"
  value="${value//${WIZ_SQ}/${WIZ_SQ}${WIZ_BSQ}${WIZ_SQ}${WIZ_SQ}}"
  printf '%s%s%s' "$WIZ_SQ" "$value" "$WIZ_SQ"
}

# ── Sortie ────────────────────────────────────────────────────────────────────
# Une annulation ou une fin d'entrée (EOF) avant la confirmation ne doit JAMAIS
# appeler l'installateur ni écrire quoi que ce soit : ces chemins sortent ici.
# APRÈS le lancement de l'installateur, en revanche, l'hôte est peut-être
# partiel : le message doit le dire et donner la procédure de relance.
wizard_interruption_is_partial() {
  printf '%s\n' "L'installateur avait déjà été lancé : l'installation est peut-être partielle."
  printf '%s\n' "Ne supprimez rien : ni le répertoire d'état, ni les volumes, ni les images, ni les paquets."
  printf '%s\n' "Relisez les lignes affichées ci-dessus par l'installateur, puis relancez la même commande."
  printf "  La relance conserve comptes, sessions, secrets, données et configuration ; elle ne réinitialise aucune base.\n"
  printf '  %s\n' "$(wizard_relaunch_command)"
}

wizard_cancel() { # wizard_cancel [MOTIF]
  printf '\n'
  if [[ -n "${1:-}" ]]; then
    printf '%s\n' "$1"
  fi
  if [[ "$WIZ_INSTALLER_STARTED" == "1" ]]; then
    wizard_interruption_is_partial
  else
    printf '%s\n' "Installation annulée : rien n'a été installé, écrit ni modifié sur cet hôte."
  fi
  exit 0
}

wizard_heading() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }

# Ctrl-C (130) ou TERM (143) : l'installateur n'est jamais relancé par
# l'assistant. Le message dépend de l'étape réelle atteinte, jamais d'un
# optimisme de convenance.
wizard_interrupt() { # wizard_interrupt [SIGNAL]
  local signal="${1:-INT}" code=130
  if [[ "$signal" == "TERM" ]]; then
    code=143
  fi
  printf '\n'
  printf '%s\n' "Interruption (${signal}) demandée."
  if [[ "$WIZ_INSTALLER_STARTED" == "1" ]]; then
    wizard_interruption_is_partial
  else
    printf '%s\n' "Rien n'a été installé, écrit ni modifié sur cet hôte : l'installateur n'a jamais été appelé."
  fi
  exit "$code"
}

# ── Saisie ────────────────────────────────────────────────────────────────────
# Le libellé va sur stderr, la valeur est rendue par affectation (printf -v) :
# aucune commande externe, aucun eval, et la lecture reste bornée au terminal.
wizard_trim() { # wizard_trim CHAÎNE -> stdout, sans espaces de bordure
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

wizard_check() { # wizard_check FONCTION VALEUR -> 0 accepté ; 1 + message dans WIZ_ERROR
  local __fn="$1" __value="$2" __output="" __rc=0
  __output="$("$__fn" "$__value" 2>&1)" || __rc=$?
  if (( __rc != 0 )); then
    __output="$(printf '%s' "$__output" | sed "$WIZ_ANSI_SED" | tr '\n' ' ')"
    WIZ_ERROR="$__output"
    [[ -n "${WIZ_ERROR// /}" ]] || WIZ_ERROR="Valeur refusée."
    return 1
  fi
  WIZ_ERROR=""
  return 0
}

# Une Entrée reprend la valeur proposée ; cette valeur est alors soumise au
# MÊME validateur qu'une valeur tapée. Un défaut détecté ou codé en dur n'a
# aucun droit de passage : « 999.1.1.1 » proposé par erreur doit être refusé.
wizard_read() { # wizard_read VAR LIBELLÉ DÉFAUT OBLIGATOIRE [VALIDATEUR]
  local __name="$1" __label="$2" __default="${3:-}" __required="${4:-0}" __validator="${5:-}"
  local __answer __hint __from_default
  if [[ -n "$__default" ]]; then __hint=" [${__default}]"; else __hint=" [obligatoire]"; fi
  while :; do
    printf '%s%s : ' "$__label" "$__hint" >&2
    if ! IFS= read -r __answer; then
      printf '\n' >&2
      wizard_cancel "Saisie interrompue : aucune réponse reçue."
    fi
    __answer="$(wizard_trim "$__answer")"
    __from_default=0
    if [[ -z "$__answer" ]]; then
      if [[ -n "$__default" ]]; then
        __answer="$__default"
        __from_default=1
      elif [[ "$__required" == "1" ]]; then
        printf '  Cette valeur est nécessaire pour continuer.\n' >&2
        continue
      fi
    fi
    if [[ -n "$__validator" ]] && ! wizard_check "$__validator" "$__answer"; then
      printf '  %s\n' "$WIZ_ERROR" >&2
      if [[ "$__from_default" == "1" ]]; then
        printf '  La valeur proposée est refusée à son tour : saisissez-en une autre.\n' >&2
      fi
      continue
    fi
    break
  done
  printf -v "$__name" '%s' "$__answer"
}

# ── Validateurs : les MÊMES fonctions que l'installateur (lib/common.sh) ──────
# Ils sont exécutés dans une sous-coquille par wizard_check : un refus rend la
# main à la question sans tuer l'assistant, et aucune règle n'est affaiblie.
wizard_v_state_dir() {
  validate_state_directory "$1"
}

wizard_v_lan_host() {
  # Discrimination identique à l'installateur : ce qui n'est composé que de
  # chiffres et de points doit être une IPv4 complète ; sinon un nom d'hôte.
  case "$1" in
    *[!0-9.]*) validate_hostname "$1" ;;
    *) validate_ipv4 "$1" ;;
  esac
}

wizard_v_bind() { validate_bind "$1"; }
wizard_v_port() {
  local value="$1" label="$2"
  [[ "$value" =~ ^[0-9]{1,5}$ ]] || die "${label} invalide : ${value}"
  # Le validateur d'état lit les ports en décimal. Éviter l'interprétation
  # octale de Bash, puis transmettre cette même valeur au vrai installateur.
  validate_port "$((10#$value))" "$label"
}
wizard_v_https_port() { wizard_v_port "$1" "Port HTTPS"; }
wizard_v_http_port() { wizard_v_port "$1" "Port HTTP"; }
wizard_v_slug() { validate_slug "$1" "Nom d'organisation"; }
wizard_v_email() { validate_email "$1"; }

# Contrat exact de PERSON_NAME (tempo-state.mjs) rejoué sans Node, pour que la
# correction d'une saisie hors contrat reste possible AVANT toute mutation :
# c'est l'assistant lui-même qui doit installer Node, la validation ne peut donc
# pas en dépendre. Aucune plage de collation n'est utilisée — l'ancienne copie
# bash [À-ÿ] dépendait de la locale et faisait échouer l'installation. L'alphabet
# est comparé en OCTETS (dump hexadécimal), donc identique sous LC_ALL=C,
# C.UTF-8 ou toute autre locale : A-Za-z (41-5a, 61-7a), espace, apostrophe et
# trait d'union (20, 27, 2d), et les lettres latines accentuées autorisées par
# l'état d'instance, soit C3 suivi de 80-96, 98-b6 ou b8-bf. × (c3 97) et ÷
# (c3 b7) en sont exclus, comme dans le validateur de référence. La borne de 60
# est comptée en caractères : chaque octet C3 introduit un caractère de deux
# octets et est retiré du décompte.
wizard_person_name_shape() { # wizard_person_name_shape VALEUR -> 0 accepté
  local value="$1" hex total c3 stripped letter middle re
  hex="$(printf '%s' "$value" | od -An -v -tx1 | tr -d ' \n')"
  [[ "$hex" =~ ^[0-9a-f]+$ ]] || return 1
  # Deuxième octet des lettres latines accentuées autorisées : 80-96 (À-Ö),
  # 98-b6 (Ø-ö) et b8-bf (ø-ÿ). Les trois plages sont écrites en octets
  # explicites — 9[89a-f] couvre 9c-9f, donc Ü, Ý, Þ et ß — et laisent
  # intentionnellement hors jeu 97 (×) et b7 (÷), comme le contrat de référence.
  letter='(4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]|c3(8[0-9a-f]|9[0-6]|9[89a-f]|a[0-9a-f]|b[0-6]|b[89a-f]))'
  middle="(${letter})|(20)|(27)|(2d)"
  # Le motif de référence borne le corps à 58 caractères entre deux lettres ;
  # la borne basse et la borne haute du total sont tenues par le comptage de
  # caractères ci-dessous, ce qui rend l'intervalle redondant et lève toute
  # dépendance à la prise en charge de {0,58} par la regex système.
  re="^${letter}((${middle}){0,58}${letter})?\$"
  [[ "$hex" =~ $re ]] || return 1
  total=$(( ${#hex} / 2 ))
  stripped="${hex//c3/}"
  c3=$(( (${#hex} - ${#stripped}) / 2 ))
  (( total - c3 >= 1 )) || return 1
  (( total - c3 <= 60 )) || return 1
  return 0
}

# Prénom et nom : la règle autoritaire reste celle de l'état d'instance
# (tempo-state.mjs check-person-name), que l'assistant rejoue à l'identique
# quand Node est déjà présent. Le contrôle en bash ci-dessus est un plancher
# toujours appliqué : il refuse chiffres, ×, ÷, tiret en bord, vide et valeur
# trop longue avant confirmation, même sur un hôte sans Node. Le backend demeure
# seul juge au moment d'écrire l'état ; rien n'est affaibli, seulement vérifié
# plus tôt.
wizard_v_person_name() {
  local value="$1"
  [[ -n "${value// /}" ]] || die "Le nom doit contenir au moins une lettre."
  wizard_person_name_shape "$value" \
    || die "Nom invalide : lettres (accents admis), espace, trait d'union et apostrophe à l'intérieur, de 1 à 60 caractères ; ni chiffre, ni ponctuation, ni signe."
  if command -v node >/dev/null 2>&1 && [[ -f "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" ]]; then
    node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" check-person-name "$value" \
      || die "Nom refusé par le validateur d'état : lettres (accents admis), espace, trait d'union et apostrophe à l'intérieur, de 1 à 60 caractères."
  fi
}

wizard_normalize_organization() { # wizard_normalize_organization BRUT -> stdout
  local value
  value="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9-' '-')"
  value="${value#-}"
  value="${value%-}"
  printf '%s' "$value"
}

# ── Lecture des valeurs publiques d'une instance existante ────────────────────
# La relance rend les paramètres RÉELLEMENT persistés, jamais les valeurs de la
# session en cours. Seuls des champs publics sont lus, par l'implémentation
# exportée du validateur d'état ; un état invalide est refusé avant tout affichage,
# et le magasin de secrets n'est jamais ouvert ici.
wizard_state_read() { # wizard_state_read CHAMP -> stdout
  local target="${WIZ_STATE_DIR}/instance.json" value
  [[ -f "$target" ]] || die "Aucun état d'instance dans ${WIZ_STATE_DIR}."
  command -v node >/dev/null 2>&1 \
    || die "Node est requis pour relire l'état d'une instance existante. Installez-le, ou relancez l'installateur lui-même (voir --help)."
  node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" validate "$target" >/dev/null 2>&1 \
    || die "État d'instance invalide ou incomplet : ${target}. Aucune valeur n'a été lue ni affichée, aucun secret consulté. Réparez cet état ou choisissez un autre répertoire d'état."
  value="$(node "${TEMPO_PACK_DIR}/bin/tempo-state.mjs" get "$target" "$1" 2>/dev/null)" \
    || die "Lecture du champ « $1 » impossible dans ${target}. L'installateur refusera probablement cet état."
  [[ -n "$value" ]] || die "Le champ « $1 » est vide dans ${target} : état incomplet."
  printf '%s' "$value"
}

wizard_load_public_settings() {
  WIZ_PROFILE="$(wizard_state_read profile)"
  WIZ_LAN_HOST="$(wizard_state_read lanHost)"
  WIZ_LAN_BIND="$(wizard_state_read lanBind)"
  WIZ_HTTPS_PORT="$(wizard_state_read httpsPort)"
  WIZ_HTTP_PORT="$(wizard_state_read httpPort)"
  WIZ_ORGANIZATION="$(wizard_state_read organization)"
  WIZ_ADMIN_SETUP="$(wizard_state_read adminSetup)"
  # Une instance dont le premier compte naît dans le navigateur ne porte aucune
  # identité d'administrateur dans son état : il n'y a rien à lire.
  if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
    WIZ_ADMIN_EMAIL=""
  else
    WIZ_ADMIN_EMAIL="$(wizard_state_read adminEmail)"
  fi
  if [[ "$WIZ_PROFILE" == "disposable-test" ]]; then
    WIZ_DISPOSABLE_TEST=1
  else
    WIZ_DISPOSABLE_TEST=0
  fi
}

# Après une installation réussie, l'état écrit par l'installateur devient la
# source des valeurs rendues. Un installateur factice (tests) n'en écrit pas :
# les valeurs validées de la session restent alors affichées, sans inventer.
wizard_refresh_public_settings() {
  if [[ -f "${WIZ_STATE_DIR}/instance.json" ]]; then
    wizard_load_public_settings
  fi
}

# ── Profil opérateur : transmission bornée, jamais d'invention ────────────────
# --disposable-test et --skip-docker-install restent des options d'exploitant.
# Elles ne sont transmises que sur opt-in explicite, et le profil jetable garde
# la garde du backend : opt-in TEMPO_ALLOW_DISPOSABLE_TEST=1 ET chemin suffixé
# _test. Elles n'apparaissent pas dans le parcours normal.
wizard_apply_operator_profile() {
  if [[ "${TEMPO_ALLOW_DISPOSABLE_TEST:-}" == "1" ]]; then
    [[ "$WIZ_STATE_DIR" == *_test ]] || die "Profil jetable demandé (TEMPO_ALLOW_DISPOSABLE_TEST=1) sans répertoire d'état suffixé « _test ». Choisissez un chemin terminé par _test, ou retirez cet opt-in : l'assistant refuserait d'installer un profil jetable dans un état ordinaire."
    WIZ_DISPOSABLE_TEST=1
  else
    WIZ_DISPOSABLE_TEST=0
  fi
  if [[ "${TEMPO_WIZARD_SKIP_DOCKER_INSTALL:-}" == "1" ]]; then
    WIZ_SKIP_DOCKER_INSTALL=1
  else
    WIZ_SKIP_DOCKER_INSTALL=0
  fi
}

# Mode de création du compte administrateur d'une installation NEUVE. Une
# relance, elle, relit le mode figé dans l'état de l'instance.
wizard_apply_admin_setup() {
  case "${TEMPO_WIZARD_ADMIN_SETUP:-first-run}" in
    first-run) WIZ_ADMIN_SETUP="first-run" ;;
    installer) WIZ_ADMIN_SETUP="installer" ;;
    *) die "TEMPO_WIZARD_ADMIN_SETUP vaut « first-run » (défaut : compte créé dans le navigateur) ou « installer » (compte créé par l'installateur)." ;;
  esac
}

# Valeurs que le profil jetable impose lui-même : l'installateur les écrase à
# l'identique. L'assistant les affiche telles quelles au lieu de les demander.
wizard_apply_profile_defaults() {
  if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
    WIZ_PROFILE="disposable-test"
    WIZ_LAN_HOST="tempo.test"
    WIZ_LAN_BIND="127.0.0.1"
    WIZ_HTTPS_PORT="443"
    WIZ_HTTP_PORT="80"
  else
    WIZ_PROFILE="standard"
  fi
}

# ── Mode : neuve ou relance, recalculé à chaque changement de répertoire ───────
# Le mode n'est jamais figé à l'ouverture : c'est le contenu réel du répertoire
# d'état, au moment du choix, qui le décide.
wizard_apply_mode() { # wizard_apply_mode [COLLECTER]
  local previous="$WIZ_EXISTING_INSTANCE" collect="${1:-0}"
  wizard_apply_operator_profile
  if [[ -f "${WIZ_STATE_DIR}/instance.json" ]]; then
    WIZ_EXISTING_INSTANCE=1
    wizard_load_public_settings
    if [[ "$WIZ_DISPOSABLE_TEST" == "1" && "${TEMPO_ALLOW_DISPOSABLE_TEST:-}" != "1" ]]; then
      die "Cette instance a été installée en profil jetable : sa relance exige TEMPO_ALLOW_DISPOSABLE_TEST=1, que l'installateur contrôle lui-même."
    fi
    if [[ "$previous" == "0" ]]; then
      printf '  Ce répertoire contient déjà une instance : passage en relance.\n' >&2
      printf "  Les paramètres d'installation sont figés avec l'instance : ils ne seront ni redemandés ni modifiés.\n" >&2
    fi
  else
    WIZ_EXISTING_INSTANCE=0
    wizard_apply_profile_defaults
    wizard_apply_admin_setup
    if [[ "$previous" == "1" ]]; then
      printf '  Ce répertoire ne contient aucune instance : installation neuve.\n' >&2
      printf '  Les paramètres d’installation doivent donc être saisis maintenant.\n' >&2
      if [[ "$collect" == "1" ]]; then
        wizard_collect_install_params
      fi
    fi
  fi
}

# ── Détection et prérequis (lecture seule, jamais d'invention) ────────────────
wizard_detect_ipv4_candidates() {
  local raw="" line
  WIZ_CANDIDATES=()
  if command -v ip >/dev/null 2>&1; then
    raw="$(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1)" || raw=""
  fi
  if [[ -z "$raw" ]] && command -v hostname >/dev/null 2>&1; then
    raw="$(hostname -I 2>/dev/null | tr ' ' '\n')" || raw=""
  fi
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    case "$line" in 127.*) continue ;; esac
    WIZ_CANDIDATES+=("$line")
  done <<<"$raw"
}

wizard_prerequisites() {
  local distro="distribution inconnue" id="" arch probe parent available_kb port listener
  wizard_heading "Prérequis de l'hôte"
  if [[ -r /etc/os-release ]]; then
    id="$(sed -n 's/^ID=//p' /etc/os-release | head -n1)"
    distro="$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -n1 | tr -d '"')"
    [[ -n "$distro" ]] || distro="distribution inconnue"
    printf '  Distribution     %s\n' "$distro"
    case "$id" in
      debian|ubuntu) printf '  Support          Debian et Ubuntu : pris en charge\n' ;;
      *) warn "Distribution « ${id} » non reconnue : l'installateur n'accepte que Debian ou Ubuntu." ;;
    esac
  else
    warn "/etc/os-release absent : l'installateur refusera probablement ce système."
  fi

  arch="$(uname -m)"
  printf '  Architecture     %s\n' "$arch"
  case "$arch" in
    x86_64|aarch64|arm64) ;;
    *) warn "Architecture « ${arch} » hors des cibles prises en charge (amd64, arm64)." ;;
  esac

  if [[ "${EUID}" -eq 0 ]]; then
    printf '  Privilèges       exécuté en root\n'
  elif command -v sudo >/dev/null 2>&1; then
    printf "  Privilèges       sudo disponible (l'installateur le sollicitera)\n"
  else
    warn "Ni root ni sudo : l'installation des paquets et de Docker sera impossible."
  fi

  probe="/"
  parent="$(dirname "$WIZ_STATE_DIR")"
  if [[ -d "$parent" ]]; then probe="$parent"; fi
  if command -v df >/dev/null 2>&1; then
    available_kb="$(df -Pk "$probe" 2>/dev/null | awk 'NR==2 {print $4}')"
    if [[ "$available_kb" =~ ^[0-9]+$ ]]; then
      printf '  Espace libre     %s Mo sur %s\n' "$(( available_kb / 1024 ))" "$probe"
      (( available_kb >= 10485760 )) || warn "Moins de 10 Go libres : l'image Tempo et les trois bases pourront manquer de place."
    fi
  fi

  if command -v docker >/dev/null 2>&1; then
    printf '  Docker           déjà présent\n'
  elif [[ "$WIZ_SKIP_DOCKER_INSTALL" == "1" ]]; then
    warn "Docker absent et installation refusée (--skip-docker-install) : l'installateur s'arrêtera."
  elif [[ -n "${TEMPO_OFFLINE_DIR:-}" ]]; then
    printf "  Docker           absent — l'installateur l'installera depuis ce fichier, sans Internet\n"
  else
    printf "  Docker           absent — l'installateur l'installera depuis le dépôt officiel\n"
  fi
  if [[ -n "${TEMPO_OFFLINE_DIR:-}" ]]; then
    printf '  Réseau           installation hors ligne : rien ne sera téléchargé\n'
  fi

  if [[ "$WIZ_EXISTING_INSTANCE" != "1" && "$WIZ_DISPOSABLE_TEST" != "1" ]] && command -v ss >/dev/null 2>&1; then
    for port in "$WIZ_HTTPS_PORT" "$WIZ_HTTP_PORT"; do
      listener="$(ss -ltnH "sport = :${port}" 2>/dev/null | head -n1)"
      if [[ -n "$listener" ]]; then
        warn "Le port ${port} semble déjà occupé sur cet hôte ; l'installateur le signalera le cas échéant."
      fi
    done
  fi
  printf '\n'
  printf "  L'assistant ne crée aucune VM, aucune entrée DNS, aucun fichier hosts,\n"
  printf "  aucun pont réseau et n'active aucun service de son propre chef. Après\n"
  printf "  confirmation, l'installateur installe et démarre Docker si nécessaire ;\n"
  printf "  l'installation de Docker l'active au démarrage de l'hôte.\n"
  printf '  Le certificat HTTPS est émis par\n'
  printf '  une autorité locale dont seule la PARTIE PUBLIQUE sera exportée pour les postes\n'
  printf '  du LAN.\n'
}

# ── Questions ─────────────────────────────────────────────────────────────────
# Le défaut proposé est la valeur déjà retenue (celle de --state-dir, ou la
# dernière saisie) : une Entrée ne doit jamais effacer une intention de l'exploitant.
wizard_ask_state_dir() {
  wizard_read WIZ_STATE_DIR "Répertoire d'état de l'instance" "$WIZ_STATE_DIR" 1 wizard_v_state_dir
}

wizard_ask_lan_host() {
  local answer index count
  wizard_detect_ipv4_candidates
  count=${#WIZ_CANDIDATES[@]}
  if (( count == 1 )); then
    printf '  IP LAN détectée sur cet hôte : %s\n' "${WIZ_CANDIDATES[0]}"
    wizard_read WIZ_LAN_HOST "Adresse ou nom LAN servi aux clients" "${WIZ_CANDIDATES[0]}" 1 wizard_v_lan_host
    return 0
  fi
  if (( count > 1 )); then
    printf '  Adresses IPv4 détectées sur cet hôte :\n'
    index=1
    for answer in "${WIZ_CANDIDATES[@]}"; do
      printf '    %d) %s\n' "$index" "$answer"
      index=$(( index + 1 ))
    done
    while :; do
      printf "Numéro de l'adresse à servir, ou adresse/nom existant : " >&2
      if ! IFS= read -r answer; then
        printf '\n' >&2
        wizard_cancel "Saisie interrompue : aucune réponse reçue."
      fi
      answer="$(wizard_trim "$answer")"
      if [[ "$answer" =~ ^[0-9]{1,9}$ ]]; then
        index=$((10#$answer))
        if (( index >= 1 && index <= count )); then
          if wizard_check wizard_v_lan_host "${WIZ_CANDIDATES[$(( index - 1 ))]}"; then
            WIZ_LAN_HOST="${WIZ_CANDIDATES[$(( index - 1 ))]}"
            return 0
          fi
          printf '  Adresse détectée refusée : %s\n' "$WIZ_ERROR" >&2
          continue
        fi
      fi
      if [[ -z "$answer" ]]; then
        printf '  Choisissez un numéro ou saisissez une adresse.\n' >&2
        continue
      fi
      if wizard_check wizard_v_lan_host "$answer"; then
        WIZ_LAN_HOST="$answer"
        return 0
      fi
      printf '  %s\n' "$WIZ_ERROR" >&2
    done
  fi
  printf "  Aucune adresse LAN non ambiguë n'a été détectée : saisissez celle de cette VM,\n"
  printf "  ou un nom déjà résolu par les postes du LAN. Rien n'est inventé, rien n'est ajouté\n"
  printf '  au DNS.\n'
  wizard_read WIZ_LAN_HOST "Adresse ou nom LAN servi aux clients" "" 1 wizard_v_lan_host
}

wizard_ask_bind() {
  local default_bind="0.0.0.0"
  case "$WIZ_LAN_HOST" in
    *[!0-9.]*) ;;
    *) default_bind="$WIZ_LAN_HOST" ;;
  esac
  printf "  L'interface d'écoute décide quelles machines peuvent joindre l'instance :\n"
  printf "    0.0.0.0     joignable depuis tout le LAN (choix usuel d'une VM Tempo)\n"
  printf '    une IP      écoute seulement sur cette interface\n'
  printf '    127.0.0.1   accès limité à cette machine\n'
  wizard_read WIZ_LAN_BIND "Adresse d'écoute sur l'hôte" "$default_bind" 0 wizard_v_bind
}

wizard_ask_https_port() {
  wizard_read WIZ_HTTPS_PORT "Port HTTPS publié" "443" 0 wizard_v_https_port
  WIZ_HTTPS_PORT="$((10#$WIZ_HTTPS_PORT))"
}

wizard_ask_http_port() {
  wizard_read WIZ_HTTP_PORT "Port HTTP de redirection publié" "80" 0 wizard_v_http_port
  WIZ_HTTP_PORT="$((10#$WIZ_HTTP_PORT))"
}

# La paire doit rester distincte sans limite de corrections : une seule reprise
# laisserait passer 80/80 après deux corrections successives, et l'installation
# échouerait plus tard, après des modifications système déjà accomplies.
wizard_ensure_distinct_ports() { # wizard_ensure_distinct_ports [https|http]
  local field="${1:-http}"
  while :; do
    if [[ "$WIZ_HTTP_PORT" != "$WIZ_HTTPS_PORT" ]]; then
      return 0
    fi
    if [[ "$field" == "https" ]]; then
      printf '  Les ports HTTP et HTTPS doivent être distincts : reprenez le port HTTPS.\n' >&2
      wizard_ask_https_port
    else
      printf '  Les ports HTTP et HTTPS doivent être distincts : reprenez le port HTTP.\n' >&2
      wizard_ask_http_port
    fi
  done
}

wizard_ask_ports() {
  wizard_ask_https_port
  while :; do
    wizard_ask_http_port
    if [[ "$WIZ_HTTP_PORT" != "$WIZ_HTTPS_PORT" ]]; then
      return 0
    fi
    printf '  Les ports HTTP et HTTPS doivent être distincts.\n' >&2
  done
}

wizard_ask_organization() {
  local raw normalized
  while :; do
    printf "Nom de l'organisation (slug : lettres minuscules, chiffres et tirets, 3 à 64\ncaractères ; il servira d'identifiant visible, par exemple nova) [obligatoire] : " >&2
    if ! IFS= read -r raw; then
      printf '\n' >&2
      wizard_cancel "Saisie interrompue : aucune réponse reçue."
    fi
    raw="$(wizard_trim "$raw")"
    if [[ -z "$raw" ]]; then
      printf '  Cette valeur est nécessaire pour continuer.\n' >&2
      continue
    fi
    normalized="$(wizard_normalize_organization "$raw")"
    if wizard_check wizard_v_slug "$normalized"; then
      WIZ_ORGANIZATION="$normalized"
      return 0
    fi
    printf '  %s\n' "$WIZ_ERROR" >&2
  done
}

wizard_ask_admin() {
  wizard_read WIZ_ADMIN_EMAIL "Courriel de connexion de l'administrateur" "" 1 wizard_v_email
  wizard_read WIZ_ADMIN_FIRST "Prénom de l'administrateur" "Administrateur" 0 wizard_v_person_name
  wizard_read WIZ_ADMIN_LAST "Nom de l'administrateur" "Tempo" 0 wizard_v_person_name
}

wizard_collect_install_params() {
  if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
    # Le profil jetable impose ces valeurs lui-même : les demander mentirait, et
    # les taire cacherait un profil qui change réellement l'installation.
    printf '  Profil essai jetable (--disposable-test) : valeurs imposées, non demandées.\n'
    printf '    Adresse servie   tempo.test (résolution par l’installateur, aucun DNS ajouté)\n'
    printf '    Interface        127.0.0.1 — accès limité à cette machine\n'
    printf '    Ports publiés    HTTPS 443, HTTP 80, aucun port publié sur l’hôte\n'
    printf '    Bases             tempo_prod_test, tempo_dev_test, tempo_staging_test, loopback\n'
  else
    wizard_ask_lan_host
    wizard_ask_bind
    wizard_ask_ports
  fi
  if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
    # Rien à demander : l'organisation et le compte administrateur seront créés
    # au premier lancement, dans l'assistant de Tempo. Seul l'identifiant
    # technique de l'organisation est fixé, par le backend.
    WIZ_ORGANIZATION="tempo"
    WIZ_ADMIN_EMAIL=""
    return 0
  fi
  wizard_ask_organization
  wizard_ask_admin
}

wizard_collect_new_install() {
  wizard_ask_state_dir
  wizard_apply_operator_profile
  if [[ -f "${WIZ_STATE_DIR}/instance.json" ]]; then
    printf '  Ce répertoire contient déjà une instance : passage en relance.\n' >&2
    printf "  Les paramètres d'installation sont figés avec l'instance : ils ne seront ni redemandés ni modifiés.\n" >&2
    WIZ_EXISTING_INSTANCE=1
    wizard_load_public_settings
    return 0
  fi
  WIZ_EXISTING_INSTANCE=0
  wizard_apply_profile_defaults
  wizard_apply_admin_setup
  wizard_collect_install_params
}

# ── Résumé, correction, confirmation ─────────────────────────────────────────
wizard_public_origin() {
  if [[ "$WIZ_HTTPS_PORT" == "443" ]]; then
    printf 'https://%s' "$WIZ_LAN_HOST"
  else
    printf 'https://%s:%s' "$WIZ_LAN_HOST" "$WIZ_HTTPS_PORT"
  fi
}

wizard_summary() {
  local mode
  if [[ "$WIZ_EXISTING_INSTANCE" == "1" ]]; then
    mode="relance d'une instance existante (comptes, sessions, secrets, données et configuration conservés)"
  else
    mode="nouvelle instance"
  fi
  wizard_heading "Résumé avant installation"
  printf '  Mode                 %s\n' "$mode"
  printf "  Répertoire d'état    %s\n" "$WIZ_STATE_DIR"
  printf '  Profil               %s\n' "$WIZ_PROFILE"
  if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
    printf '                       profil jetable : bases *_test, loopback, aucun port publié sur l’hôte\n'
  fi
  if [[ "$WIZ_SKIP_DOCKER_INSTALL" == "1" ]]; then
    printf "  Docker               installation système refusée (--skip-docker-install)\n"
  fi
  printf '  Adresse servie       %s\n' "$WIZ_LAN_HOST"
  printf "  Interface d'écoute   %s\n" "$WIZ_LAN_BIND"
  printf '  Ports publiés        HTTP %s, HTTPS %s\n' "$WIZ_HTTP_PORT" "$WIZ_HTTPS_PORT"
  printf '  Adresse LAN          %s\n' "$(wizard_public_origin)"
  if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
    printf '  Premier compte       créé au premier lancement, dans le navigateur : Tempo ouvre\n'
    printf "                       son assistant et demande le code affiché en fin d'installation\n"
  else
    printf '  Organisation         %s\n' "$WIZ_ORGANIZATION"
    printf '  Administrateur       %s %s <%s>\n' "$WIZ_ADMIN_FIRST" "$WIZ_ADMIN_LAST" "$WIZ_ADMIN_EMAIL"
  fi
  printf "  Secrets              générés une seule fois par l'installateur, jamais demandés ni affichés ici\n"
  if [[ "$WIZ_EXISTING_INSTANCE" == "1" ]]; then
    printf "  Ces valeurs sont celles de l'état d'instance : la relance ne les modifie pas.\n"
  fi
}

wizard_planned_steps() {
  printf '\n  Étapes réelles qui seront exécutées par le véritable installateur :\n'
  if [[ -n "${TEMPO_OFFLINE_DIR:-}" ]]; then
    printf "    1. Vérification de l'hôte et du paquet hors ligne, puis installation de Docker\n"
    printf "       depuis ce fichier s'il est absent (aucun téléchargement)\n"
  else
    printf "    1. Vérification de l'hôte, puis installation des paquets et de Docker si absents\n"
  fi
  printf "    2. Contrôle d'intégrité du pack et verrou des images épinglées\n"
  printf "    3. Création (unique) de l'état d'instance et des secrets privés\n"
  if [[ -n "${TEMPO_OFFLINE_DIR:-}" ]]; then
    printf "    4. Chargement des images embarquées : Tempo, PostgreSQL et le proxy\n"
  else
    printf "    4. Construction de l'image Tempo depuis les sources vérifiées\n"
  fi
  printf '    5. PostgreSQL local, migrations par le rôle opérateur, droits des rôles\n'
  if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
    printf "    6. Démarrage des environnements prod, dev et staging, puis ouverture de\n"
    printf "       l'assistant de première installation de Tempo\n"
  else
    printf '    6. Démarrage des environnements prod, dev et staging, puis initialisation\n'
  fi
  printf "    7. Contrôle de l'autorité d'identité AVANT publication, puis proxy local\n"
  printf '    8. Contrôle de santé final\n'
  printf "  Aucun pourcentage approximatif n'est affiché : seules les étapes réellement\n"
  printf "  atteintes sont annoncées par l'installateur.\n"
}

wizard_review_loop() {
  local choice
  while :; do
    wizard_summary
    if [[ "$WIZ_EXISTING_INSTANCE" == "1" ]]; then
      printf "\n  [Entrée] relancer   1 changer de répertoire d'état   a annuler\n"
    elif [[ "$WIZ_DISPOSABLE_TEST" == "1" && "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
      printf "\n  [Entrée] continuer   1 répertoire d'état   a annuler\n"
      printf "  Adresse, interface et ports sont imposés par le profil jetable et ne sont pas modifiables ici.\n"
    elif [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
      # Adresse, interface et ports sont imposés par le profil : les proposer
      # laisserait croire à une valeur modifiable, puis l'installateur les
      # écraserait. Seuls les champs réellement libres sont proposés.
      printf "\n  [Entrée] continuer   1 répertoire d'état   6 organisation   7 courriel   8 prénom   9 nom   a annuler\n"
      printf "  Adresse, interface et ports sont imposés par le profil jetable et ne sont pas modifiables ici.\n"
    elif [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
      # Aucun champ de compte : il n'y a ni organisation ni administrateur à
      # corriger ici, Tempo les demandera dans le navigateur.
      printf '\n  [Entrée] continuer   1 à 5 corriger un champ   a annuler\n'
      printf "    1 répertoire d'état   2 adresse servie   3 interface d'écoute\n"
      printf "    4 port HTTPS          5 port HTTP\n"
    else
      printf '\n  [Entrée] continuer   1 à 9 corriger un champ   a annuler\n'
      printf "    1 répertoire d'état   2 adresse servie   3 interface d'écoute\n"
      printf "    4 port HTTPS          5 port HTTP          6 organisation\n"
      printf "    7 courriel            8 prénom             9 nom\n"
    fi
    printf 'Votre choix : ' >&2
    if ! IFS= read -r choice; then
      printf '\n' >&2
      wizard_cancel "Saisie interrompue : aucune réponse reçue."
    fi
    choice="$(wizard_trim "$choice")"
    case "$choice" in
      '') return 0 ;;
      a|A|annuler|annule|q|Q) wizard_cancel "Vous avez choisi d'annuler." ;;
      1)
        wizard_ask_state_dir
        # Le mode est redécidé ici, pas à l'ouverture : changer de répertoire
        # peut faire passer d'une relance à une installation neuve, ou l'inverse.
        wizard_apply_mode 1
        ;;
      2|3|4|5|6|7|8|9)
        if [[ "$WIZ_EXISTING_INSTANCE" == "1" ]]; then
          printf "  En relance, les paramètres d'installation sont figés avec l'instance.\n" >&2
          printf '  Choisissez 1 pour viser un autre répertoire d’état, ou a pour annuler.\n' >&2
          continue
        fi
        if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
          case "$choice" in
            6|7|8|9)
              printf "  L'organisation et le compte administrateur se créent au premier lancement, dans le navigateur :\n" >&2
              printf '  il n’y a rien à saisir ici. Choisissez un champ proposé, Entrée, ou a pour annuler.\n' >&2
              continue
              ;;
          esac
        fi
        if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
          case "$choice" in
            2|3|4|5)
              printf '  Ces trois champs sont imposés par le profil jetable : %s, %s, ports %s/%s.\n' \
                "$WIZ_LAN_HOST" "$WIZ_LAN_BIND" "$WIZ_HTTPS_PORT" "$WIZ_HTTP_PORT" >&2
              printf "  Ils ne sont pas modifiables ici ; l'installateur les écrit à l'identique.\n" >&2
              # Les valeurs effectives sont rétablies avant le résumé : aucune
              # correction ne peut faire dériver l'affichage de la réalité.
              wizard_apply_profile_defaults
              continue
              ;;
          esac
        fi
        case "$choice" in
          2) wizard_ask_lan_host ;;
          3) wizard_ask_bind ;;
          4) wizard_ask_https_port; wizard_ensure_distinct_ports https ;;
          5) wizard_ask_http_port; wizard_ensure_distinct_ports http ;;
          6) wizard_ask_organization ;;
          7) wizard_read WIZ_ADMIN_EMAIL "Courriel de connexion de l'administrateur" "" 1 wizard_v_email ;;
          8) wizard_read WIZ_ADMIN_FIRST "Prénom de l'administrateur" "Administrateur" 0 wizard_v_person_name ;;
          9) wizard_read WIZ_ADMIN_LAST "Nom de l'administrateur" "Tempo" 0 wizard_v_person_name ;;
        esac
        ;;
      *) printf '  Choix inconnu : Entrée, un numéro, ou « a » pour annuler.\n' >&2 ;;
    esac
  done
}

wizard_confirm_install() {
  local answer
  wizard_planned_steps
  printf '\n'
  printf "  Cette commande va modifier le système : paquets apt, Docker, état d'instance,\n"
  printf "  secrets, bases et conteneurs. Rien de tout cela n'a encore été touché.\n"
  printf "Tapez OUI pour lancer l'installation, ou toute autre valeur pour annuler : " >&2
  if ! IFS= read -r answer; then
    printf '\n' >&2
    wizard_cancel "Aucune confirmation reçue."
  fi
  answer="$(wizard_trim "$answer")"
  [[ "$answer" == "OUI" ]] || wizard_cancel "Confirmation absente."
}

# ── Appel du véritable installateur ───────────────────────────────────────────
# Arguments en TABLEAU, jamais par eval ni par une chaîne reconstruite : les
# espaces et les accents des noms propres traversent exactement tels quels.
wizard_build_args() {
  WIZ_INSTALLER_ARGS=()
  if [[ -n "$WIZ_PACK_ROOT" ]]; then
    WIZ_INSTALLER_ARGS+=(--pack-root "$WIZ_PACK_ROOT")
  fi
  WIZ_INSTALLER_ARGS+=(--state-dir "$WIZ_STATE_DIR")
  if [[ "$WIZ_EXISTING_INSTANCE" != "1" ]]; then
    WIZ_INSTALLER_ARGS+=(
      --lan-host "$WIZ_LAN_HOST"
      --lan-bind "$WIZ_LAN_BIND"
      --https-port "$WIZ_HTTPS_PORT"
      --http-port "$WIZ_HTTP_PORT"
    )
    if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
      # Aucune identité n'est transmise : le backend ouvre l'assistant de Tempo
      # et refuserait de toute façon des options d'administrateur.
      WIZ_INSTALLER_ARGS+=(--first-run-setup)
    else
      WIZ_INSTALLER_ARGS+=(
        --organization "$WIZ_ORGANIZATION"
        --admin-email "$WIZ_ADMIN_EMAIL"
        --admin-first-name "$WIZ_ADMIN_FIRST"
        --admin-last-name "$WIZ_ADMIN_LAST"
      )
    fi
  fi
  # Options d'exploitant : transmises seulement si l'opt-in explicite a été
  # vérifié plus haut. Jamais ajoutées d'office, jamais retirées en silence.
  if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
    WIZ_INSTALLER_ARGS+=(--disposable-test)
  fi
  if [[ "$WIZ_SKIP_DOCKER_INSTALL" == "1" ]]; then
    WIZ_INSTALLER_ARGS+=(--skip-docker-install)
  fi
  # L'assistant a déjà recueilli et validé chaque valeur : l'installateur est
  # piloté en mode sans interaction, ce qui conserve strictement sa CLI.
  WIZ_INSTALLER_ARGS+=(--non-interactive)
}

# Commande de relance réellement exécutable. current-package n'est sélectionné
# que s'il existe déjà : il n'est posé qu'en fin d'installation par le backend,
# et la proposer après un échec précoce renverrait à un chemin inexistant. Sinon
# c'est le pack source, réellement présent, qui est rendu — avec --assistant et
# les opt-in d'exploitant déjà utilisés, pour que la relance reproduise le profil.
wizard_relaunch_command() {
  local target="" prefix="" candidate
  for candidate in \
    "${WIZ_STATE_DIR}/current-package/install-tempo.sh" \
    "${WIZ_PACK_ROOT}/install-tempo.sh" \
    "${WIZ_PACK_ROOT}/deploy/linux/bin/install-tempo.sh"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      target="$candidate"
      break
    fi
  done
  if [[ -z "$target" ]]; then
    printf "Aucun installateur Tempo accessible n'a été trouvé : relancez le pack d'origine avec --state-dir %s --assistant." \
      "$(wizard_shell_quote "$WIZ_STATE_DIR")"
    return 0
  fi
  if [[ "$WIZ_DISPOSABLE_TEST" == "1" ]]; then
    prefix="TEMPO_ALLOW_DISPOSABLE_TEST=1 "
  fi
  if [[ "$WIZ_SKIP_DOCKER_INSTALL" == "1" ]]; then
    prefix="${prefix}TEMPO_WIZARD_SKIP_DOCKER_INSTALL=1 "
  fi
  if [[ "$WIZ_ADMIN_SETUP" == "installer" && "$WIZ_EXISTING_INSTANCE" != "1" && ! -f "${WIZ_STATE_DIR}/instance.json" ]]; then
    prefix="${prefix}TEMPO_WIZARD_ADMIN_SETUP=installer "
  fi
  printf 'sudo %s%s --assistant --state-dir %s' "$prefix" "$(wizard_shell_quote "$target")" "$(wizard_shell_quote "$WIZ_STATE_DIR")"
}

wizard_run_installer() {
  local installer="${TEMPO_PACK_DIR}/bin/install-tempo.sh" rc=0
  [[ -f "$installer" ]] || die "Installateur introuvable : ${installer}"
  wizard_heading "Installation"
  info "Appel du véritable installateur Tempo, aucune étape simulée"
  # À partir d'ici, l'hôte peut être modifié : le message d'interruption doit le
  # dire. Le piège déjà en place lit ce drapeau au moment du signal.
  WIZ_INSTALLER_STARTED=1
  # Toutes les réponses sont déjà collectées. Le backend sans interaction et
  # ses outils (Docker/Compose notamment) ne doivent jamais lire les prochains
  # choix saisis pour le menu parent sur le terminal partagé.
  bash "$installer" "${WIZ_INSTALLER_ARGS[@]}" </dev/null || rc=$?
  if (( rc != 0 )); then
    printf '\n'
    warn "L'installateur s'est arrêté avec le code ${rc}."
    printf '%s\n' "Cause exacte : relisez les lignes affichées ci-dessus par l'installateur."
    if [[ -f "${WIZ_STATE_DIR}/install.log" ]]; then
      printf '%s\n' "Journal d'installation : ${WIZ_STATE_DIR}/install.log"
    fi
    printf '%s\n' "Aucune donnée existante n'a été supprimée par l'assistant. Corrigez la cause, puis relancez."
    printf '  %s\n' "$(wizard_relaunch_command)"
    exit "$rc"
  fi
  wizard_final_screen
}

wizard_final_screen() {
  local origin current_tools state_dir_quote ca_public ca_copy
  # Les valeurs rendues sont celles réellement persistées, pas un souvenir de la
  # saisie : l'état écrit par l'installateur fait foi.
  wizard_refresh_public_settings
  origin="$(wizard_public_origin)"
  current_tools="${WIZ_STATE_DIR}/current-package/deploy/linux/bin"
  state_dir_quote="$(wizard_shell_quote "$WIZ_STATE_DIR")"
  ca_public="${WIZ_STATE_DIR}/caddy/tempo-lan-root-ca.crt"
  printf '\n\033[1;32mTempo est installé.\033[0m\n\n'
  printf '  Adresse LAN        %s\n' "$origin"
  printf '  Contrôle santé     sudo %s/tempo-health.sh --state-dir %s\n' \
    "$(wizard_shell_quote "$current_tools")" "$state_dir_quote"
  if [[ "$WIZ_ADMIN_SETUP" == "first-run" ]]; then
    # L'installateur note, à chaque passage, si le premier compte existe déjà :
    # une relance après sa création ne doit plus parler du code.
    if [[ "$(cat "${WIZ_STATE_DIR}/first-run-state" 2>/dev/null || true)" == "completed" ]]; then
      printf '  Premier compte     déjà créé dans le navigateur : connectez-vous sur %s\n' "$origin"
    else
      printf '  Premier lancement  ouvrez %s dans un navigateur du réseau local :\n' "$origin"
      printf "                     Tempo demande le code d'installation affiché ci-dessus par\n"
      printf "                     l'installateur, puis crée votre organisation et votre compte.\n"
      printf '                     Relire le code : sudo cat %s\n' "$(wizard_shell_quote "${WIZ_STATE_DIR}/secrets/first-run-code.txt")"
    fi
    printf "  Comptes techniques %s/secrets/initial-credentials.txt (0600 : DEV et STAGING)\n" "$WIZ_STATE_DIR"
  else
    printf "  Identifiants       %s/secrets/initial-credentials.txt (0600, à changer à la première connexion)\n" "$WIZ_STATE_DIR"
  fi
  printf '                     Ce fichier privé ne se copie ni dans un journal ni dans les sources.\n'
  printf '  CA publique        sudo %s/tempo-export-ca.sh --state-dir %s\n' \
    "$(wizard_shell_quote "$current_tools")" "$state_dir_quote"
  printf '                     puis copiez SEULEMENT la partie publique hors du répertoire\n'
  printf "                     d'état (0700), sans jamais déplacer la clé privée :\n"
  printf '                       %s\n' "$ca_public"
  ca_copy="sudo install -m 0644 -o \"\$(id -u)\" -g \"\$(id -g)\" $(wizard_shell_quote "$ca_public") \"\$HOME/tempo-lan-root-ca.crt\""
  printf '                       %s\n' "$ca_copy"
  printf "                     (installez ce certificat public sur chaque poste du LAN ; la clé privée n'en sort jamais)\n"
  printf '  Docker au boot     sudo systemctl enable --now docker.service\n'
  printf '                     (active le service Docker existant, sans toucher aux autres services)\n'
  printf '  Relance            %s\n' "$(wizard_relaunch_command)"
  if [[ -x "$current_tools/tempo-taches.sh" && "${WIZ_PROFILE:-standard}" == standard ]]; then
    printf '\nTâches planifiées de production installées. État : sudo %s --state-dir %s --etat\n' \
      "$(wizard_shell_quote "$current_tools/tempo-taches.sh")" "$state_dir_quote"
  fi
}
