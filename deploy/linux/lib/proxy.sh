#!/usr/bin/env bash
# proxy.sh — adresses, certificat et configuration du proxy d'une instance.
#
# Chargé après lib/common.sh, une fois l'état exporté (state_export).
#
# Principe : le proxy ne porte plus aucune adresse (deploy/linux/proxy/
# Caddyfile.in répond par toute adresse et tout nom). Seul le CERTIFICAT connaît
# les adresses du serveur. Il est émis ici, par l'autorité locale de l'instance,
# pour toutes les adresses relevées, puis réémis dès qu'elles changent.
#
# Où vit quoi :
#   <état>/caddy/Caddyfile               fichier rendu, monté dans le proxy
#   <état>/caddy/tempo-lan-root-ca.crt   certificat PUBLIC de l'autorité
#   <état>/caddy/site.crt                certificat PUBLIC du serveur
#   <état>/caddy/certificat.html         page d'aide servie aux postes
#   <état>/caddy/adresses.conf           adresses et noms déclarés par l'exploitant
#   <état>/caddy/relais.conf             relais du PC hôte, s'il s'est présenté
#   <état>/secrets/tls-ca.key            clé de l'autorité (0600, jamais dans un conteneur)
#   <état>/secrets/tls-site.key          clé du serveur (0600)
#   volume du proxy, /data/tempo/        copie déployée : tls/ et www/
#
# Le répertoire d'état est la source ; le volume se reconstruit depuis lui.
# « caddy/ » et « secrets/ » font partie des sauvegardes.

PROXY_FORMAT_MARK='# tempo-proxy-format: 2'
# Nom interne présenté aux clients qui n'envoient pas de nom (accès par adresse
# IP) : il figure dans le certificat et dans le Caddyfile, nulle part ailleurs.
PROXY_INTERNAL_NAME='tempo-serveur'
# 397 jours : sous la limite de 398 jours des navigateurs et bien sous les
# 825 jours qu'Apple impose aussi aux autorités privées (au-delà, Safari refuse
# le certificat même quand l'autorité est installée).
PROXY_LEAF_DAYS=397
PROXY_RENEW_DAYS=30
PROXY_CA_DAYS=3650
PROXY_MAX_ENTRIES=48

proxy_caddyfile() { printf '%s/caddy/Caddyfile' "$TEMPO_STATE_DIR"; }
proxy_ca_cert() { printf '%s/caddy/tempo-lan-root-ca.crt' "$TEMPO_STATE_DIR"; }
proxy_ca_key() { printf '%s/secrets/tls-ca.key' "$TEMPO_STATE_DIR"; }
proxy_site_cert() { printf '%s/caddy/site.crt' "$TEMPO_STATE_DIR"; }
proxy_site_key() { printf '%s/secrets/tls-site.key' "$TEMPO_STATE_DIR"; }
proxy_page_file() { printf '%s/caddy/certificat.html' "$TEMPO_STATE_DIR"; }
proxy_declared_file() { printf '%s/caddy/adresses.conf' "$TEMPO_STATE_DIR"; }
proxy_relay_file() { printf '%s/caddy/relais.conf' "$TEMPO_STATE_DIR"; }

# 0 : aucun fichier ; 1 : ancien format (une seule adresse, certificat interne
# de Caddy) ; 2 : toute adresse.
proxy_format() {
  local file
  file="$(proxy_caddyfile)"
  if [[ ! -f "$file" ]]; then printf 0; return 0; fi
  if grep -qxF -- "$PROXY_FORMAT_MARK" "$file"; then printf 2; else printf 1; fi
}

