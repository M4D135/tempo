#!/usr/bin/env bash
# offline.sh — installation SANS accès Internet, depuis le paquet embarqué.
#
# Sourceé par install-tempo.sh et tempo-update.sh quand TEMPO_OFFLINE_DIR désigne
# le dossier « offline/ » extrait par le lanceur hors ligne. Ce dossier voyage à
# CÔTÉ du pack, jamais dedans : le pack garde son inventaire d'empreintes intact.
#
#   offline/OFFLINE.json            inventaire (version du pack, images, Docker)
#   offline/SHA256SUMS              empreinte de chaque fichier du dossier
#   offline/images/*.tar.gz         image Tempo construite, PostgreSQL, Caddy
#   offline/runtime/bin/node        Node de l'hôte (celui de l'image Tempo)
#   offline/docker/apt/<id>-<ver>/  dépôt apt local : Docker et ses dépendances
#   offline/docker/static/          binaires statiques de repli
#
# Rien ici ne contacte un réseau : ni registre, ni dépôt apt distant. Une
# ressource absente du paquet est une erreur expliquée, jamais un téléchargement.
#
# Les fonctions qui modifient le système appellent « priv », fournie par
# l'installateur (root direct, ou sudo).

# ── Lecture de l'inventaire ──────────────────────────────────────────────────
offline_get() { # offline_get CHAMP.SOUS-CHAMP -> valeur scalaire
  node -e '
const fs = require("node:fs");
const value = process.argv[2].split(".").reduce(
  (current, key) => (current && typeof current === "object" ? current[key] : undefined),
  JSON.parse(fs.readFileSync(process.argv[1], "utf8")),
);
if (!["string", "number", "boolean"].includes(typeof value)) process.exit(1);
process.stdout.write(String(value));
' "${TEMPO_OFFLINE_DIR}/OFFLINE.json" "$1" \
    || die "Paquet hors ligne : champ « $1 » absent ou invalide dans OFFLINE.json."
}

# Contrôle AVANT tout usage : chaque fichier du dossier correspond à l'inventaire,
# aucun fichier n'y a été ajouté, et le paquet est bien celui de CE pack, pour
# CETTE architecture. Le lanceur a déjà contrôlé l'empreinte de sa charge
# entière ; ce second contrôle couvre une extraction incomplète ou un dossier
# désigné à la main.
offline_verify_bundle() { # offline_verify_bundle VERSION_PACK SHA_SOURCE ARCHITECTURE
  local dir="${TEMPO_OFFLINE_DIR}" listed actual
  [[ -d "$dir" ]] || die "Paquet hors ligne introuvable : ${dir}"
  [[ -f "${dir}/OFFLINE.json" && -f "${dir}/SHA256SUMS" ]] \
    || die "Paquet hors ligne incomplet : OFFLINE.json ou SHA256SUMS absent de ${dir}."
  if [[ -n "$(find "$dir" -type l -print -quit)" ]]; then
    die "Paquet hors ligne refusé : il contient un lien symbolique."
  fi
  ( cd "$dir" && sha256sum --check --strict --quiet SHA256SUMS ) >/dev/null 2>&1 \
    || die "Paquet hors ligne altéré : au moins une empreinte ne correspond pas à l'inventaire. Recopiez le fichier d'installation et vérifiez son .sha256."
  listed="$(grep -c '' "${dir}/SHA256SUMS")"
  actual="$(find "$dir" -type f ! -path "${dir}/SHA256SUMS" | grep -c '')"
  [[ "$listed" == "$actual" ]] \
    || die "Paquet hors ligne refusé : ${actual} fichier(s) présent(s) pour ${listed} inventorié(s)."
  node --version >/dev/null 2>&1 \
    || die "Le Node embarqué ne s'exécute pas sur cet hôte (bibliothèque C trop ancienne ?). Debian 12, Ubuntu 22.04 ou plus récent sont attendus."
  [[ "$(offline_get schemaVersion)" == "1" ]] || die "Paquet hors ligne : version d'inventaire non prise en charge."
  [[ "$(offline_get packVersion)" == "$1" && "$(offline_get sourceSha)" == "$2" ]] \
    || die "Le paquet hors ligne ($(offline_get packVersion)) n'est pas celui de ce pack ($1) : aucun mélange de versions n'est permis."
  [[ "$(offline_get architecture)" == "$3" ]] \
    || die "Paquet hors ligne construit pour $(offline_get architecture), hôte en $3 : reconstruisez le paquet sur une machine de même architecture que la cible."
}

