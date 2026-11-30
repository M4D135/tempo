#!/usr/bin/env bash
# Fabrique l'installateur HORS LIGNE de Tempo, en un seul fichier.
#
# À lancer sur une machine Linux CONNECTÉE, de la même architecture que la cible,
# munie de Docker, python3, curl, tar, gzip et sha256sum. Le fichier produit
# s'installe ensuite sur un serveur sans aucun accès Internet : il embarque le
# pack vérifié, l'image Tempo déjà construite, PostgreSQL et Caddy épinglés,
# Docker Engine et Compose (dépôt apt local par distribution + binaires
# statiques de repli) et le Node utilisé par les outils du pack sur l'hôte.
#
# Usage :
#   OUT_DIR=/destination scripts/build-linux-offline-bundle.sh ARCHIVE.tar.gz \
#     [--distros "ubuntu-24.04 ubuntu-26.04 debian-12 debian-13"]
#
# ARCHIVE.tar.gz est le pack produit par scripts/build-linux-package.sh, avec son
# fichier .sha256 voisin. Les images construites ou tirées restent dans le Docker
# local de la machine de fabrication ; ce script n'en supprime aucune.
set -Eeuo pipefail

# ─── Utilitaires ───────────────────────────────────────────────────────────────

fail() {
  echo "ERREUR : $*" >&2
  exit 1
}

cleanup() {
  if [[ -n "${WORK:-}" && -d "$WORK" ]]; then
    rm -rf -- "$WORK"
  fi
}
trap cleanup EXIT

# ─── Vérification des arguments ────────────────────────────────────────────────

if [[ $# -lt 1 ]]; then
  echo "Usage : OUT_DIR=/destination $0 ARCHIVE.tar.gz [--distros \"ubuntu-24.04 ubuntu-26.04 debian-12 debian-13\"]" >&2
  exit 1
fi

ARCHIVE="$1"; shift
[[ -f "$ARCHIVE" ]] || fail "Archive introuvable : $ARCHIVE"
ARCHIVE="$(realpath "$ARCHIVE")"

DISTROS_DEFAULT="ubuntu-24.04 ubuntu-26.04 debian-12 debian-13"
DISTROS="$DISTROS_DEFAULT"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --distros)
      [[ $# -ge 2 ]] || fail "--distros nécessite un argument"
      DISTROS="$2"; shift 2 ;;
    *) fail "Argument inconnu : $1" ;;
  esac
done

# Valider chaque distribution
for d in $DISTROS; do
  [[ "$d" =~ ^(ubuntu|debian)-[0-9]+(\.[0-9]+)?$ ]] || fail "Distribution invalide : $d"
done

OUT_DIR="${OUT_DIR:-$(dirname "$ARCHIVE")}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(realpath "$OUT_DIR")"

# ─── Étape 1 : outils, empreinte, extraction ───────────────────────────────────

echo "── Étape 1 : vérification des outils et de l'archive ──"

for tool in docker python3 curl tar gzip sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "Outil manquant : $tool"
done

docker info >/dev/null 2>&1 || fail "Docker daemon inaccessible (docker info échoue)"

SHA_FILE="${ARCHIVE}.sha256"
[[ -f "$SHA_FILE" ]] || fail "Fichier d'empreinte introuvable : $SHA_FILE"

ACTUAL_SHA="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
[[ "$(cat "$SHA_FILE")" == "${ACTUAL_SHA}  $(basename "$ARCHIVE")" ]] \
  || fail "Étape 1 : l'empreinte de l'archive ne correspond pas à son fichier .sha256"

WORK="$(mktemp -d "${TMPDIR:-/var/tmp}/tempo-offline-build.XXXXXX")"
mkdir -p "$WORK/payload"
tar -xzf "$ARCHIVE" -C "$WORK/payload"

PACK="$WORK/payload/tempo"
OFF="$WORK/payload/offline"
[[ -d "$PACK" ]] || fail "Dossier racine tempo/ absent de l'archive"

# ─── Étape 2 : lecture MANIFEST.json et images.lock ─────────────────────────────

echo "── Étape 2 : lecture du manifeste et des images verrouillées ──"

VERSION="$(python3 -c "
import json,sys,re
m=json.load(open(sys.argv[1]))
v=m['version']
if not re.match(r'^linux-\d{8}T\d{6}Z-[0-9a-f]{7}$',v):
    sys.exit(1)
print(v)
" "$PACK/MANIFEST.json")" || fail "Champ 'version' du MANIFEST.json invalide"

SOURCE_SHA="$(python3 -c "
import json,sys,re
m=json.load(open(sys.argv[1]))
s=m['sourceSha']
if not re.match(r'^[0-9a-f]{40}$',s):
    sys.exit(1)
print(s)
" "$PACK/MANIFEST.json")" || fail "Champ 'sourceSha' du MANIFEST.json invalide"

parse_image_ref() {
  local section="$1"
  python3 -c "
import configparser,sys,re
c=configparser.ConfigParser()
c.read(sys.argv[1])
ref=c[sys.argv[2]]['ref']
if not re.match(r'^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$',ref):
    sys.exit(1)
print(ref)
" "$PACK/deploy/linux/images.lock" "$section"
}

NODE_REF="$(parse_image_ref node)" || fail "Référence [node] invalide dans images.lock"
POSTGRES_REF="$(parse_image_ref postgres)" || fail "Référence [postgres] invalide dans images.lock"
CADDY_REF="$(parse_image_ref caddy)" || fail "Référence [caddy] invalide dans images.lock"

# ─── Étape 3 : architecture ─────────────────────────────────────────────────────

echo "── Étape 3 : détection de l'architecture ──"

ARCH="$(docker version --format '{{.Server.Arch}}')"
case "$ARCH" in
  amd64) UNAME_ARCH="x86_64" ;;
  arm64) UNAME_ARCH="aarch64" ;;
  *) fail "Architecture non supportée : $ARCH (attendu amd64 ou arm64)" ;;
