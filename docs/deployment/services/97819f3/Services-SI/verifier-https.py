#!/usr/bin/env python3
"""TEMPO 97819f3. Recette du seul frontal HTTPS, avec ancre publique fournie par le SI."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import tempfile

INTERDITS = (
    "/api/internal/identity/authenticate", "/demo",
    "/__tempo/environment/dev", "/API/INTERNAL/identity/authenticate",
)
LIMITE = 96 * 1024


class Refus(Exception):
    pass


def options(args):
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    p.add_argument("origine", help="https://tempo.exemple.fr, sans chemin ni port")
    p.add_argument("certificat", help="Chemin absolu du certificat public PEM vérifié")
    p.add_argument("environnement", choices=("prod", "staging", "dev"))
    p.add_argument("--resolve", metavar="IP", help="IP du frontal de recette, nom TLS conservé")
    a = p.parse_args(args)
    hote = a.origine.removeprefix("https://")
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if (a.origine != "https://" + hote or len(hote) > 253 or "." not in hote
            or hote.endswith(".invalid") or not any(c.isalpha() for c in hote)
            or not all(re.fullmatch(label, s) for s in hote.split("."))):
        raise Refus("Origine HTTPS invalide. Indiquer un nom DNS qualifié en minuscules.")
    if a.resolve is not None:
        try:
            ip = ipaddress.ip_address(a.resolve)
        except ValueError:
            raise Refus("Adresse IP de recette invalide.") from None
        if "%" in a.resolve or ip.is_unspecified or ip.is_multicast:
            raise Refus("Adresse IP de recette refusée.")
        a.resolve = hote + ":443:" + (f"[{ip}]" if ip.version == 6 else str(ip))
    f = Path(a.certificat)
    if not f.is_absolute() or any(ord(c) < 32 or ord(c) == 127 for c in a.certificat):
        raise Refus("Le chemin du certificat doit être absolu.")
    try:
        f = f.resolve(strict=True)
        etat = f.stat()
        if not stat.S_ISREG(etat.st_mode) or not 1 <= etat.st_size <= 1024 * 1024:
            raise Refus("Certificat PEM absent, vide, trop volumineux ou non régulier.")
        donnees = f.read_bytes()
        if not re.fullmatch(rb"\s*(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*)+", donnees):
            raise Refus("Fournir uniquement des certificats publics PEM.")
        ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).load_verify_locations(cafile=str(f))
    except (OSError, RuntimeError, ValueError):
        raise Refus("Fichier PEM inaccessible ou certificat invalide.") from None
    a.certificat = str(f)
    return a


def requete(a, repertoire, methode, route):
    # -q en tête ignore ~/.curlrc. Environnement minimal, sans proxy ni magasin implicite.
    cmd = ["curl", "-q", "--proto", "=https", "--silent", "--http1.1",
           "--max-redirs", "0", "--connect-timeout", "4", "--max-time", "12",
           "--max-filesize", "65536", "--cacert", a.certificat, "--capath", repertoire,
           "--include", "--header", "Origin: " + a.origine]
    if a.resolve:
        cmd.extend(["--resolve", a.resolve])
    if methode == "POST":
        cmd.extend(["--data-binary", ""])
    cmd.extend(["--url", a.origine + route])
    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, env={"PATH": os.defpath, "LC_ALL": "C"}) as proc:
        brut = proc.stdout.read(LIMITE + 1)
        if len(brut) > LIMITE:
            proc.kill()
            raise Refus("Réponse trop longue.")
        code = proc.wait()
    if code:
        raise Refus(f"curl a échoué (code {code}). Vérifier TLS, DNS et accès direct.")
    return brut


def sans_doublon(paires):
    objet = dict(paires)
    if len(objet) != len(paires):
        raise ValueError
    return objet


def verifier(brut, route, environnement):
    tete, sep, corps = brut.partition(b"\r\n\r\n")
    lignes = tete.split(b"\r\n")
    statut = re.fullmatch(rb"HTTP/1\.[01] ([1-5][0-9]{2})(?: [^\r\n]*)?", lignes[0])
    if not sep or not statut or len(tete) > 32768 or len(corps) > 65536:
        raise Refus("Réponse HTTP incomplète ou trop longue.")
    code = int(statut[1])
    sante = route == "/api/health"
    if code != (200 if sante else 404):
        raise Refus(f"Statut HTTP {code} inattendu. Aucune redirection suivie.")
    entetes = {}
    for ligne in lignes[1:]:
        nom, sep, valeur = ligne.partition(b":")
        if not sep or not re.fullmatch(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+", nom):
            raise Refus("En-tête HTTP incorrect.")
        entetes.setdefault(nom.lower(), []).append(valeur.strip(b" \t"))
    if sante:
        if len(corps) > 4096 or entetes.get(b"x-tempo-environment") != [environnement.encode()]:
            raise Refus("Environnement absent, ambigu ou incorrect, ou réponse trop longue.")
        try:
            objet = json.loads(corps.decode("utf-8"), object_pairs_hook=sans_doublon)
        except (ValueError, RecursionError):
            raise Refus("JSON de santé invalide ou clés en double.") from None
        if objet != {"status": "ok", "environment": environnement}:
            raise Refus("Corps JSON de santé inattendu.")
    hsts = entetes.get(b"strict-transport-security", [])
    valeurs = [v.strip().lower() for h in hsts for v in h.split(b";")
               if re.match(rb"\s*max-age\b", v, re.I)]
    if (len(hsts) != 1 or len(valeurs) != 1
            or not re.fullmatch(rb"max-age\s*=\s*[0-9]{1,15}", valeurs[0])
            or int(valeurs[0].split(b"=")[1]) < 31536000):
        raise Refus(f"HTTP {code}, HSTS absent, ambigu ou inférieur à 31 536 000 secondes.")
    return code


def main(args):
    try:
        a = options(args)
        with tempfile.TemporaryDirectory(prefix="tempo-ca-") as vide:
            for methode, route in [("GET", "/api/health")] + [
                    (m, r) for r in INTERDITS for m in ("GET", "POST")]:
                try:
                    code = verifier(requete(a, vide, methode, route), route, a.environnement)
                except Refus as erreur:
                    print(f"ÉCHEC {methode} {route} · {erreur}", file=sys.stderr)
                    return 1
                print(f"OK {methode} {route} {code}")
    except Refus as erreur:
        print(f"ÉCHEC · {erreur}", file=sys.stderr)
        return 2
    except OSError:
        print("ÉCHEC · Vérifier curl, ses droits et le répertoire temporaire.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
