"""Rend les modèles pour un environnement, sans secret ni dépendance externe."""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
from urllib.parse import urlsplit

ici = Path(__file__).resolve().parent
ref = json.loads((ici/'images.json').read_text())['images']['app']['ref']
cli = ArgumentParser(description=__doc__)
cli.add_argument('--url', required=True, help='Origine publique HTTPS sans chemin, sur 443')
cli.add_argument('--image', default=ref, help='Référence applicative du registre interne, tag fixe ou digest')
cli.add_argument('--env', choices=['prod','dev','staging'], default='prod')
cli.add_argument('--dossier', type=Path, default=Path('site'))
args = cli.parse_args()
hote = urlsplit(args.url).hostname or ''
if (args.url != 'https://' + hote or len(hote)>253 or '.' not in hote or hote.endswith('.invalid')
        or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?',x) for x in hote.split('.'))):
    cli.error('Fournir une origine du type https://tempo.exemple.fr (sans barre finale).')
if (not re.fullmatch(r'(?:[a-z0-9.-]+(?::[0-9]+)?/)?(?:[a-z0-9._-]+/)*[a-z0-9._-]+(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})',args.image)
        or args.image.lower().endswith(':latest')):
    cli.error('Indiquer une image avec un tag fixe ou un digest SHA-256.')
dest = args.dossier
if dest.exists() or dest.is_symlink():
    cli.error('Dossier déjà présent. Utiliser --dossier avec un chemin neuf.')
remplacements = {'@ENV@':args.env, '@HOTE@':hote, '@IMAGE@':args.image}
for groupe in ['commun'] + (['production'] if args.env == 'prod' else []):
    racine = ici/'modeles'/groupe
    for fichier in sorted(racine.rglob('*')):
        if not fichier.is_file():
            continue
        cible = dest/fichier.relative_to(racine)
        cible.parent.mkdir(parents=True,exist_ok=True)
        texte = fichier.read_text(encoding='utf-8')
        for cle,valeur in remplacements.items():
            texte = texte.replace(cle,valeur)
        if re.search(r'@[A-Z]+@',texte):
            raise ValueError(f'Variable non résolue dans {cible}')
        cible.write_text(texte,encoding='utf-8')
# Le dossier monté ne contient que les outils publics fournis par le pack.
# Le conteneur 1001 doit pouvoir les lire même si l’opérateur utilise umask 077.
(dest/'outils').chmod(0o755)
for module in (dest/'outils').glob('*.mjs'):
    module.chmod(0o644)
if args.env == 'prod':
    with (dest/'compose.yaml').open('a', encoding='utf-8') as flux:
        flux.write((dest/'suite-compose.txt').read_text(encoding='utf-8'))
    (dest/'suite-compose.txt').unlink()
print(f'{dest} | {args.env} | {args.url} | {args.image}')
print('Fichiers préparés. Aucune action sur la plateforme.')