# ── Node de l'hôte ───────────────────────────────────────────────────────────
# Déposé hors du répertoire d'état pour servir aux opérations ultérieures, quand
# le dossier temporaire du lanceur aura disparu. Aucun paquet système n'est
# installé pour lui, et un éventuel Node de la distribution n'est pas touché.
offline_install_runtime() {
  local source="${TEMPO_OFFLINE_DIR}/runtime/bin/node" target="${TEMPO_RUNTIME_DIR}/bin/node"
  [[ -x "$source" ]] || die "Paquet hors ligne : Node embarqué absent."
  if [[ -x "$target" ]] && cmp -s "$source" "$target"; then
    return 0
  fi
  priv install -d -m 0755 "${TEMPO_RUNTIME_DIR}" "${TEMPO_RUNTIME_DIR}/bin"
  priv install -m 0755 "$source" "$target"
  ok "Node $(offline_get node) embarqué déposé dans ${TEMPO_RUNTIME_DIR}"
}

# ── Docker Engine et Compose ─────────────────────────────────────────────────
offline_docker_ready() {
  command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}

# Dépôt apt LOCAL, résolu par apt lui-même contre les paquets déjà installés.
# Les listes et le cache du système ne sont ni lus ni modifiés : tout vit dans un
# dossier temporaire, et la seule source connue d'apt pendant l'opération est le
# dossier du paquet.
offline_apt_install() { # offline_apt_install DÉPÔT -> 0 si installé
  local repository="$1" work rc=0
  local -a options
  case "$repository" in
    *[!A-Za-z0-9._/+-]*) warn "Chemin de dépôt local inattendu : ${repository}"; return 1 ;;
  esac
  work="$(mktemp -d "${TMPDIR:-/var/tmp}/tempo-apt.XXXXXX")" || return 1
  install -d -m 0755 "${work}/lists/partial"
  printf 'deb [trusted=yes] file:%s ./\n' "$repository" >"${work}/sources.list"
  options=(
    -o "Dir::Etc::sourcelist=${work}/sources.list"
    -o "Dir::Etc::sourceparts=/dev/null"
    -o "Dir::State::lists=${work}/lists"
    -o "Dir::Cache::pkgcache="
    -o "Dir::Cache::srcpkgcache="
    -o "APT::Get::List-Cleanup=0"
    -o "APT::Sandbox::User=root"
    -o "Acquire::Languages=none"
  )
  # Aucune question ne peut surgir : ni debconf, ni le « quels services
  # redémarrer ? » de needrestart sur Ubuntu Server. La sortie d'apt — des
  # dizaines de lignes — n'est montrée que si l'installation échoue.
  local -a quiet=(env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1)
  priv "${quiet[@]}" apt-get "${options[@]}" update -qq >"${work}/apt.log" 2>&1 || rc=$?
  if (( rc == 0 )); then
    priv "${quiet[@]}" apt-get "${options[@]}" install -y --no-install-recommends \
      docker-ce docker-ce-cli containerd.io docker-compose-plugin iptables openssl ca-certificates apparmor \
      >>"${work}/apt.log" 2>&1 || rc=$?
  fi
  if (( rc != 0 )); then
    warn "Sortie d'apt (fin) :"
    tail -n 25 "${work}/apt.log" >&2 || true
  fi
  priv rm -rf -- "$work"
  return "$rc"
}