esac
PLATFORM="linux/$ARCH"
echo "Architecture : $ARCH ($UNAME_ARCH), plateforme : $PLATFORM"

# ─── Étape 4 : image applicative ────────────────────────────────────────────────

echo "── Étape 4 : construction de l'image applicative ──"

APP_REF="tempo-bundle/app:${SOURCE_SHA:0:12}"
docker build --platform "$PLATFORM" \
  --build-arg "NODE_BASE=$NODE_REF" \
  --tag "$APP_REF" \
  --file "$PACK/deploy/linux/Dockerfile" \
  "$PACK"

# ─── Étape 5 : images tierces ───────────────────────────────────────────────────

echo "── Étape 5 : pull et alias des images tierces ──"

make_alias() {
  local ref="$1"
  local repo="${ref%%:*}"
  repo="${repo%%@*}"
  repo="${repo//\//-}"
  local digest="${ref##*@sha256:}"
  echo "tempo-pinned/${repo}:${digest}"
}

POSTGRES_ALIAS="$(make_alias "$POSTGRES_REF")"
CADDY_ALIAS="$(make_alias "$CADDY_REF")"

docker pull --platform "$PLATFORM" "$POSTGRES_REF"
docker tag "$POSTGRES_REF" "$POSTGRES_ALIAS"

docker pull --platform "$PLATFORM" "$CADDY_REF"
docker tag "$CADDY_REF" "$CADDY_ALIAS"

# ─── Étape 6 : export des images ────────────────────────────────────────────────

echo "── Étape 6 : export des images Docker ──"

mkdir -p "$OFF/images"

# Avec le magasin d'images containerd, une image tirée par empreinte garde
# l'index de toutes les architectures : seule celle de la cible est exportée.
DOCKER_SAVE_OPTIONS=()
if docker save --help 2>&1 | grep -q -- '--platform'; then
  DOCKER_SAVE_OPTIONS=(--platform "$PLATFORM")
