# Préparer Tempo pour un hôte sans accès Internet

## Sur une machine de fabrication autorisée

Utiliser l’[archive Linux vérifiée](README.md), un moteur Docker local et suffisamment de place pour les images, paquets et archives. Cette étape utilise le réseau. Choisir la distribution et l’architecture du serveur. Les choix pris en charge par la préparation sont `debian-12`, `debian-13`, `ubuntu-24.04` et `ubuntu-26.04`. L’option `--distros` reçoit une liste de noms séparés par des espaces dans un seul argument.

```console
tempo linux package extract ARCHIVE PAQUET
tempo linux offline build ARCHIVE SORTIE --distros "debian-12 ubuntu-24.04"
tempo linux offline verify PAQUET HORS_LIGNE
tempo linux offline installer PAQUET HORS_LIGNE SORTIE_LANCEUR
tempo linux offline inspect LANCEUR --verify
```

Utiliser le répertoire de données produit par la construction pour `HORS_LIGNE`. L’inspection vérifie l’archive et le contenu avant toute extraction. Les contrôles portent sur l’architecture, l’identité et les couches des images applicative, PostgreSQL et Caddy, les archives du moteur Docker et les sommes de contrôle. Pour une extraction de contrôle, choisir un dossier neuf avec `--extract-to DOSSIER`.

L’option de fabrication `tempo linux offline media LANCEUR FICHE_PDF GUIDE_PDF SORTIE` nécessite les deux documents et l’outil xorriso pour le support ISO. Conserver les sommes de contrôle séparément. Vérifier le support sur un hôte isolé de même architecture avant sa remise.

## Sur l’hôte cible

Vérifier la provenance et la somme du support avant d’exécuter le lanceur. Examiner `--bundle-info`, `--verify-bundle` et le plan d’installation. L’assistant peut réutiliser un moteur Docker local compatible. Le mode hors ligne doit refuser les composants absents ou altérés. Ne pas compenser un paquet incomplet par une ouverture réseau improvisée.

Suivre la [procédure d’installation](INSTALLATION.md) pour le premier compte, l’accès depuis les postes, la vérification des certificats et des identités, puis les sauvegardes et minuteurs. Le serveur n’a pas besoin d’Internet pour les fonctions locales. Les services tiers configurés par l’exploitant exigent leurs propres accès et restent à qualifier séparément.

## Contrôles à réaliser sur la cible

Consigner la distribution, l’architecture, les versions des images, le résultat de l’installation hors ligne sur hôte neuf puis sur hôte déjà équipé, le résultat d’un redémarrage, la fermeture des accès inutiles et une restauration jetable. Vérifier que l’utilisation hors ligne n’entraîne aucun téléchargement implicite. La validation d’archives synthétiques seule ne certifie pas ces opérations système.