# Repli pour une distribution dont le paquet ne porte pas le dépôt : binaires
# statiques officiels, services systemd du pack. iptables doit déjà être là —
# c'est la seule dépendance système que des binaires statiques ne couvrent pas.
offline_static_install() {
  local source="${TEMPO_OFFLINE_DIR}/docker/static" units="${TEMPO_PACK_DIR}/offline/systemd" work
  if ! command -v docker >/dev/null 2>&1; then
    tempo_systemd_available \
      || die "Docker absent et systemd indisponible : l'installation hors ligne de Docker exige systemd."
    [[ -f "${source}/docker.tgz" ]] || die "Paquet hors ligne : binaires statiques de Docker absents."
    command -v iptables >/dev/null 2>&1 \
      || die "Docker a besoin d'iptables, absent de cet hôte, et le paquet hors ligne ne porte pas de dépôt pour ${PRETTY_NAME:-cette distribution}. Installez iptables depuis le support d'installation de la distribution, ou reconstruisez le paquet avec --distros \"${ID:-debian}-${VERSION_ID:-13}\"."
    info "Installation de Docker Engine $(offline_get docker.engine) depuis les binaires statiques embarqués"
    work="$(mktemp -d "${TMPDIR:-/var/tmp}/tempo-docker.XXXXXX")"
    tar -xzf "${source}/docker.tgz" -C "$work" --no-same-owner
    [[ -x "${work}/docker/dockerd" && -x "${work}/docker/docker" && -x "${work}/docker/containerd" ]] \
      || die "Archive statique de Docker inattendue."
    priv install -m 0755 "${work}"/docker/* /usr/local/bin/
    rm -rf -- "$work"
    getent group docker >/dev/null 2>&1 || priv groupadd --system docker
    priv install -m 0644 "${units}/containerd.service" "${units}/docker.service" "${units}/docker.socket" /etc/systemd/system/
    priv systemctl daemon-reload
    priv systemctl enable --now containerd.service docker.socket docker.service >/dev/null 2>&1 \
      || die "Démarrage de Docker impossible. Diagnostic : journalctl -u docker.service -n 50."
  fi
  if ! docker compose version >/dev/null 2>&1; then
    [[ -f "${source}/docker-compose" ]] || die "Paquet hors ligne : plugin Docker Compose absent."
    info "Installation du plugin Docker Compose $(offline_get docker.compose) embarqué"
    priv install -D -m 0755 "${source}/docker-compose" /usr/local/lib/docker/cli-plugins/docker-compose
  fi
}

offline_install_docker() {
  local repository
  offline_docker_ready && return 0
  repository="${TEMPO_OFFLINE_DIR}/docker/apt/${ID:-inconnu}-${VERSION_ID:-0}"
  if ! command -v docker >/dev/null 2>&1 && [[ -f "${repository}/Packages" ]]; then
    info "Docker Engine absent : installation depuis le paquet hors ligne (${PRETTY_NAME:-${ID}}, aucun téléchargement)"
    if offline_apt_install "$repository"; then
      offline_docker_ready && { ok "Docker Engine et Compose installés depuis le paquet hors ligne"; return 0; }
    fi
    warn "L'installation par paquets n'a pas abouti : repli sur les binaires statiques embarqués."
  fi
  offline_static_install
  offline_docker_ready || die "Docker ou son plugin Compose reste indisponible après l'installation hors ligne."
  ok "Docker Engine et Compose disponibles (binaires embarqués)"
}

# ── Images ───────────────────────────────────────────────────────────────────
# Identité d'une image indépendante du magasin d'images de Docker (classique ou
# containerd) : la chaîne des couches non compressées. C'est elle que
# l'inventaire enregistre à la construction du paquet.
offline_layers_fingerprint() { # offline_layers_fingerprint RÉFÉRENCE
  docker image inspect --format '{{json .RootFS.Layers}}' "$1" | sha256sum | awk '{print $1}'
}

offline_load_image() { # offline_load_image CLÉ -> référence locale chargée
  local key="$1" archive reference expected actual
  archive="$(offline_get "images.${key}.archive")" || exit 1
  reference="$(offline_get "images.${key}.ref")" || exit 1
  expected="$(offline_get "images.${key}.layers")" || exit 1
  [[ "$archive" =~ ^images/[a-z]+\.tar\.gz$ && -f "${TEMPO_OFFLINE_DIR}/${archive}" ]] \
    || die "Paquet hors ligne : archive de l'image ${key} absente."
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "Paquet hors ligne : empreinte de l'image ${key} invalide."
  docker load --quiet --input "${TEMPO_OFFLINE_DIR}/${archive}" >/dev/null \
    || die "Chargement de l'image ${key} impossible (espace disque ? docker info)."
  actual="$(offline_layers_fingerprint "$reference")" \
    || die "L'image ${key} est introuvable après son chargement."
  [[ "$actual" == "$expected" ]] \
    || die "L'image ${key} chargée ne correspond pas à l'inventaire du paquet : installation refusée."
  printf '%s' "$reference"
}

# Charge les trois images, étiquette l'image applicative du nom local de
# l'instance et pose le marqueur qui dirige Compose vers les étiquettes locales
# de PostgreSQL et Caddy. Les références épinglées du verrou d'images restent la
# vérité : le paquet doit porter exactement celles-là.
offline_load_images() { # offline_load_images IMAGE_LOCALE PG_ÉPINGLÉE CADDY_ÉPINGLÉE SHA_SOURCE
  local target="$1" postgres_pin="$2" caddy_pin="$3" source_sha="$4" reference key pinned
  reference="$(offline_load_image app)"
  [[ "$reference" == "tempo-bundle/app:${source_sha:0:12}" ]] \
    || die "Paquet hors ligne : l'image applicative n'est pas celle du commit ${source_sha:0:12}."
  docker tag "$reference" "$target"
  ok "Image Tempo chargée depuis le paquet"
  for key in postgres caddy; do
    pinned="$postgres_pin"
    [[ "$key" == postgres ]] || pinned="$caddy_pin"
    [[ "$(offline_get "images.${key}.pinned")" == "$pinned" ]] \
      || die "Paquet hors ligne : l'image ${key} n'est pas celle du verrou d'images du pack."
    reference="$(offline_load_image "$key")"
    [[ "$reference" == "$(offline_alias_ref "$pinned")" ]] \
      || die "Paquet hors ligne : étiquette inattendue pour l'image ${key}."
    ok "Image ${key} chargée depuis le paquet"
  done
  ( umask 077; printf 'Images tierces chargées depuis le paquet hors ligne %s.\n' "$(offline_get packVersion)" >"$(offline_images_marker)" )
}
