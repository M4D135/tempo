# Construire le DVD TEMPO sur Debian 12 amd64

Ce support démarre en BIOS et en UEFI. Il est destiné à une **VM neuve avec un seul disque vierge**. Le serveur dédié installe TEMPO depuis le lanceur hors ligne du lot 8db9043. Le parcours SI dépose le kit séparé pour le poste d’administration. Les deux parcours utilisent l’installateur Debian et les fichiers du DVD, sans miroir réseau.

## Préparer les entrées de fabrication

- Récupérez [Debian 12.15.0 amd64 netinst](https://cdimage.debian.org/cdimage/archive/12.15.0/amd64/iso-cd/), SHA512SUMS et sa signature. Vérifiez la signature selon la [procédure Debian](https://www.debian.org/CD/verify). Le DVD TEMPO est un dérivé personnalisé. Il n’est pas signé par Debian.
- Extrayez le lanceur `tempo-installer-hors-ligne-…-amd64` de `Tempo-kit/support` dans l’archive de données `Tempo.tar.gz`. Le fichier nommé `installer` à la racine est un autre programme.
- Prenez `Tempo-services-amd64.tar.gz` du même lot. Vérifiez son manifeste et la correspondance des images.

Les empreintes des trois entrées sont épinglées dans le constructeur. Pour une autre version, revalidez les dépendances hors ligne, l’architecture et les deux profils. Actualisez aussi la référence du préparateur SI. N’enlevez pas ces contrôles pour contourner un refus.

## Assembler en local

Depuis la racine du dépôt, avec Rust, OpenSSL et xorriso accessibles dans PATH, renseignez les quatre chemins absolus ci-dessous. Le dossier final ne doit pas déjà exister. Aucune élévation de privilèges n’est requise.

```sh
mkdir -p target
rustc --edition 2024 -D warnings deploy/debian12/assembler.rs -o target/assembler
cd deploy/debian12
../../target/assembler "$DVD_DEBIAN" "$LANCEUR_HORS_LIGNE" "$KIT_SERVICES" "$DOSSIER_NEUF"
cd "$DOSSIER_NEUF"
sha256sum -c TEMPO-Debian12-amd64.iso.sha256
xorriso -indev TEMPO-Debian12-amd64.iso -report_el_torito plain
```

Le constructeur recharge le catalogue El Torito de l’original, intègre les deux chargeurs, les menus, la préconfiguration et le contrôle de démarrage. Il recalcule la liste de contrôle interne de Debian et produit en plus des empreintes SHA-256. Les horodatages du système de fichiers peuvent différer entre fabrications. Conservez et testez l’ISO exacte à diffuser.

## Qualification

1. Vérifiez le choix par défaut sans installation, puis les menus BIOS et UEFI. N’utilisez aucun disque de données. Le garde-fou refuse les supports multiples ou amovibles, les petites capacités, partitions, signatures reconnues et les données aux extrémités. Ce contrôle ne remplace pas l’identification préalable du disque vierge.
2. Sur un disque neuf sans réseau, terminez Debian. Éjectez le DVD. L’unité `tempo-demarrage.service` s’exécute ensuite sur le disque. Vérifiez le mode, la fin de l’installation et la santé après un redémarrage complet.
3. Vérifiez l’installation initiale sur données fictives, les droits, la persistance du stockage, les tâches et la restauration dans un environnement distinct. Aucun compte de test ni secret de démonstration n’est livré.
4. Le parcours SI laisse la décision de déployer à l’équipe habilitée. Validez l’archive dans un dossier intact. Utilisez le [guide des services séparés](../services/LISEZ-MOI.md) pour le raccordement à la base, aux secrets et au stockage.
