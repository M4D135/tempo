#!/usr/bin/env bash
# Build only the requested Git commit. Python's standard library keeps the
# archive deterministic on both GNU/Linux and macOS (no GNU tar dependency).
set -Eeuo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v python3 >/dev/null || { echo 'python3 is required to build the archive.' >&2; exit 1; }
exec python3 - "$REPO_ROOT" "${1:-HEAD}" "${OUT_DIR:-${REPO_ROOT}/dist}" <<'PY'
import configparser
import datetime
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tempfile

repo, revision, output = sys.argv[1:]
def git(*args):
    return subprocess.check_output(['git', '-C', repo, *args], stderr=subprocess.PIPE)
def fail(message):
    raise ValueError(message)
def safe_path(name):
    path = PurePosixPath(name.rstrip('/'))
    if not name or path.is_absolute() or '..' in path.parts or '\\' in name or any(ord(c) < 32 for c in name):
        fail('Unsafe archive path')
    return path.as_posix()
def excluded(name):
    parts = PurePosixPath(name).parts
    blocked = {'.git', 'node_modules', '.next', '.devdb', 'secrets', 'test-results', 'playwright-report', 'coverage', 'dist'}
    return any(p in blocked or p.startswith('.env') for p in parts) or name.endswith(('.pem', '.key', '.p12', '.pfx', '.sql.dump'))
try:
    sha = git('rev-parse', '--verify', revision + '^{commit}').decode().strip()
    if not re.fullmatch('[0-9a-f]{40}', sha):
        fail('Expected a full Git commit SHA')
    epoch = int(git('show', '-s', '--format=%ct', sha))
    stamp = datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc)
    version = 'linux-' + stamp.strftime('%Y%m%dT%H%M%SZ') + '-' + sha[:7]
    files = {}
    with tarfile.open(fileobj=io.BytesIO(git('archive', '--format=tar', sha)), mode='r:') as source:
        for member in source:
            name = safe_path(member.name)
            if excluded(name):
                continue
            if member.isdir():
                continue
            if not member.isfile():
                fail('Links and special files are not allowed in the deployment source: ' + name)
            if name in files or name in {'MANIFEST.json', 'SHA256SUMS.txt'}:
                fail('Duplicate or reserved deployment path: ' + name)
            mode = 0o755 if member.mode & 0o111 or name == 'install-tempo.sh' or (name.startswith('deploy/linux/') and name.endswith(('.sh', '.mjs'))) else 0o644
            files[name] = (source.extractfile(member).read(), mode)
    required = ['install-tempo.sh', 'deploy/linux/Dockerfile', 'deploy/linux/images.lock',
                'deploy/linux/bin/install-tempo.sh', 'deploy/linux/bin/tempo-release.mjs',
                'deploy/linux/bin/tempo-update.sh', 'deploy/linux/bin/tempo-rollback.sh',
                'deploy/linux/bin/tempo-backup.sh', 'deploy/linux/bin/tempo-restore.sh',
                'deploy/linux/bin/tempo-state.mjs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
    for name in required:
        if name not in files:
            fail('Requested commit is missing ' + name)
    lock = configparser.ConfigParser(interpolation=None)
    lock.read_string(files['deploy/linux/images.lock'][0].decode())
    images = {}
    for section in ['node', 'postgres', 'caddy']:
        ref = lock.get(section, 'ref')
        if not re.fullmatch(r'[a-z0-9./:-]+@sha256:[0-9a-f]{64}', ref):
            fail('Unpinned base image: ' + section)
        images[section] = ref
    manifest = dict(schemaVersion=1, version=version, sourceCommit=sha, sourceSha=sha,
                    builtAt=stamp.strftime('%Y-%m-%dT%H:%M:%SZ'), pack='deploy/linux',
                    installEntry='install-tempo.sh', images=images,
                    downloads=['registry-1.docker.io (digest-pinned images)',
                               'registry.npmjs.org (pnpm-lock.yaml)',
                               'download.docker.com (missing Docker dependencies)'])
    files['MANIFEST.json'] = ((json.dumps(manifest, indent=2, ensure_ascii=False) + '\n').encode(), 0o644)
    sums = ''.join(hashlib.sha256(data).hexdigest() + '  ./' + name + '\n' for name, (data, _) in sorted(files.items()))
    files['SHA256SUMS.txt'] = (sums.encode(), 0o644)
    destination = Path(output).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    archive = destination / ('tempo-' + version + '.tar.gz')
    # Named temporary file + atomic rename: interruption never leaves a partial release.
    fd, temporary = tempfile.mkstemp(prefix='.tempo-build-', dir=destination)
    try:
        with os.fdopen(fd, 'wb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0, compresslevel=9) as zipped:
            with tarfile.open(fileobj=zipped, mode='w', format=tarfile.GNU_FORMAT) as target:
                for name, (data, mode) in sorted(files.items()):
                    entry = tarfile.TarInfo('tempo/' + name)
                    entry.size = len(data)
                    entry.mode = mode
                    entry.mtime = epoch
                    entry.uid = entry.gid = 0
                    entry.uname = entry.gname = ''
                    target.addfile(entry, io.BytesIO(data))
        digest = hashlib.sha256(Path(temporary).read_bytes()).hexdigest()
        if archive.exists() and hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
            fail('Existing archive has different bytes; refusing to overwrite it')
        os.chmod(temporary, 0o644)
        os.replace(temporary, archive)
        checksum = archive.with_name(archive.name + '.sha256')
        checksum.write_text(digest + '  ' + archive.name + '\n')
        print('Archive: ' + str(archive))
        print('SHA256: ' + digest)
        print('Source: ' + sha)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
except (ValueError, OSError, KeyError, configparser.Error, subprocess.CalledProcessError, tarfile.TarError) as error:
    print('Package build refused: ' + (str(error) if not isinstance(error, subprocess.CalledProcessError) else 'Git source is unavailable'), file=sys.stderr)
    sys.exit(1)
PY