fi

layers_sha() {
  docker image inspect --format '{{json .RootFS.Layers}}' "$1" | sha256sum | cut -d' ' -f1
}

export_image() {
  local key="$1" ref="$2"
  echo "  Export de $key ($ref)…"
  docker save "${DOCKER_SAVE_OPTIONS[@]}" "$ref" | gzip -6 > "$OFF/images/${key}.tar.gz"
}

export_image "app" "$APP_REF"
export_image "postgres" "$POSTGRES_ALIAS"
export_image "caddy" "$CADDY_ALIAS"

APP_LAYERS="$(layers_sha "$APP_REF")"
POSTGRES_LAYERS="$(layers_sha "$POSTGRES_ALIAS")"
CADDY_LAYERS="$(layers_sha "$CADDY_ALIAS")"

# ─── Étape 7 : binaire node de l'hôte ───────────────────────────────────────────

echo "── Étape 7 : extraction du binaire node ──"

mkdir -p "$OFF/runtime/bin"
NODE_CID="$(docker create "$APP_REF")"
docker cp "${NODE_CID}:/usr/local/bin/node" "$OFF/runtime/bin/node"
docker rm "$NODE_CID" >/dev/null
chmod 0755 "$OFF/runtime/bin/node"

NODE_VERSION="$(docker run --rm --entrypoint node "$APP_REF" --version)"

# ─── Étape 8 : dépôts apt hors ligne ────────────────────────────────────────────

echo "── Étape 8 : construction des dépôts apt hors ligne ──"

OWNER="$(id -u):$(id -g)"