# ── Formes acceptées ─────────────────────────────────────────────────────────
proxy_is_ipv4() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  local octet
  for octet in "${BASH_REMATCH[@]:1}"; do
    (( 10#$octet <= 255 )) || return 1
  done
  return 0
}

proxy_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

proxy_is_name() {
  local label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
  (( ${#1} >= 1 && ${#1} <= 253 )) || return 1
  [[ "$1" =~ ^${label}(\.${label})*$ ]] || return 1
  # Une suite de chiffres et de points est une adresse mal écrite, pas un nom.
  [[ ! "$1" =~ ^[0-9.]+$ ]]
}

# ── Ce que le serveur sait de lui-même ───────────────────────────────────────
# Adresses IPv4 des vraies interfaces. Les ponts de Docker et de virtualisation
# ne mènent à ce serveur depuis aucun poste : ils ne sont pas retenus.
proxy_local_addresses() {
  command -v ip >/dev/null 2>&1 || return 0
  local interface address
  while read -r interface address; do
    case "$interface" in
      lo|docker*|br-*|veth*|virbr*|vnet*|vboxnet*|vmnet*|cni*|flannel*|lxc*|podman*) continue ;;
    esac
    address="${address%%/*}"
    case "$address" in 127.*|169.254.*|'') continue ;; esac
    if proxy_is_ipv4 "$address"; then printf '%s\n' "$address"; fi
  done < <(ip -4 -o addr show scope global 2>/dev/null | awk '{print $2, $4}')
  return 0
}

# Nom court et nom complet de la machine. « hostname -f » interroge le DNS quand
# le nom n'est pas dans /etc/hosts : sur un réseau où il reste muet, la question
# est abandonnée au bout de deux secondes.
proxy_local_names() {
  local name
  for name in "$(hostname 2>/dev/null || true)" "$(timeout 2 hostname -f 2>/dev/null || true)"; do
    name="$(proxy_lower "$name")"
    case "$name" in ''|localhost|localhost.localdomain) continue ;; esac
    if proxy_is_name "$name"; then printf '%s\n' "$name"; fi
  done
  return 0
}

# Adresses et noms déclarés par l'exploitant, un par ligne, « # » pour commenter.
proxy_declared() {
  local file line
  file="$(proxy_declared_file)"
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="${line//[[:space:]]/}"
    line="$(proxy_lower "$line")"
    [[ -n "$line" ]] || continue
    if proxy_is_ipv4 "$line" || proxy_is_name "$line"; then printf '%s\n' "$line"; fi
  done <"$file"
  return 0
}

proxy_relay_get() { # proxy_relay_get CLÉ -> valeur enregistrée, vide sinon
  local file
  file="$(proxy_relay_file)"
  [[ -f "$file" ]] || return 0
  sed -n "s/^${1}=//p" "$file" | tail -n1
}

# Adresses du PC hôte annoncées par son relais (voir proxy_discover_relay).
proxy_relay_addresses() {
  local raw address
  raw="$(proxy_relay_get adresses)"
  for address in ${raw//,/ }; do
    if proxy_is_ipv4 "$address"; then printf '%s\n' "$address"; fi
  done
  return 0
}

# Adresse depuis laquelle le relais du PC hôte nous parle : la seule dont le
# proxy accepte l'en-tête PROXY, qui porte l'adresse réelle du poste.
proxy_trusted_relay() {
  local gateway
  gateway="$(proxy_relay_get passerelle)"
  if proxy_is_ipv4 "$gateway"; then printf '%s' "$gateway"; fi
  return 0
}

# ── Passerelle virtuelle et relais du PC hôte ────────────────────────────────
proxy_default_gateway() {
  command -v ip >/dev/null 2>&1 || return 0
  ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "via") {print $(i + 1); exit}}'
}

# La passerelle porte-t-elle une carte réseau VIRTUELLE ? Alors ce serveur est
# une machine virtuelle placée derrière son hôte (réseau privé de libvirt,
# VirtualBox, VMware, Hyper-V, Xen, Parallels) : aucun poste du réseau ne
# l'atteint directement. Une VM en pont, elle, a pour passerelle le routeur du
# site, dont la carte est matérielle.
proxy_gateway_mac() {
  ip neigh show "$1" 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "lladdr") {print tolower($(i + 1)); exit}}'
}

proxy_virtual_gateway() { # proxy_virtual_gateway [probe] -> adresse de la passerelle si elle est virtuelle
  local gateway mac
  gateway="$(proxy_default_gateway)"
  proxy_is_ipv4 "$gateway" || return 0
  mac="$(proxy_gateway_mac "$gateway")"
  # Carte de la passerelle encore inconnue (aucun échange avec elle) : sur une
  # machine VIRTUELLE seulement, et seulement à la demande de l'exploitant
  # (installation, commande), une ouverture de connexion suffit à la révéler.
  # Un serveur physique n'envoie jamais rien à son routeur pour cela.
  if [[ -z "$mac" && "${1:-}" == probe ]] && command -v systemd-detect-virt >/dev/null 2>&1 \
    && systemd-detect-virt --vm --quiet 2>/dev/null; then
    timeout 1 bash -c 'exec 3<>"/dev/tcp/$1/80"' _ "$gateway" >/dev/null 2>&1 || true
    mac="$(proxy_gateway_mac "$gateway")"
  fi
  case "${mac:0:8}" in
    52:54:00|08:00:27|00:50:56|00:0c:29|00:05:69|00:15:5d|00:16:3e|00:1c:42) printf '%s' "$gateway" ;;
  esac
  return 0
}

