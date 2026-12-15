"""Recette en lecture seule du frontal, sans identifiant et sans redirection."""
from argparse import ArgumentParser
from urllib.request import build_opener, HTTPRedirectHandler
from urllib.parse import urlsplit
from urllib.error import HTTPError, URLError
import json
import sys

class SansRedirection(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

cli = ArgumentParser(description=__doc__)
cli.add_argument('url')
cli.add_argument('--env', choices=['prod','dev','staging'], default='prod')
args = cli.parse_args()
url = args.url.rstrip('/')
u = urlsplit(url)
if u.scheme!='https' or not u.hostname or u.username or u.password or u.path or u.query or u.fragment:
    cli.error('Origine HTTPS requise')
client = build_opener(SansRedirection())
ok = True
for chemin in ['/api/health','/api/internal/identity/authenticate','/demo','/__tempo/environment/dev']:
    try:
        try:
            reponse = client.open(url+chemin, timeout=12)
        except HTTPError as e:
            reponse = e
        with reponse as r:
            if chemin == '/api/health':
                valide = (r.status == 200 and r.headers.get('X-Tempo-Environment') == args.env
                    and json.loads(r.read(4096)) == dict(status='ok', environment=args.env))
            else:
                valide = r.status == 404
            print('OK' if valide else 'ÉCHEC',r.status,chemin)
            ok &= valide
    except (OSError,URLError,ValueError):
        print('ÉCHEC | vérifier DNS, réseau, certificat et réponse JSON',chemin)
        ok=False
sys.exit(0 if ok else 1)
