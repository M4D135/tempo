# Reconstruire Tempo sur un VPS neuf

Cette procédure décrit une restauration ; elle ne constitue pas la preuve
d’une reconstruction sur une VM neuve. Le contrôle `--rehearse` restaure un vrai
dump dans une base jetable et extrait les uploads dans un répertoire temporaire.

## Éléments à préserver

Conserver ensemble le dépôt et son commit de release, les dumps et leurs sommes,
les archives des trois répertoires uploads, les fichiers `shared/env.*`, les
secrets de `shared/postgres`, `shared/server-actions-encryption.key`,
`shared/mail-action-secret.key`, `shared/sso-secret.key`, ainsi que les fichiers
d’accès non public dans `~/.config/tempo`. Transporter ces secrets par un canal
privé ; ne jamais les joindre à un ticket, au Git ou au journal des commandes.
La clé SSO d’origine est indispensable au déchiffrement de la configuration.
Des copies conservées exclusivement sur le VPS ne survivent pas à sa perte.

## Préparation administrateur

Préparer un compte `ddd`, un gestionnaire systemd utilisateur avec linger,
PostgreSQL 16 dans `/usr/lib/postgresql/16/bin`, Rust stable avec la cible
`wasm32-unknown-unknown`, Cargo, cargo-audit, Clippy, rustfmt, un compilateur C,
Chrome, Git, Caddy, logrotate, OpenSSL et les
outils GNU usuels. Reprendre la configuration Caddy partagée et ses accès
existants. Le répertoire `/var/log/caddy` appartient à Caddy ; ne pas donner
accès à ses journaux privés au compte applicatif. Vérifier DNS, TLS et pare-feu,
sans ouvrir PostgreSQL au réseau (loopback, port 55440).

## Restitution

1. Cloner le commit vérifié dans `~/apps/tempo/repo-work`. Restaurer les secrets
   et configurations avec permissions 0600 avant toute génération de clés.
   Ne pas copier les fichiers physiques d’un cluster actif : utiliser les dumps.
2. Exécuter `tempo vps install --provision-only` depuis ce checkout.
   Ce mode prépare le cluster, les rôles et les environnements. Il ne lance ni
   seed, ni migration, ni build, ni service web et n’active aucun timer Tempo.
   Il ne faut pas utiliser `--initialize-prod`, destiné à une installation vide
   avec de nouveaux comptes, pour restaurer une installation existante.
3. Avant chaque `pg_restore`, vérifier que le service web cible est arrêté et
   que sa base ne contient aucune table applicative. Si elle n’est pas vide,
   arrêter : ne pas utiliser `--clean`, ne pas supprimer sa base. Vérifier la
   somme SHA-256 du dump. Restaurer avec PostgreSQL 16, `--exit-on-error
   --no-owner --no-privileges`, sous le rôle cible, mot de passe en environnement
   depuis le fichier privé. Restaurer les dumps PROD, DEV et staging dans leurs
   bases distinctes. Ne jamais lancer le seed sur la production restaurée.
4. Vérifier les sommes des archives uploads et les extraire avec
   `tempo backup-artifacts uploads ARCHIVE ENV DESTINATION` dans des
   destinations vides et privées. Cet outil refuse les chemins traversants et
   liens dangereux. Vérifier la correspondance base / environnement / fichiers.
5. Exécuter `tempo vps reconstruction-check --check`, puis l’installation
   normale. Elle contrôle la production restaurée, les migrations, les tests,
   le build, une sauvegarde et sa restauration isolée avant la bascule.
6. Vérifier santé HTTPS, connexion, lecture de pièces jointes et configuration
   SSO. Le SMTP peut rester absent. Exécuter `tempo vps reconstruction-check --rehearse`
   pour répéter le contrôle du dump et des uploads. Le répertoire temporaire et
   la base créée sont nettoyés même en cas d’échec ; les bases servies sont intactes.
7. Dans **Administration → Tâches automatiques**, vérifier l’état désactivé de
   chaque planification. Activer seulement les tâches voulues, une par une.
   Une activation peut rattraper immédiatement un passage manqué. L’installation
   ne réactive aucune tâche à la place de l’administrateur.

Garder les sauvegardes et la précédente release après le contrôle. Un rollback
du code ne retire pas les migrations déjà appliquées ; suivre les procédures
de retour arrière du changement concerné.
