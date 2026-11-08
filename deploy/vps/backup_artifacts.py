#!/usr/bin/env python3
"""Contrôles locaux de sauvegardes ; aucune connexion ou écriture en base."""

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import time


def verify_checksum(archive):
    archive = Path(archive).absolute()
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size == 0:
        raise ValueError("artefact absent, vide ou symbolique")
    checksum = Path(str(archive) + ".sha256")
    if checksum.is_symlink() or not checksum.is_file():
        raise ValueError("checksum absent ou symbolique")
    match = re.fullmatch(r"([0-9a-fA-F]{64})  (.+)\n", checksum.read_text())
    if not match or match[2] != str(archive):
        raise ValueError("checksum mal formé ou associé à un autre artefact")
    digest = hashlib.sha256()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != match[1].lower():
        raise ValueError("checksum incorrect")
    return archive


def verify_uploads(archive, environment, destination=None):
    if environment not in ("prod", "dev", "staging"):
        raise ValueError("environnement uploads refusé")
    archive = verify_checksum(archive)
    root = "uploads-" + environment
    target = Path(destination).absolute() if destination else None
    if target and (target.is_symlink() or not target.is_dir() or any(target.iterdir())):
        raise ValueError("la destination de test doit être un dossier vide non symbolique")
    count = 0
    size = 0
    with tarfile.open(archive, "r:gz") as bundle:
        entries = bundle.getmembers()
        seen = set()
        # Tout le catalogue est validé avant la première écriture.
        for entry in entries:
            name = entry.name.rstrip("/")
            parts = name.split("/")
            if (not name or name.startswith("/") or parts[0] != root
                    or any(part in ("", ".", "..") for part in parts)
                    or name in seen or any(ord(char) < 32 for char in name)):
                raise ValueError("chemin ou doublon interdit dans l’archive uploads")
            if not entry.isdir() and not entry.isfile():
                raise ValueError("lien ou fichier spécial interdit dans l’archive uploads")
            if name == root and not entry.isdir():
                raise ValueError("racine uploads non répertoire")
            seen.add(name)
        if root not in seen:
            raise ValueError("racine uploads absente")
        for entry in entries:
            if entry.isfile():
                count += 1
                size += entry.size
            if not target:
                continue
            output = target.joinpath(*PurePosixPath(entry.name).parts)
            if entry.isdir():
                output.mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # Pas d'extraction tar globale : fichiers ordinaires uniquement,
            # création exclusive et aucune permission provenant de l'archive.
            descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "wb") as sink, bundle.extractfile(entry) as source:
                shutil.copyfileobj(source, sink)
            if output.stat().st_size != entry.size:
                raise ValueError("taille du fichier restauré incorrecte")
    return {"environment": environment, "files": count, "bytes": size}


def latest_snapshot(directory):
    directory = Path(directory).absolute()
    dumps = sorted(path for path in directory.glob("tempo_prod-*.dump")
                   if re.fullmatch(r"tempo_prod-\d{8}T\d{6}\.dump", path.name))
    if not dumps:
        raise ValueError("aucun dump PROD")
    # Une sauvegarde récente incomplète est une erreur, jamais un repli silencieux.
    dump = dumps[-1]
    stamp = dump.name[len("tempo_prod-"):-len(".dump")]
    uploads = directory / ("uploads-prod-" + stamp + ".tar.gz")
    for path in (dump, uploads):
        verify_checksum(path)
        age = time.time() - path.stat().st_mtime
        if age < -60 or age > 48 * 60 * 60:
            raise ValueError("sauvegarde datée dans le futur ou âgée de plus de 48 heures")
    verify_uploads(uploads, "prod")
    return stamp


def main():
    if len(sys.argv) in (4, 5) and sys.argv[1] == "uploads":
        print(json.dumps(verify_uploads(*sys.argv[2:]), ensure_ascii=False))
    elif len(sys.argv) == 3 and sys.argv[1] == "snapshot":
        print(latest_snapshot(sys.argv[2]))
    else:
        raise ValueError("usage: backup_artifacts.py uploads ARCHIVE ENV [DOSSIER_VIDE] | snapshot BACKUP_DIR")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, tarfile.TarError, EOFError) as error:
        print("backup-artifacts: " + str(error), file=sys.stderr)
        sys.exit(1)