for distro in $DISTROS; do
  dist_id="${distro%-*}"
  dist_ver="${distro#*-}"
  out_dir="$OFF/docker/apt/${distro}"
  mkdir -p "$out_dir"

  echo "  Préparation du dépôt pour $distro…"

  docker run --rm --platform "$PLATFORM" \
    -v "${out_dir}:/out" \
    -e "DEBIAN_FRONTEND=noninteractive" \
    -e "OWNER=$OWNER" \
    "${dist_id}:${dist_ver}" \
    bash -ec '
      cp /var/lib/dpkg/status /tmp/status.pristine
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends ca-certificates curl apt-utils >/dev/null
      . /etc/os-release
      install -d -m 0755 /etc/apt/keyrings
      curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
      echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
      apt-get update -qq
      mkdir -p /tmp/debs/partial
      apt-get install -y --download-only --no-install-recommends \
        -o Dir::State::status=/tmp/status.pristine \
        -o Dir::Cache::archives=/tmp/debs \
        docker-ce docker-ce-cli containerd.io docker-compose-plugin iptables openssl ca-certificates apparmor
      cd /tmp/debs
      rm -rf partial lock
      ls ./*.deb >/dev/null
      apt-ftparchive packages . > Packages
      cp -a /tmp/debs/. /out/
      chown -R "$OWNER" /out
    '

  # Vérification
  ls "$out_dir"/docker-ce_*.deb >/dev/null 2>&1 || fail "Aucun docker-ce_*.deb trouvé pour $distro"
  [[ -f "$out_dir/Packages" ]] || fail "Fichier Packages absent pour $distro"
done

# ─── Étape 9 : binaires statiques Docker ────────────────────────────────────────

echo "── Étape 9 : téléchargement des binaires statiques ──"

FIRST_DISTRO="${DISTROS%% *}"
FIRST_PACKAGES="$OFF/docker/apt/${FIRST_DISTRO}/Packages"

ENGINE="$(python3 -c "
import sys,re
txt=open(sys.argv[1]).read()
m=re.search(r'^Package:\s+docker-ce\s*\n(?:.*\n)*?^Version:\s+(.+)$',txt,re.MULTILINE)
if not m: sys.exit(1)
v=m.group(1).strip()
# forme 5:29.6.2-1~ubuntu… → 29.6.2
v=re.sub(r'^\d+:','',v)
v=re.sub(r'-.*$','',v)
print(v)
" "$FIRST_PACKAGES")" || fail "Impossible de lire la version de docker-ce dans $FIRST_PACKAGES"

COMPOSE="$(python3 -c "
import sys,re
txt=open(sys.argv[1]).read()
m=re.search(r'^Package:\s+docker-compose-plugin\s*\n(?:.*\n)*?^Version:\s+(.+)$',txt,re.MULTILINE)
if not m: sys.exit(1)
v=m.group(1).strip()
v=re.sub(r'-.*$','',v)
print(v)
" "$FIRST_PACKAGES")" || fail "Impossible de lire la version de docker-compose-plugin dans $FIRST_PACKAGES"

mkdir -p "$OFF/docker/static"

echo "  Téléchargement de docker-${ENGINE}.tgz…"
curl -fL --retry 3 \
  "https://download.docker.com/linux/static/stable/${UNAME_ARCH}/docker-${ENGINE}.tgz" \
  -o "$OFF/docker/static/docker.tgz"

echo "  Téléchargement de docker-compose v${COMPOSE}…"
curl -fL --retry 3 \
  "https://github.com/docker/compose/releases/download/v${COMPOSE}/docker-compose-linux-${UNAME_ARCH}" \
  -o "$OFF/docker/static/docker-compose"
chmod 0755 "$OFF/docker/static/docker-compose"

curl -fL --retry 3 \
  "https://github.com/docker/compose/releases/download/v${COMPOSE}/docker-compose-linux-${UNAME_ARCH}.sha256" \
  -o "$OFF/docker/static/docker-compose.sha256"

# Vérification
EXPECTED_COMPOSE_SHA="$(awk '{print $1}' "$OFF/docker/static/docker-compose.sha256")"
ACTUAL_COMPOSE_SHA="$(sha256sum "$OFF/docker/static/docker-compose" | cut -d' ' -f1)"
[[ "$EXPECTED_COMPOSE_SHA" == "$ACTUAL_COMPOSE_SHA" ]] || fail "Empreinte SHA256 de docker-compose ne correspond pas"
rm -f "$OFF/docker/static/docker-compose.sha256"

# ─── Étape 10 : manifeste OFFLINE.json ──────────────────────────────────────────

echo "── Étape 10 : écriture du manifeste OFFLINE.json ──"

BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

export _OFFLINE_VERSION="$VERSION"
export _OFFLINE_SOURCE_SHA="$SOURCE_SHA"
export _OFFLINE_ARCH="$ARCH"
export _OFFLINE_BUILT_AT="$BUILT_AT"
export _OFFLINE_APP_REF="$APP_REF"
export _OFFLINE_APP_LAYERS="$APP_LAYERS"
export _OFFLINE_POSTGRES_REF="$POSTGRES_REF"
export _OFFLINE_POSTGRES_ALIAS="$POSTGRES_ALIAS"
export _OFFLINE_POSTGRES_LAYERS="$POSTGRES_LAYERS"
export _OFFLINE_CADDY_REF="$CADDY_REF"
export _OFFLINE_CADDY_ALIAS="$CADDY_ALIAS"
export _OFFLINE_CADDY_LAYERS="$CADDY_LAYERS"
export _OFFLINE_ENGINE="$ENGINE"
export _OFFLINE_COMPOSE="$COMPOSE"
export _OFFLINE_DISTROS="$DISTROS"
export _OFFLINE_NODE="$NODE_VERSION"
export _OFFLINE_OFF_DIR="$OFF"

python3 <<'PY'
import json, os

distros = os.environ["_OFFLINE_DISTROS"].split()

manifest = {
    "schemaVersion": 1,
    "packVersion": os.environ["_OFFLINE_VERSION"],
    "sourceSha": os.environ["_OFFLINE_SOURCE_SHA"],
    "architecture": os.environ["_OFFLINE_ARCH"],
    "builtAt": os.environ["_OFFLINE_BUILT_AT"],
    "images": {
        "app": {
            "archive": "images/app.tar.gz",
            "ref": os.environ["_OFFLINE_APP_REF"],
            "layers": os.environ["_OFFLINE_APP_LAYERS"],
        },
        "postgres": {
            "archive": "images/postgres.tar.gz",
            "ref": os.environ["_OFFLINE_POSTGRES_ALIAS"],
            "pinned": os.environ["_OFFLINE_POSTGRES_REF"],
            "layers": os.environ["_OFFLINE_POSTGRES_LAYERS"],
        },
        "caddy": {
            "archive": "images/caddy.tar.gz",
            "ref": os.environ["_OFFLINE_CADDY_ALIAS"],
            "pinned": os.environ["_OFFLINE_CADDY_REF"],
            "layers": os.environ["_OFFLINE_CADDY_LAYERS"],
        },
    },
    "docker": {
        "engine": os.environ["_OFFLINE_ENGINE"],
        "compose": os.environ["_OFFLINE_COMPOSE"],
        "apt": distros,
        "static": True,
    },
    "node": os.environ["_OFFLINE_NODE"],
}

out = os.path.join(os.environ["_OFFLINE_OFF_DIR"], "OFFLINE.json")
with open(out, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY

# ─── Étape 11 : SHA256SUMS ──────────────────────────────────────────────────────

echo "── Étape 11 : génération du SHA256SUMS ──"

(
  cd "$OFF"
  find . -type f ! -name 'SHA256SUMS' -print0 | LC_ALL=C sort -z | \
  while IFS= read -r -d '' f; do
    sha256sum "$f"
  done
) > "$OFF/SHA256SUMS"

# ─── Étape 12 : assemblage de l'installateur ────────────────────────────────────

echo "── Étape 12 : assemblage de l'installateur hors ligne ──"

export _ASSEMBLE_WORK="$WORK"
export _ASSEMBLE_PACK="$PACK"
export _ASSEMBLE_OFF="$OFF"
export _ASSEMBLE_OUT_DIR="$OUT_DIR"
export _ASSEMBLE_VERSION="$VERSION"
export _ASSEMBLE_SOURCE_SHA="$SOURCE_SHA"
export _ASSEMBLE_ARCH="$ARCH"
export _ASSEMBLE_BUILT_AT="$BUILT_AT"

python3 <<'PY'
import os, sys, re, hashlib, tarfile, struct, stat, shutil

WORK = os.environ["_ASSEMBLE_WORK"]
PACK = os.environ["_ASSEMBLE_PACK"]
OFF = os.environ["_ASSEMBLE_OFF"]
OUT_DIR = os.environ["_ASSEMBLE_OUT_DIR"]
VERSION = os.environ["_ASSEMBLE_VERSION"]
SOURCE_SHA = os.environ["_ASSEMBLE_SOURCE_SHA"]
ARCH = os.environ["_ASSEMBLE_ARCH"]

PAYLOAD_DIR = os.path.join(WORK, "payload")
PAYLOAD_TAR = os.path.join(WORK, "payload.tar")

# ── Construire payload.tar (non compressé, format GNU) ──

name_re = re.compile(r'^(tempo|offline)/[][A-Za-z0-9._@+()~%/-]+$')

files = []
for root, dirs, filenames in os.walk(PAYLOAD_DIR):
    for fn in filenames:
        full = os.path.join(root, fn)
        if os.path.islink(full) or not os.path.isfile(full):
            sys.exit(f"ERREUR : lien symbolique ou fichier spécial interdit : {full}")
        rel = os.path.relpath(full, PAYLOAD_DIR)
        if not name_re.match(rel):
            sys.exit(f"ERREUR : nom de fichier invalide : {rel}")
        files.append((rel, full))

files.sort(key=lambda x: x[0])

with tarfile.open(PAYLOAD_TAR, "w", format=tarfile.GNU_FORMAT) as tf:
    for rel, full in files:
        st = os.lstat(full)
        if not stat.S_ISREG(st.st_mode):
            sys.exit(f"ERREUR : fichier non régulier : {rel}")
        mode = 0o755 if (st.st_mode & stat.S_IXUSR) else 0o644
        mtime = 0 if rel.startswith("offline/") else int(st.st_mtime)
        ti = tarfile.TarInfo(name=rel)
        ti.size = st.st_size
        ti.mtime = mtime
        ti.mode = mode
        ti.uid = 0
        ti.gid = 0
        ti.uname = ""
        ti.gname = ""
        ti.type = tarfile.REGTYPE
        with open(full, "rb") as fh:
            tf.addfile(ti, fh)

# ── SHA256 du payload.tar (par blocs de 8 Mio) ──
payload_sha = hashlib.sha256()
with open(PAYLOAD_TAR, "rb") as f:
    while True:
        chunk = f.read(8 * 1024 * 1024)
        if not chunk:
            break
        payload_sha.update(chunk)
PAYLOAD_SHA256 = payload_sha.hexdigest()

# ── Gabarit de l'en-tête ──
template_path = os.path.join(PACK, "deploy", "linux", "launcher", "tempo-offline-installer.sh.in")
with open(template_path, "r", encoding="utf-8") as f:
    header = f.read()
tool_marker = "@TEMPO_TASK_TOOL@"
if header.count(tool_marker) > 1:
    sys.exit("Marqueur de l’outil de tâches dupliqué")
# Les packs antérieurs portent un lanceur sans cette option.
if tool_marker in header:
    with open(os.path.join(PACK, "deploy/linux/bin/tempo-taches.sh"), encoding="utf-8") as tool:
        header = header.replace(tool_marker, tool.read().rstrip("\n"))

# Vérifier que chaque marqueur est présent exactement une fois
markers = [
    "@TEMPO_BUNDLE_VERSION@",
    "@TEMPO_SOURCE_COMMIT@",
    "@TEMPO_ARCHITECTURE@",
    "@TEMPO_PAYLOAD_SHA256@",
    "@TEMPO_PAYLOAD_BYTES@",
    "@TEMPO_HEADER_BYTES@",
]
for m in markers:
    count = header.count(m)
    if count != 1:
        sys.exit(f"ERREUR : marqueur {m} trouvé {count} fois (attendu 1)")

# Remplacements qui changent la taille
header = header.replace("@TEMPO_BUNDLE_VERSION@", VERSION)
header = header.replace("@TEMPO_SOURCE_COMMIT@", SOURCE_SHA)
header = header.replace("@TEMPO_ARCHITECTURE@", ARCH)
header = header.replace("@TEMPO_PAYLOAD_SHA256@", PAYLOAD_SHA256)

# Taille de l'en-tête après les 4 premiers remplacements
header_bytes = header.encode("utf-8")
header_size = len(header_bytes)

# Taille du payload
payload_size = os.path.getsize(PAYLOAD_TAR)

# Remplacements à taille constante (zéros à gauche)
def pad_marker(marker, value):
    marker_len = len(marker)
    val_str = str(value)
    if len(val_str) > marker_len:
        sys.exit(f"ERREUR : valeur {val_str} trop longue pour le marqueur {marker} (len={marker_len})")
    return val_str.zfill(marker_len)

header = header.replace("@TEMPO_PAYLOAD_BYTES@", pad_marker("@TEMPO_PAYLOAD_BYTES@", payload_size))
header = header.replace("@TEMPO_HEADER_BYTES@", pad_marker("@TEMPO_HEADER_BYTES@", header_size))

# Vérification finale
if re.search(r'@TEMPO_[A-Z_0-9]+@', header):
    sys.exit("ERREUR : des marqueurs @TEMPO_…@ subsistent dans l'en-tête")

if not header.endswith("__TEMPO_PAYLOAD_BELOW__\n"):
    sys.exit("ERREUR : l'en-tête ne se termine pas par __TEMPO_PAYLOAD_BELOW__\\n")

header_bytes = header.encode("utf-8")

# Vérifier que la taille n'a pas changé
if len(header_bytes) != header_size:
    sys.exit(f"ERREUR : taille de l'en-tête a changé ({len(header_bytes)} != {header_size})")

# ── Écrire l'installateur ──
out_name = f"tempo-installer-hors-ligne-{VERSION}-{ARCH}.sh"
out_path = os.path.join(OUT_DIR, out_name)

if os.path.exists(out_path):
    sys.exit(f"ERREUR : le fichier existe déjà : {out_path}")

tmp_path = os.path.join(OUT_DIR, f".tempo-offline-build-{os.getpid()}.tmp")
try:
    with open(tmp_path, "wb") as out_f:
        out_f.write(header_bytes)
        with open(PAYLOAD_TAR, "rb") as pf:
            while True:
                chunk = pf.read(8 * 1024 * 1024)
                if not chunk:
                    break
                out_f.write(chunk)
    os.chmod(tmp_path, 0o755)
    os.replace(tmp_path, out_path)
finally:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)

# ── Fichier .sha256 ──
final_sha = hashlib.sha256()
with open(out_path, "rb") as f:
    while True:
        chunk = f.read(8 * 1024 * 1024)
        if not chunk:
            break
        final_sha.update(chunk)
FINAL_SHA256 = final_sha.hexdigest()

sha_path = out_path + ".sha256"
with open(sha_path, "w", encoding="utf-8") as f:
    f.write(f"{FINAL_SHA256}  {out_name}\n")

# Exposer les résultats pour l'affichage final
with open(os.path.join(WORK, "_result.txt"), "w") as rf:
    rf.write(f"{out_path}\n")
    rf.write(f"{os.path.getsize(out_path)}\n")
    rf.write(f"{FINAL_SHA256}\n")
PY

# ─── Étape 13 : affichage du résumé ─────────────────────────────────────────────

echo "── Étape 13 : résumé ──"

mapfile -t RESULT_LINES <"$WORK/_result.txt"
[[ ${#RESULT_LINES[@]} -eq 3 ]] || fail "Étape 12 : résultat d'assemblage illisible"
OUT_PATH="${RESULT_LINES[0]}"
FILE_SIZE="${RESULT_LINES[1]}"
FINAL_SHA256="${RESULT_LINES[2]}"
[[ "$FILE_SIZE" =~ ^[0-9]+$ ]] || fail "Étape 12 : taille du fichier illisible"
SIZE_MIB="$(( FILE_SIZE / 1048576 ))"

echo ""
echo "═══════════════════════════════════════════════════════════"
echo "  Installateur hors ligne Tempo — construction terminée"
echo "═══════════════════════════════════════════════════════════"
echo "  Fichier       : $OUT_PATH"
echo "  Taille        : ${SIZE_MIB} Mio"
echo "  SHA256        : $FINAL_SHA256"
echo "  Version       : $VERSION"
echo "  Source (sha)  : $SOURCE_SHA"
echo "  Architecture  : $ARCH ($UNAME_ARCH)"
echo "  Docker Engine : $ENGINE"
echo "  Docker Compose: $COMPOSE"
echo "  Node.js       : $NODE_VERSION"
echo "  Distributions : $DISTROS"
echo "═══════════════════════════════════════════════════════════"
echo ""
echo "Copiez le fichier .sh et son .sha256 sur la machine cible, puis : sudo bash $(basename "$OUT_PATH")"
