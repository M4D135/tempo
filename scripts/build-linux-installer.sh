#!/usr/bin/env bash
# Embed an existing, verified release archive into one offline entry point.
# Usage: OUT_DIR=/destination bash scripts/build-linux-installer.sh ARCHIVE.tar.gz
set -Eeuo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ $# -eq 1 ]] || { printf 'Usage: OUT_DIR=/destination %s ARCHIVE.tar.gz\n' "$0" >&2; exit 2; }
command -v python3 >/dev/null || { printf 'python3 est requis pour fabriquer le fichier unique.\n' >&2; exit 1; }
exec python3 - "$REPO_ROOT" "$1" "${OUT_DIR:-}" <<'PY'
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

repo, requested, output = sys.argv[1:]
def require(condition, message):
    if not condition:
        raise ValueError(message)
def digest(data):
    return hashlib.sha256(data).hexdigest()
def safe_name(name):
    # This conservative alphabet also makes GNU/BSD tar listings unambiguous.
    require(re.fullmatch(r'tempo/[A-Za-z0-9._@+()/\[\]-]+', name) is not None, 'Nom de fichier non pris en charge dans le pack')
    require(all(part not in ('', '.', '..') for part in name.split('/')), 'Chemin de pack non sûr')
    require('//' not in name and not name.endswith('/'), 'Chemin de pack non canonique')
    return name[6:]
try:
    archive = Path(requested).resolve(strict=True)
    require(archive.is_file() and archive.name.endswith('.tar.gz'), 'Une archive .tar.gz existante est requise')
    require(archive.stat().st_size <= 512 * 1024 * 1024, 'Archive trop volumineuse')
    payload = archive.read_bytes()
    payload_hash = digest(payload)
    checksum = archive.with_name(archive.name + '.sha256').read_text()
    require(checksum == payload_hash + '  ' + archive.name + '\n', 'Empreinte externe de l’archive absente ou différente')
    files = {}
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as packed:
        for member in packed:
            name = safe_name(member.name)
            require(member.isfile() and not member.issym() and not member.islnk(), 'Lien ou fichier spécial interdit dans le pack')
            require(name not in files, 'Entrée de pack dupliquée')
            require(member.mode in (0o644, 0o755), 'Permissions de pack non canoniques')
            files[name] = packed.extractfile(member).read()
    manifest = json.loads(files['MANIFEST.json'])
    source = manifest.get('sourceCommit', '')
    version = manifest.get('version', '')
    require(manifest.get('schemaVersion') == 1 and manifest.get('sourceSha') == source and re.fullmatch(r'[a-f0-9]{40}', source), 'Source de pack invalide')
    require(re.fullmatch(r'linux-[0-9]{8}T[0-9]{6}Z-' + source[:7], version), 'Version de pack invalide')
    require(manifest.get('installEntry') == 'install-tempo.sh' and manifest.get('pack') == 'deploy/linux', 'Entrée d’installation invalide')
    expected = {}
    for line in files['SHA256SUMS.txt'].decode().splitlines():
        match = re.fullmatch(r'([a-f0-9]{64})  \./(.+)', line)
        require(match is not None, 'Inventaire d’empreintes mal formé')
        name = safe_name('tempo/' + match[2])
        require(name not in expected and name != 'SHA256SUMS.txt', 'Inventaire d’empreintes dupliqué')
        expected[name] = match[1]
    require(set(expected) == set(files) - {'SHA256SUMS.txt'}, 'Inventaire du pack incomplet')
    require(all(digest(files[name]) == value for name, value in expected.items()), 'Contenu du pack altéré')
    template = files['deploy/linux/launcher/tempo-installer.sh.in'].decode()
    require('deploy/linux/bin/tempo-menu.sh' in files, 'Ce pack ne contient pas le menu interactif')
    # Rebuild from the actual committed source, never from dirty working files.
    with tempfile.TemporaryDirectory(prefix='tempo-single-build-') as scratch:
        result = subprocess.run(['bash', str(Path(repo) / 'scripts/build-linux-package.sh'), source],
                                env={**os.environ, 'OUT_DIR': scratch}, capture_output=True, text=True)
        require(result.returncode == 0, 'Le commit source exact n’est pas disponible ou ne peut pas être reconstruit')
        rebuilt = Path(scratch) / archive.name
        require(rebuilt.is_file() and digest(rebuilt.read_bytes()) == payload_hash, 'L’archive diffère de sa source Git exacte')
    replacements = {
        '@TEMPO_BUNDLE_VERSION@': version,
        '@TEMPO_SOURCE_COMMIT@': source,
        '@TEMPO_PAYLOAD_SHA256@': payload_hash,
        '@TEMPO_PAYLOAD_BASE64@': base64.encodebytes(payload).decode().rstrip('\n'),
    }
    for marker, value in replacements.items():
        require(marker in template, 'Modèle du lanceur incomplet')
        template = template.replace(marker, value)
    require(not re.search(r'@TEMPO_[A-Z_0-9]+@', template), 'Marqueur du lanceur non résolu')
    data = template.encode()
    destination = Path(output).resolve() if output else archive.parent
    destination.mkdir(parents=True, exist_ok=True)
    target = destination / ('tempo-installer-' + version + '.sh')
    output_hash = digest(data)
    require(not target.exists() or digest(target.read_bytes()) == output_hash, 'Refus d’écraser un installateur de même version aux octets différents')
    fd, temporary = tempfile.mkstemp(prefix='.tempo-installer-build-', dir=destination)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
        os.chmod(temporary, 0o755)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    target.with_name(target.name + '.sha256').write_text(output_hash + '  ' + target.name + '\n')
    print('Installateur: ' + str(target))
    print('SHA256: ' + output_hash)
    print('Archive embarquée: ' + payload_hash)
    print('Source: ' + source)
except (ValueError, OSError, KeyError, UnicodeError, json.JSONDecodeError, tarfile.TarError) as error:
    print('Création du fichier unique refusée : ' + str(error), file=sys.stderr)
    sys.exit(1)
PY