# Interroge le relais du PC hôte (bin/tempo-relais.sh) sur la passerelle : il
# répond par la liste des adresses de ce PC, celles que les postes utilisent.
# Rien n'est demandé à une passerelle matérielle : un serveur posé sur un vrai
# réseau n'émet aucune question vers son routeur. Après un échec, la question
# n'est reposée qu'un quart d'heure plus tard.
proxy_discover_relay() { # proxy_discover_relay [force]
  [[ "${TEMPO_PROFILE:-standard}" == standard ]] || return 0
  local gateway file now last response body known addresses
  file="$(proxy_relay_file)"
  if [[ "${1:-}" == force ]]; then gateway="$(proxy_virtual_gateway probe)"; else gateway="$(proxy_virtual_gateway)"; fi
  if ! proxy_is_ipv4 "$gateway"; then
    return 0
  fi
  now="$(date +%s)"
  known="$(proxy_trusted_relay)"
  if [[ "${1:-}" != force && "$known" != "$gateway" ]]; then
    last="$(proxy_relay_get essai)"
    if [[ "$last" =~ ^[0-9]+$ ]] && (( now - last < 900 )); then return 0; fi
  fi
  response="$(timeout 3 bash -c '
    exec 3<>"/dev/tcp/$1/80" || exit 1
    printf "GET /__tempo/relais-hote HTTP/1.0\r\nHost: tempo-relais\r\nConnection: close\r\n\r\n" >&3
    head -c 4096 <&3
  ' _ "$gateway" 2>/dev/null | tr -d '\r')" || response=""
  body="$(printf '%s\n' "$response" | sed -e '1,/^$/d' | sed -n 1p)"
  local ipv4='[0-9]{1,3}(\.[0-9]{1,3}){3}'
  if [[ "$response" == HTTP/1.?\ 200* && "$body" =~ ^\{\"relais\":\"tempo\",\"version\":1,\"adresses\":\[((\"${ipv4}\"(,\"${ipv4}\"){0,15})?)\]\}$ ]]; then
    addresses="${BASH_REMATCH[1]//\"/}"
    if [[ "$known" != "$gateway" || "$(proxy_relay_get adresses)" != "$addresses" ]]; then
      printf 'passerelle=%s\nadresses=%s\nvu=%s\n' "$gateway" "$addresses" "$now" >"${file}.new"
      chmod 0644 "${file}.new"
      mv -f -- "${file}.new" "$file"
    fi
    return 0
  fi
  # Pas de relais (ou plus de relais) : un relais déjà connu sur cette même
  # passerelle reste de confiance, ses adresses restent dans le certificat.
  # Un autre service web qui répond sur la passerelle n'est réinterrogé qu'un
  # quart d'heure plus tard. Si rien n'y écoute, la question est reposée au
  # passage suivant du suivi : un relais tout juste posé sert dans la minute.
  if [[ "$known" != "$gateway" ]]; then
    if [[ -n "$response" ]]; then
      printf 'essai=%s\n' "$now" >"${file}.new"
    elif [[ -s "$file" ]]; then
      : >"${file}.new"
    else
      return 0
    fi
    chmod 0644 "${file}.new"
    mv -f -- "${file}.new" "$file"
  fi
  return 0
}

# ── Entrées du certificat ────────────────────────────────────────────────────
proxy_san_wanted() { # -> « DNS:nom » et « IP:adresse », triées, sans doublon
  {
    printf 'DNS:%s\n' "$PROXY_INTERNAL_NAME"
    local entry
    for entry in "$TEMPO_LAN_HOST" $(proxy_local_names) $(proxy_declared) $(proxy_local_addresses) $(proxy_relay_addresses); do
      if proxy_is_ipv4 "$entry"; then
        printf 'IP:%s\n' "$entry"
      elif proxy_is_name "$entry"; then
        printf 'DNS:%s\n' "$(proxy_lower "$entry")"
      fi
    done
  } | LC_ALL=C sort -u
}

proxy_san_of() { # proxy_san_of CERTIFICAT -> mêmes formes, triées
  openssl x509 -in "$1" -noout -ext subjectAltName 2>/dev/null \
    | tr ',' '\n' \
    | sed -n -e 's/^[[:space:]]*DNS:/DNS:/p' -e 's/^[[:space:]]*IP Address:/IP:/p' \
    | LC_ALL=C sort -u
}

# Le certificat en place convient-il ? Rend le motif d'une nouvelle émission,
# vide s'il n'y en a pas. Une adresse disparue ne déclenche RIEN : un serveur
# qui va et vient entre deux réseaux garde un certificat valable pour les deux.
proxy_leaf_reason() {
  local cert ca missing
  cert="$(proxy_site_cert)"
  ca="$(proxy_ca_cert)"
  [[ -s "$cert" && -s "$(proxy_site_key)" ]] || { printf 'aucun certificat'; return 0; }
  openssl x509 -in "$cert" -noout -checkend "$(( PROXY_RENEW_DAYS * 86400 ))" >/dev/null 2>&1 \
    || { printf 'échéance proche'; return 0; }
  openssl verify -CAfile "$ca" "$cert" >/dev/null 2>&1 \
    || { printf 'autorité différente'; return 0; }
  if [[ "${PROXY_REBUILD:-0}" == 1 ]]; then
    [[ "$(proxy_san_wanted)" == "$(proxy_san_of "$cert")" ]] || printf 'liste des adresses modifiée'
    return 0
  fi
  # « sed -n 1p » lit tout : aucune commande amont n'est coupée en cours d'écriture.
  missing="$(LC_ALL=C comm -23 <(proxy_san_wanted) <(proxy_san_of "$cert") | sed -n 1p)"
  [[ -z "$missing" ]] || printf 'nouvelle adresse : %s' "${missing#*:}"
  return 0
}

# Entrées du prochain certificat : celles voulues, plus celles que le certificat
# en place couvre déjà (adresses d'un autre réseau où le serveur reviendra),
# tant que la liste reste raisonnable. Une échéance ou un retrait repart de la
# seule liste voulue.
proxy_san_next() { # proxy_san_next MOTIF
  local cert count
  cert="$(proxy_site_cert)"
  if [[ "$1" == nouvelle\ adresse* && -s "$cert" ]]; then
    count="$( { proxy_san_wanted; proxy_san_of "$cert"; } | LC_ALL=C sort -u | grep -c '' )"
    if (( count <= PROXY_MAX_ENTRIES )); then
      { proxy_san_wanted; proxy_san_of "$cert"; } | LC_ALL=C sort -u
      return 0
    fi
  fi
  proxy_san_wanted | sed -n "1,${PROXY_MAX_ENTRIES}p"
}

# ── Autorité locale ──────────────────────────────────────────────────────────
proxy_ca_matches() { # la clé de l'autorité est-elle celle de son certificat ?
  local cert key from_cert from_key
  cert="$(proxy_ca_cert)"
  key="$(proxy_ca_key)"
  [[ -s "$cert" && -s "$key" ]] || return 1
  from_cert="$(openssl x509 -in "$cert" -noout -pubkey 2>/dev/null)" || return 1
  from_key="$(openssl pkey -in "$key" -pubout 2>/dev/null)" || return 1
  [[ -n "$from_cert" && "$from_cert" == "$from_key" ]]
}

proxy_work_dir() { # dossier privé, sous l'état de l'instance
  mktemp -d "${TEMPO_STATE_DIR}/.tls-work.XXXXXXXX"
}

# Une instance installée avant ce format faisait émettre ses certificats par
# l'autorité interne de Caddy. Elle est REPRISE telle quelle : les postes qui
# lui font déjà confiance n'ont rien à refaire.
proxy_adopt_caddy_ca() {
  local volume work authority=/data/caddy/pki/authorities/local image
  volume="$(instance_volume caddy_data)"
  docker volume inspect "$volume" >/dev/null 2>&1 || return 1
  image="$(runtime_image_ref "$TEMPO_CADDY_IMAGE")"
  work="$(proxy_work_dir)" || return 1
  # Lecture seule, sans réseau : le volume n'est pas modifié.
  if ( umask 077
      docker run --rm --network none --mount "type=volume,src=${volume},dst=/data,readonly" \
        --entrypoint cat "$image" "${authority}/root.key" >"${work}/root.key" 2>/dev/null \
      && docker run --rm --network none --mount "type=volume,src=${volume},dst=/data,readonly" \
        --entrypoint cat "$image" "${authority}/root.crt" >"${work}/root.crt" 2>/dev/null ) \
    && openssl x509 -in "${work}/root.crt" -noout >/dev/null 2>&1; then
    install -m 0600 "${work}/root.key" "$(proxy_ca_key)"
    install -m 0644 "${work}/root.crt" "$(proxy_ca_cert)"
    rm -rf -- "$work"
    if proxy_ca_matches; then return 0; fi
    rm -f -- "$(proxy_ca_key)"
    return 1
  fi
  rm -rf -- "$work"
  return 1
}

proxy_generate_ca() {
  local work
  work="$(proxy_work_dir)" || die "Création du dossier de travail du certificat impossible."
  # Configuration propre à cette émission : rien ne dépend de l'openssl.cnf de
  # la distribution.
  cat >"${work}/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
utf8 = yes
string_mask = utf8only
[dn]
O = Tempo
CN = Tempo - Autorité locale (${TEMPO_INSTANCE_ID:0:8})
[v3]
basicConstraints = critical,CA:TRUE,pathlen:0
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
EOF
  if ! ( umask 077
    openssl ecparam -name prime256v1 -genkey -noout -out "${work}/ca.key" 2>/dev/null \
      && openssl req -x509 -new -config "${work}/ca.cnf" -key "${work}/ca.key" -sha256 \
        -days "$PROXY_CA_DAYS" -out "${work}/ca.crt" 2>/dev/null ); then
    rm -rf -- "$work"
    die "Création de l'autorité locale impossible (openssl)."
  fi
  install -m 0600 "${work}/ca.key" "$(proxy_ca_key)"
  install -m 0644 "${work}/ca.crt" "$(proxy_ca_cert)"
  rm -rf -- "$work"
}

proxy_ensure_ca() {
  if proxy_ca_matches; then return 0; fi
  if [[ "$(proxy_format)" == 1 ]] && proxy_adopt_caddy_ca; then
    ok "Autorité locale conservée : les postes qui lui font déjà confiance n'ont rien à refaire"
    return 0
  fi
  [[ ! -e "$(proxy_ca_key)" ]] \
    || die "La clé de l'autorité locale ne correspond plus à son certificat ($(proxy_ca_cert)). Restaurez « caddy » et « secrets » depuis une sauvegarde de cette instance."
  proxy_generate_ca
  ok "Autorité locale créée pour cette instance"
}

proxy_ca_fingerprint() { # empreinte SHA-256 du certificat de l'autorité, par groupes
  openssl x509 -in "$(proxy_ca_cert)" -noout -fingerprint -sha256 2>/dev/null \
    | sed -e 's/^.*=//' -e 's/:/ /g'
}

proxy_cert_field() { # proxy_cert_field CERTIFICAT subject|enddate
  case "$2" in
    subject) openssl x509 -in "$1" -noout -subject -nameopt utf8,sep_multiline 2>/dev/null | sed -n 's/^[[:space:]]*CN=//p' | tail -n1 ;;
    enddate)
      local raw
      raw="$(openssl x509 -in "$1" -noout -enddate 2>/dev/null | sed 's/^notAfter=//')"
      date -u -d "$raw" '+%d/%m/%Y' 2>/dev/null || printf '%s' "$raw"
      ;;
  esac
}

# ── Certificat du serveur ────────────────────────────────────────────────────
proxy_issue_leaf() { # proxy_issue_leaf DOSSIER ENTRÉE… -> DOSSIER/site.crt et site.key
  local work="$1" san="" entry
  shift
  (( $# > 0 )) || die "Aucune adresse à inscrire dans le certificat."
  for entry in "$@"; do san+="${san:+,}${entry}"; done
  cat >"${work}/site.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
O = Tempo
CN = Tempo
EOF
  cat >"${work}/site.ext" <<EOF
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = ${san}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
EOF
  if ! ( umask 077
    openssl ecparam -name prime256v1 -genkey -noout -out "${work}/site.key" 2>/dev/null \
      && openssl req -new -config "${work}/site.cnf" -key "${work}/site.key" -out "${work}/site.csr" 2>/dev/null \
      && openssl x509 -req -in "${work}/site.csr" -CA "$(proxy_ca_cert)" -CAkey "$(proxy_ca_key)" \
        -set_serial "0x$(openssl rand -hex 16)" -days "$PROXY_LEAF_DAYS" -sha256 \
        -extfile "${work}/site.ext" -out "${work}/site.crt" 2>/dev/null ); then
    die "Émission du certificat du serveur impossible (openssl)."
  fi
  openssl verify -CAfile "$(proxy_ca_cert)" "${work}/site.crt" >/dev/null 2>&1 \
    || die "Le certificat émis ne se vérifie pas contre l'autorité locale."
  rm -f -- "${work}/site.cnf" "${work}/site.ext" "${work}/site.csr"
}

# ── Fichiers rendus ──────────────────────────────────────────────────────────
# Remplace toutes les occurrences d'un jeton, par découpage : la valeur n'est
# jamais interprétée (bash 5.2 donne un sens à « & » dans « ${x//a/b} »).
proxy_fill() { # proxy_fill TEXTE JETON VALEUR -> texte rempli
  local text="$1" token="$2" value="$3" done_part=""
  while [[ "$text" == *"$token"* ]]; do
    done_part+="${text%%"$token"*}${value}"
    text="${text#*"$token"}"
  done
  printf '%s' "${done_part}${text}"
}

proxy_html() { # texte -> texte sûr dans une page HTML
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

proxy_https_suffix() { [[ "${TEMPO_HTTPS_PORT}" == 443 ]] || printf ':%s' "$TEMPO_HTTPS_PORT"; }

proxy_render_caddyfile() { # proxy_render_caddyfile SORTIE
  local template servers="" relay
  template="$(cat "${TEMPO_PACK_DIR}/proxy/Caddyfile.in")" || die "Gabarit du proxy introuvable dans le pack."
  relay="$(proxy_trusted_relay)"
  if [[ -n "$relay" ]]; then
    servers=$'\t# Relais du PC hôte : lui seul peut annoncer l\'adresse réelle du poste.\n'
    servers+=$'\tservers {\n\t\tlistener_wrappers {\n\t\t\tproxy_protocol {\n\t\t\t\ttimeout 5s\n'
    servers+=$'\t\t\t\tallow '"${relay}"$'/32\n\t\t\t}\n\t\t\ttls\n\t\t}\n\t}\n'
  fi
  template="$(proxy_fill "$template" __TEMPO_SERVERS_BLOCK__ "$servers")"
  template="$(proxy_fill "$template" __TEMPO_HTTPS_SUFFIX__ "$(proxy_https_suffix)")"
  case "$template" in *__TEMPO_*) die "Gabarit du proxy : jeton non résolu." ;; esac
  printf '%s\n' "$template" >"$1"
}

proxy_render_page() { # proxy_render_page SORTIE CERTIFICAT_DU_SERVEUR
  local template addresses="" entry ca
  ca="$(proxy_ca_cert)"
  template="$(cat "${TEMPO_PACK_DIR}/proxy/certificat.html.in")" || die "Gabarit de la page du certificat introuvable."
  while IFS= read -r entry; do
    case "$entry" in
      "DNS:${PROXY_INTERNAL_NAME}") continue ;;
      DNS:*|IP:*) addresses+="      <li>$(proxy_html "${entry#*:}")</li>"$'\n' ;;
    esac
  done < <(proxy_san_of "$2")
  template="$(proxy_fill "$template" __CA_FINGERPRINT__ "$(proxy_html "$(proxy_ca_fingerprint)")")"
  template="$(proxy_fill "$template" __CA_NAME__ "$(proxy_html "$(proxy_cert_field "$ca" subject)")")"
  template="$(proxy_fill "$template" __CA_VALID_UNTIL__ "$(proxy_html "$(proxy_cert_field "$ca" enddate)")")"
  template="$(proxy_fill "$template" __LEAF_VALID_UNTIL__ "$(proxy_html "$(proxy_cert_field "$2" enddate)")")"
  template="$(proxy_fill "$template" __ADDRESSES_HTML__ "${addresses%$'\n'}")"
  case "$template" in *__CA_*|*__LEAF_*|*__ADDRESSES_*) die "Page du certificat : jeton non résolu." ;; esac
  printf '%s\n' "$template" >"$1"
}

# ── Déploiement dans le proxy ────────────────────────────────────────────────
proxy_container() { compose ps -aq proxy 2>/dev/null | sed -n 1p; }

proxy_running() { # le conteneur du proxy tourne-t-il ?
  local container
  container="$(proxy_container)"
  [[ -n "$container" ]] || return 1
  [[ "$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null)" == true ]]
}

# La configuration est essayée par le Caddy de l'instance AVANT d'être posée :
# un fichier refusé ne remplace jamais celui qui sert.
proxy_validate() { # proxy_validate DOSSIER (Caddyfile + arbre « tempo/ »)
  local stage="$1" output
  if ! output="$(docker run --rm --network none \
    --env-file "${TEMPO_STATE_DIR}/secrets/env.proxy" \
    --mount "type=bind,src=${stage}/Caddyfile,dst=/etc/caddy/Caddyfile,readonly" \
    --mount "type=bind,src=${stage}/tempo,dst=/data/tempo,readonly" \
    "$(runtime_image_ref "$TEMPO_CADDY_IMAGE")" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)"; then
    printf '%s\n' "$output" | tail -n 5 >&2
    die "La nouvelle configuration du proxy est refusée par Caddy : rien n'a été modifié."
  fi
}

proxy_push() { # proxy_push DOSSIER -> copie « tempo/ » dans le volume du proxy
  local container
  container="$(proxy_container)"
  [[ -n "$container" ]] || die "Conteneur du proxy absent : reprenez l'installation."
  tar -C "$1" --owner=0 --group=0 --numeric-owner -cf - tempo | docker cp - "${container}:/data" >/dev/null \
    || die "Dépôt du certificat dans le proxy impossible."
}

proxy_restart() {
  local container attempt
  container="$(proxy_container)"
  docker restart -t 10 "$container" >/dev/null || die "Redémarrage du proxy impossible."
  for attempt in $(seq 1 30); do
    if docker exec "$container" wget -q -O /dev/null "http://127.0.0.1/__tempo/relais" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  docker logs --tail 15 "$container" >&2 || true
  die "Le proxy ne répond pas après son redémarrage."
}

# Le certificat déployé est-il celui de l'état ? (lecture dans le conteneur)
proxy_deployed_current() {
  local container
  container="$(proxy_container)"
  [[ -n "$container" ]] || return 1
  [[ "$(docker cp "${container}:/data/tempo/tls/site.crt" - 2>/dev/null | tar -xOf - 2>/dev/null | sha256sum)" \
    == "$(sha256sum <"$(proxy_site_cert)")" ]]
}

# ── Application ──────────────────────────────────────────────────────────────
# Mode « full » (installation, reprise, mise à jour, commande de l'exploitant) :
# tout est contrôlé et redéposé. Mode « auto » (suivi) : rien n'est touché tant
# que rien n'a changé. PROXY_APPLY_CHANGES rend ce qui a été fait.
PROXY_APPLY_CHANGES=""
proxy_apply() { # proxy_apply full|auto
  local mode="${1:-full}" format reason work stage
  local new_leaf=0 new_caddyfile=0 new_page=0 legacy_copy=""
  PROXY_APPLY_CHANGES=""
  [[ -n "${TEMPO_STATE_DIR:-}" && -d "${TEMPO_STATE_DIR}/caddy" && -d "${TEMPO_STATE_DIR}/secrets" ]] \
    || die "Répertoire d'état incomplet : ${TEMPO_STATE_DIR}"
  require_cmd openssl docker tar
  # Restes d'une émission interrompue : dossiers privés de ce seul outil.
  find "$TEMPO_STATE_DIR" -maxdepth 1 -type d -name '.tls-work.*' -mmin +10 -exec rm -rf -- {} + 2>/dev/null || true

  format="$(proxy_format)"
  proxy_ensure_ca
  if [[ "$mode" == full ]]; then proxy_discover_relay force; else proxy_discover_relay; fi
  reason="$(proxy_leaf_reason)"

  work="$(proxy_work_dir)" || die "Création du dossier de travail du certificat impossible."
  stage="${work}/stage"
  install -d -m 0755 "$stage" "${stage}/tempo" "${stage}/tempo/tls" "${stage}/tempo/www"

  if [[ -n "$reason" ]]; then
    local -a entries=()
    local entry
    while IFS= read -r entry; do entries+=("$entry"); done < <(proxy_san_next "$reason")
    proxy_issue_leaf "$work" "${entries[@]}"
    new_leaf=1
  else
    install -m 0644 "$(proxy_site_cert)" "${work}/site.crt"
    install -m 0600 "$(proxy_site_key)" "${work}/site.key"
  fi
  install -m 0644 "${work}/site.crt" "${stage}/tempo/tls/site.crt"
  install -m 0600 "${work}/site.key" "${stage}/tempo/tls/site.key"
  install -m 0644 "$(proxy_ca_cert)" "${stage}/tempo/www/tempo-ca.crt"

  proxy_render_caddyfile "${stage}/Caddyfile"
  cmp -s "${stage}/Caddyfile" "$(proxy_caddyfile)" || new_caddyfile=1
  proxy_render_page "${stage}/tempo/www/certificat.html" "${work}/site.crt"
  cmp -s "${stage}/tempo/www/certificat.html" "$(proxy_page_file)" || new_page=1

  if [[ "$mode" == auto ]] && (( ! new_leaf && ! new_caddyfile && ! new_page )); then
    rm -rf -- "$work"
    return 0
  fi

  if [[ -n "$(proxy_container)" ]]; then
    proxy_validate "$stage"
  fi

  # À partir d'ici, la nouvelle configuration est acceptée : elle est posée.
  if (( new_caddyfile )) && [[ "$format" == 1 ]] \
    && ! cmp -s "$(proxy_caddyfile)" "${TEMPO_COMPOSE_DIR}/caddy/Caddyfile"; then
    # Un fichier retouché à la main n'est pas jeté : il est mis de côté, une fois.
    legacy_copy="${TEMPO_STATE_DIR}/caddy/Caddyfile.avant-toute-adresse"
    install -m 0644 "$(proxy_caddyfile)" "$legacy_copy"
  fi
  if (( new_leaf )); then
    install -m 0600 "${work}/site.key" "$(proxy_site_key)"
    install -m 0644 "${work}/site.crt" "$(proxy_site_cert)"
  fi
  if (( new_page )); then install -m 0644 "${stage}/tempo/www/certificat.html" "$(proxy_page_file)"; fi
  if (( new_caddyfile )); then
    # Écrit par-dessus, sans renommage : le fichier est monté seul dans le
    # conteneur, qui suit son contenu et non un nouveau fichier du même nom.
    cat "${stage}/Caddyfile" >"$(proxy_caddyfile)"
    chmod 0644 "$(proxy_caddyfile)"
  fi

  local restart=0
  if [[ -n "$(proxy_container)" ]]; then
    if (( new_leaf || new_caddyfile )) || ! proxy_deployed_current; then restart=1; fi
    proxy_push "$stage"
    if (( restart )) && proxy_running; then proxy_restart; fi
  fi
  rm -rf -- "$work"

  if (( new_leaf )); then
    if [[ "$reason" == 'aucun certificat' ]]; then PROXY_APPLY_CHANGES+="certificat du serveur émis ; "
    else PROXY_APPLY_CHANGES+="certificat du serveur réémis (${reason}) ; "; fi
  fi
  if (( new_caddyfile )); then
    if [[ "$format" == 1 ]]; then PROXY_APPLY_CHANGES+="proxy converti : il répond désormais par toute adresse ; "
    else PROXY_APPLY_CHANGES+="configuration du proxy mise à jour ; "; fi
  fi
  if [[ -n "$legacy_copy" ]]; then PROXY_APPLY_CHANGES+="ancien fichier retouché à la main conservé dans ${legacy_copy} ; "; fi
  PROXY_APPLY_CHANGES="${PROXY_APPLY_CHANGES% ; }"
  return 0
}

# ── Adresses à donner aux personnes ──────────────────────────────────────────
proxy_origin_of() { # proxy_origin_of HÔTE -> https://hôte[:port]
  printf 'https://%s%s' "$1" "$(proxy_https_suffix)"
}

proxy_http_of() { # proxy_http_of HÔTE -> http://hôte[:port]
  if [[ "${TEMPO_HTTP_PORT}" == 80 ]]; then printf 'http://%s' "$1"; else printf 'http://%s:%s' "$1" "$TEMPO_HTTP_PORT"; fi
}

# Hôtes par lesquels un poste atteint Tempo, du plus utile au moins utile : les
# adresses du PC hôte quand un relais existe (les adresses propres de la machine
# virtuelle ne sortent pas de ce PC), puis celles du serveur, puis les noms.
proxy_reachable_hosts() {
  {
    proxy_relay_addresses
    local locals
    locals="$(proxy_local_addresses)"
    if proxy_is_name "$TEMPO_LAN_HOST" || grep -qxF -- "$TEMPO_LAN_HOST" <<<"$locals"; then
      printf '%s\n' "$TEMPO_LAN_HOST"
    fi
    [[ -z "$locals" ]] || printf '%s\n' "$locals"
    proxy_declared
  } | awk 'NF && !seen[$0]++'
}

proxy_best_host() {
  local host
  host="$(proxy_reachable_hosts | sed -n 1p)"
  printf '%s' "${host:-$TEMPO_LAN_HOST}"
}

# ── Service de suivi ─────────────────────────────────────────────────────────
proxy_watch_unit() { printf 'tempo-adresses-%s.service' "$TEMPO_INSTANCE_ID"; }

proxy_watch_supported() {
  [[ "${TEMPO_PROFILE:-standard}" == standard && "${EUID}" -eq 0 ]] || return 1
  tempo_systemd_available || return 1
  [[ "$TEMPO_STATE_DIR" =~ ^[A-Za-z0-9._/-]+$ ]] || return 1
  [[ -f "${TEMPO_STATE_DIR}/current-package/deploy/linux/bin/tempo-adresses.sh" ]]
}

# Petit service qui dort tant que rien ne change : il se réveille quand une
# adresse du serveur apparaît ou disparaît, et réémet alors le certificat.
proxy_install_watch() {
  proxy_watch_supported || return 1
  local unit content
  unit="/etc/systemd/system/$(proxy_watch_unit)"
  content="[Unit]
Description=Tempo - suivi des adresses et du certificat (${TEMPO_STATE_DIR})
After=network-online.target docker.service
Wants=network-online.target
ConditionPathExists=${TEMPO_STATE_DIR}/instance.json

[Service]
Type=simple
ExecStart=/bin/bash ${TEMPO_STATE_DIR}/current-package/deploy/linux/bin/tempo-adresses.sh --state-dir ${TEMPO_STATE_DIR} --surveiller
Restart=always
RestartSec=15
# Arrêt demandé par systemd (mise à jour, extinction) : sortie normale.
SuccessExitStatus=143
Nice=10

[Install]
WantedBy=multi-user.target"
  if [[ ! -f "$unit" || "$(cat "$unit")" != "$content" ]]; then
    printf '%s\n' "$content" >"${unit}.new"
    chmod 0644 "${unit}.new"
    mv -f -- "${unit}.new" "$unit"
    systemctl daemon-reload
  fi
  systemctl enable "$(proxy_watch_unit)" >/dev/null 2>&1 || return 1
  systemctl restart "$(proxy_watch_unit)" >/dev/null 2>&1 || return 1
  return 0
}

proxy_remove_watch() {
  [[ "${EUID}" -eq 0 ]] || return 1
  tempo_systemd_available || return 1
  local unit
  unit="/etc/systemd/system/$(proxy_watch_unit)"
  systemctl disable --now "$(proxy_watch_unit)" >/dev/null 2>&1 || true
  if [[ -f "$unit" ]]; then
    rm -f -- "$unit"
    systemctl daemon-reload
  fi
  return 0
}

proxy_watch_active() {
  tempo_systemd_available || return 1
  [[ "$(systemctl is-active "$(proxy_watch_unit)" 2>/dev/null || true)" == active ]]
}
