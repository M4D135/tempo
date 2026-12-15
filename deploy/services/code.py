"""Convertit la saisie confidentielle en empreinte. Sortie réservée au coffre."""
import sys
import re
import hashlib
import getpass

if sys.stdout.isatty() or not sys.stdin.isatty():
    sys.exit("Utiliser un terminal pour la saisie et rediriger la sortie vers le coffre.")
code = getpass.getpass("Code à huit symboles, saisie masquée : ")
confirmation = getpass.getpass("Confirmez le code : ")
normal = code.upper().replace(" ", "").replace("-", "")
if confirmation != code or not re.fullmatch("[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}", normal):
    sys.exit("Code invalide ou différent. Opération annulée.")
sys.stdout.write(hashlib.sha256(normal.encode("ascii")).hexdigest())
