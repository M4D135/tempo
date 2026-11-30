#!/usr/bin/env bash
# Distribue le même kit hors ligne en archive Linux et en DVD virtuel.
set -Eeuo pipefail
die() { printf 'Tempo : %s\n' "$*" >&2; exit 1; }
(( $# == 4 )) || die "Usage : $0 INSTALLATEUR.sh FICHE.pdf GUIDE.pdf NOUVEAU_DOSSIER_DE_LIVRAISON"
kit="$(realpath -- "$1")"
nom="${kit##*/}"
[[ "$nom" =~ ^tempo-installer-hors-ligne-[a-zA-Z0-9.-]+\.sh$ && -r "$kit.sha256" ]] ||
  die "Fournissez l’installateur et son fichier .sha256 d’origine."
fiche="$(realpath -- "$2")"
guide="$(realpath -- "$3")"
sortie="$(realpath -m -- "$4")"
[[ -f "$fiche" && -f "$guide" && ! -e "$sortie" ]] ||
  die "Il faut deux PDF existants et un nouveau dossier de livraison."
command -v xorriso >/dev/null || die "xorriso est nécessaire sur la machine de fabrication."
racine="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
stage="$(mktemp -d -- "$(dirname -- "$sortie")/.tempo-supports.XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
media="$stage/Tempo-kit"
mkdir -p "$media/support" "$stage/livraison"
cp --reflink=auto -- "$kit" "$media/support/$nom"
# Attacher l’empreinte du fichier fourni au seul exécutable distribué.
read -r empreinte reference < "$kit.sha256"
[[ "$empreinte" =~ ^[a-fA-F0-9]{64}$ && "$reference" == "$nom" ]] || die "Fichier .sha256 inattendu."
printf '%s  %s\n' "$empreinte" "$nom" > "$media/support/$nom.sha256"
(cd -- "$media/support" && sha256sum --check --strict -- "$nom.sha256")
sed "s/@TEMPO_INSTALLER@/$nom/" "$racine/deploy/linux/launcher/installer-kit.sh.in" > "$media/installer"
chmod 0755 "$media/installer"
install -m 0644 -- "$fiche" "$media/LIRE.pdf"
install -m 0644 -- "$guide" "$media/support/Guide-technique.pdf"
tar --owner=0 --group=0 -C "$stage" -cf - Tempo-kit | gzip -1n > "$stage/livraison/Tempo.tar.gz"
xorriso -as mkisofs -quiet -R -J -joliet-long -V TEMPO -o "$stage/livraison/Tempo-VM.iso" "$media"
install -m 0644 -- "$fiche" "$stage/livraison/Installer-Tempo.pdf"
mv -T -- "$stage/livraison" "$sortie"
printf 'Les deux supports et la fiche sont dans %s\n' "$sortie"
