# Sauvegardes : restauration isolée et copie hors site facultative

## État par défaut

La sauvegarde locale et son test de restauration restent indépendants du hors-site.
`tempo-backup-offsite.timer` est **facultatif et ne doit pas être activé par le
déploiement**. Aucun transfert n'a lieu sans `TEMPO_OFFSITE_ENABLED=1`, destination
SSH explicite et destinataire public age valide. Aucun fournisseur, compte,
destinataire ou répertoire privé réel n'est préconfiguré dans le dépôt.

## Test de restauration local

`deploy/vps/restore-test.sh` contrôle le dernier dump PROD de moins de 48 heures,
son checksum et sa restauration dans une base temporaire unique. Il extrait aussi
les archives uploads PROD, DEV et STAGING portant **le même horodatage**, dans un
répertoire temporaire `shared/restore-uploads-test.*` supprimé à la fin, y compris
sur erreur ou interruption. Il ne remplace jamais les dossiers uploads actifs et
ne stoppe aucun service applicatif.

Le helper `backup_artifacts.py` contrôle les checksums liés au bon fichier, refuse
les chemins absolus, remontées, mauvaises racines, doublons, liens symboliques ou
durs et fichiers spéciaux. Le catalogue entier est validé avant extraction. Seuls
des dossiers privés et fichiers ordinaires sont créés ; leur taille extraite est
vérifiée. Une archive uploads absente ou invalide fait échouer le test global.

Le verrou `backup.lock` évite un contrôle pendant une sauvegarde ou sa rotation.
La présence de ces trois archives est donc désormais requise avant migration lors
d'un déploiement qui appelle le test de restauration.

## Préparer le hors-site sans l'activer

Sur le VPS, `age`, `python3`, `tar`, les outils SHA-256 et OpenSSH doivent être
disponibles. Sur le destinataire : SSH, un shell POSIX, `sha256sum`, `mktemp`, `mv`
et un dossier privé accessible au compte dédié. L'identité SSH et la clé d'hôte
doivent être configurées au préalable ; le script impose `BatchMode=yes` et
`StrictHostKeyChecking=yes`, sans accepter automatiquement une nouvelle clé.

Les unités peuvent être copiées pour préparation, sans `enable` ni `start` :

```bash
chmod +x deploy/vps/backup-offsite.sh
cp deploy/vps/tempo-backup-offsite.service deploy/vps/tempo-backup-offsite.timer \
  "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
```

Créer manuellement `shared/backup-offsite.env`, permissions `0600`, à partir de
`deploy/vps/backup-offsite.env.example`. Le fichier est lu par systemd, jamais
exécuté comme script. Garder l'activation à `0` tant que les paramètres suivants
n'ont pas été confirmés :

| Variable | Valeur attendue |
|---|---|
| `TEMPO_OFFSITE_ENABLED` | `0` par défaut ; `1` après configuration explicite |
| `TEMPO_OFFSITE_HOST` | Alias SSH approuvé ou `compte@hote`, sans options shell |
| `TEMPO_OFFSITE_DIR` | Dossier distant absolu privé ; caractères alphanumériques, `_`, `-`, `.`, `/` |
| `TEMPO_OFFSITE_RECIPIENT` | Clé **publique** `age1…` du poste de restauration |

La clé privée age se crée et se conserve sur le poste de restauration confirmé,
séparément du VPS et du dépôt. Le chiffrement utilise l'interface documentée par
[age](https://github.com/FiloSottile/age#usage). Ne jamais placer une clé
`AGE-SECRET-KEY-…` dans le fichier d'environnement du VPS. Vérifier séparément
qu'une copie de la clé privée est récupérable : le VPS ne pourra pas déchiffrer
ces sauvegardes.

## Ce que transfère le job

Le dernier instantané PROD doit être complet et récent : dump PostgreSQL et
archive `uploads-prod` du même horodatage, avec leurs checksums valides. Un
instantané récent incomplet fait échouer le job ; aucun repli silencieux n'est fait.
DEV/STAGING, variables d'environnement, mots de passe, clés, sessions SSH et
mémoire KBZA ne sont jamais inclus.

Une copie temporaire privée réunit ces deux fichiers et un manifeste
`SHA256SUMS` à chemins relatifs. Le tar est chiffré localement par age. Le transfert
SSH commence seulement après réussite du chiffrement ; le réseau reçoit
uniquement le fichier `.tar.age`. Le destinataire vérifie son SHA-256 avant de
publier le fichier final et son sidecar `.sha256`, puis renvoie un accusé précis.
Une corruption de transfert supprime les fichiers partiels.

Après cet accusé uniquement, le VPS remplace atomiquement
`shared/backup-offsite-last-success.json` : instantané, date UTC, cible, nom et
checksum vérifiés. Sur échec, le service échoue et la preuve du précédent succès
reste inchangée. Les fichiers temporaires locaux sont supprimés. Une reprise après
un transfert terminé mais sans accusé peut créer une copie chiffrée supplémentaire.

## Activation et contrôle, une fois les paramètres approuvés

Après réglage de `TEMPO_OFFSITE_ENABLED=1`, effectuer d'abord une exécution
manuelle du service, puis vérifier sa sortie et le fichier de dernier succès.
Le timer ne s'active qu'après ce premier contrôle et un essai de déchiffrement sur
le poste de restauration :

```bash
systemctl --user start tempo-backup-offsite.service
systemctl --user status tempo-backup-offsite.service
journalctl --user -u tempo-backup-offsite.service --since today
# Après vérification de la copie et de son déchiffrement :
systemctl --user enable --now tempo-backup-offsite.timer
```

Le timer prévoit 05:30 heure de Paris avec un décalage de 15 minutes maximum ; il
ne déclenche pas une nouvelle sauvegarde locale. Pour suspendre le hors-site,
désactiver le timer et remettre `TEMPO_OFFSITE_ENABLED=0`. La rétention locale
existante de 30 jours reste inchangée. **Aucune suppression distante automatique**
n'est effectuée : capacité, rétention et éventuelle immutabilité doivent être
définies avec le propriétaire de la destination avant activation durable.

## Vérifier une copie récupérée

Sur le poste de restauration, dans un nouveau dossier privé :

1. Récupérer le `.tar.age` et son `.sha256`, puis vérifier le checksum du chiffré.
2. Déchiffrer avec `age --decrypt -i /chemin/prive/cle-age.txt sauvegarde.tar.age > restauration.tar`.
3. Lister le tar, vérifier qu'il ne contient que le dump, l'archive uploads et
   `SHA256SUMS`, puis extraire dans ce dossier isolé et exécuter `sha256sum -c SHA256SUMS`.
4. Vérifier `pg_restore --list` et restaurer le dump dans une base jetable.
   Extraire l'archive uploads uniquement après contrôle des chemins et liens,
   dans un autre dossier jetable. Ne jamais lancer une restauration live pour
   simplement tester une sauvegarde.

Le test automatisé `tests/unit/backup-offsite.test.ts` emploie exclusivement des
données synthétiques. En l'absence d'age/flock locaux, ces outils sont simulés ; SSH
est toujours simulé par un récepteur shell local. Ces tests valident le contrôle
d'intégrité, les refus, la publication distante et l'absence de faux succès, mais
ne remplacent pas le premier aller-retour réel age avec la clé privée du propriétaire.
