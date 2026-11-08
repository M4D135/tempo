# Déploiement VPS — tempo.estrasse.fr

Tempo utilise un seul artefact applicatif, avec trois processus
**systemd utilisateur** strictement séparés (compte `ddd`, linger actif, aucun
root nécessaire). Chaque processus possède son propre `TEMPO_ENV`,
`DATABASE_URL`, répertoire d'uploads et cookie de session :

| Base | Accès | Processus | Base PostgreSQL | Cookie de session |
|---|---|---|---|---|
| Production | choix par défaut sur https://tempo.estrasse.fr | `tempo.service`, 127.0.0.1:3400 | `tempo_prod` | `tempo_session` |
| Développement | choix « Développement » à la connexion | `tempo-dev.service`, 127.0.0.1:3401 | `tempo_dev` | `tempo_dev_session` |
| Préproduction | choix « Préproduction » à la connexion | `tempo-staging.service`, 127.0.0.1:3402 | `tempo_staging` | `tempo_staging_session` |

Le choix ne modifie jamais Prisma ou `DATABASE_URL` dans un processus vivant :
Caddy route toute la requête vers l'un des trois processus. Une valeur absente
ou invalide revient toujours à Production. L’ancienne URL `/demo` répond
explicitement `404` et expire son ancien cookie.

## Topologie sur le VPS

```
~/apps/tempo/
  repo-work/                 checkout GitHub utilisé pour les déploiements
  repo-jobs/                 checkout des tâches planifiées, aligné sur current
  releases/<horodatage>/     prod/ (sortie standalone)
  current -> releases/…      release active
  shared/
    postgres/data            cluster PostgreSQL 16 dédié (binaire système,
                             127.0.0.1:55440, checksums, scram)
    postgres/*.pw            secrets (0600)
    env.prod env.dev env.staging       configurations privées (0600)
    uploads-prod uploads-dev uploads-staging   avatars séparés
    log/                     journaux Caddy
~/apps/caddy-shared/
  apply-vhosts.sh            applicateur PARTAGÉ des vhosts runtime
  vhosts.d/tempo.estrasse.fr.Caddyfile
  vhosts.d/s.estrasse.fr.Caddyfile -> release VIGIE courante (symlink)
```

Unités : `tempo-postgres.service`, `tempo.service`, `tempo-dev.service`,
`tempo-staging.service`,
`caddy-shared-apply.{service,timer}` (60 s).

## Vhost Caddy — mécanisme partagé (IMPORTANT)

Le Caddyfile racine (`/etc/caddy/Caddyfile`, root) désactive l'auto-HTTPS et ne
contient ni `s.estrasse.fr` ni `tempo.estrasse.fr`. Ces vhosts sont injectés **au
runtime** via l'API locale de Caddy (127.0.0.1:2019) par
`~/apps/caddy-shared/apply-vhosts.sh`, qui :

1. concatène le Caddyfile racine + tous les blocs de `vhosts.d/*.Caddyfile` ;
2. active l'émission ACME (Let's Encrypt puis ZeroSSL) pour chaque domaine géré ;
3. normalise le chemin temporaire ajouté par `file_server`, compare à la
   configuration vivante et ne recharge que si nécessaire.

Le timer reconstruit la configuration toutes les 60 secondes afin de suivre
notamment le symlink vers la release VIGIE courante. Un passage sans changement
se termine sans appel à `/load` et sans rechargement Caddy.

⚠️ Cet applicateur **remplace** `vigie-caddy-apply.timer` (désactivé à
l'installation) : deux applicateurs mono-application s'écraseraient mutuellement
toutes les 60 s. Le bloc VIGIE suit ses releases via le symlink. **Si une future
release VIGIE réactive son timer, le redésactiver** (`systemctl --user disable
--now vigie-caddy-apply.timer`) — sinon s. et tempo. clignoteront en alternance.
Un root peut rendre le tout persistant dans le Caddyfile puis poser le marqueur
`# SHARED-VHOSTS-PERSISTENT` pour désactiver le relais.

### Choix Production / Développement / Préproduction sans second DNS

Le sélecteur de la page de connexion envoie un formulaire vers l'un de ces
trois endpoints Caddy exacts :

- `POST /__tempo/environment/dev` pose
  `tempo_runtime=dev` pour huit heures ;
- `POST /__tempo/environment/staging` pose
  `tempo_runtime=staging` pour huit heures ;
- `POST /__tempo/environment/prod` expire `tempo_runtime`.

Caddy n'accepte la bascule qu'avec l'en-tête
`Origin: https://tempo.estrasse.fr`. Le cookie de routage est `HttpOnly`,
`Secure`, `SameSite=Strict`, limité à `/`, et n'est donc ni lisible ni
fabriqué par le JavaScript de l'application. Toutes les routes — pages, API et
assets — suivent le même choix. DEV et Préproduction portent en plus
`X-Robots-Tag: noindex`.

Les cookies de session sont distincts : une session d'un environnement n'est
jamais présentée à un autre. Les trois sessions peuvent coexister dans le navigateur.
Les clients ICS qui ne possèdent pas le cookie de routage atteignent toujours
Production ; un rafraîchissement DEV supprime par ailleurs tous les abonnements
calendrier clonés.

## Déployer une mise à jour

```bash
# Depuis le Mac, après commit :
bash scripts/deploy-from-mac.sh
```

Le script pousse et relit d'abord `main` sur GitHub, transporte uniquement les
objets manquants dans un bundle Git contrôlé par SHA-256, puis impose un
fast-forward strict du checkout VPS avant `install.sh`. Le transfert par bundle ne nécessite
aucun identifiant GitHub sur le VPS.

`install.sh` est idempotent : cluster, bases et env créés seulement s'ils
manquent, invariants de séparation réappliqués à chaque passage, migrations
appliquées à DEV, staging puis PROD, build unique et nouvelle release horodatée.
Une mise à jour ordinaire conserve les données métier, les droits, les comptes
plateforme et l'état des tâches métier. Le bootstrap est réservé à une base
vierge avec l'option explicite `--initialize-prod`. La porte
qualité migre et seede une base `*_test` éphémère : elle ne modifie pas les
données de la DEV visible.

DEV puis staging doivent répondre à `/api/health` avec leur environnement avant
que PROD ne soit redémarrée. Après la santé interne PROD, la santé HTTPS publique
est exigée. En cas d'échec, le lien de release, les trois processus et la
configuration Caddy reviennent à leur état précédent.

### Retrait définitif de l’ancienne démo

La migration historique ne doit être réalisée qu’une fois, avant de lancer
le nouvel installateur. Celui-ci refuse de continuer tant qu’un artefact
`tempo_demo`, `env.demo` ou `uploads-demo` subsiste :

1. sauvegarder et vérifier les dumps `tempo_prod` et `tempo_demo` ;
2. arrêter `tempo-demo.service` et les connexions à `tempo_demo` ;
3. renommer la base et le rôle `tempo_demo` en `tempo_dev` ;
4. renommer `postgres/tempo_demo.pw` en `postgres/tempo_dev.pw` et
   `uploads-demo` en `uploads-dev` ;
5. supprimer `env.demo`, devenu inutile, puis lancer `install.sh`.

Le dump de l’ancienne base reste le rollback de données. Après validation, le
VPS contient `tempo_prod`, `tempo_dev` et `tempo_staging`.

Avant une release comportant des migrations ou une opération de comptes, déclencher
et vérifier une sauvegarde :

```bash
systemctl --user start tempo-backup.service
systemctl --user --no-pager --full status tempo-backup.service
find ~/apps/tempo/shared/backups -type f -name 'tempo_prod-[0-9]*T[0-9]*.dump' -size +0c \
  -printf '%TY-%Tm-%Td %TH:%TM %p\n' | sort | tail -1
```

Le compte plateforme canonique est déclaré explicitement dans `env.prod` :

```bash
TEMPO_PLATFORM_ADMIN_EMAIL=admin@estrasse.fr
```

Le bootstrap initial utilise cette variable. Une mise à jour ordinaire ne rejoue
pas `scripts/normalize-platform-admin.ts` : ce script est une opération de
maintenance distincte, qui retire les privilèges plateforme aux autres comptes
et écrit un événement d’audit. Il ne choisit jamais implicitement le fondateur.

Pour imposer un mot de passe provisoire à tous les non-administrateurs, utiliser
`scripts/reset-non-admin-passwords.ts` avec `TEMPO_RESET_PASSWORD`. Le secret n’est
jamais journalisé ; les sessions sont révoquées et le changement est obligatoire à
la prochaine connexion.

Ces scripts d'écriture (`reset-non-admin-passwords.ts`,
`normalize-platform-admin.ts`, `migrate-acl.ts`, `configure-sauge-activities.ts`,
`repair-transferred-requests.ts`) affichent leur cible (environnement, base,
hôte) et, hors base de développement locale, refusent d'écrire sans
confirmation explicite de l'environnement : respectivement
`TEMPO_CONFIRM_PASSWORD_RESET`, `TEMPO_CONFIRM_PLATFORM_ADMIN`,
`TEMPO_CONFIRM_ACL_MIGRATION`, `TEMPO_CONFIRM_SAUGE_ACTIVITIES` et
`TEMPO_CONFIRM_TRANSFER_REPAIR`, valant `prod` (ou `staging`). Charger le
mauvais fichier d'environnement ne suffit plus.

## Contrat des trois bases

- Production est la destination par défaut et la seule cible des tâches métier
  planifiées (clôture, offboarding, rappels, acquisition et projections).
- Développement est une copie de travail isolée, sans timer métier et sans
  possibilité de connexion PostgreSQL avec le rôle PROD.
- Préproduction valide la release sur une troisième base et un troisième rôle,
  sans dépendre d'un sous-domaine ou d'un certificat séparé.
- Les privilèges PostgreSQL `PUBLIC CONNECT` et `PUBLIC TEMPORARY` sont retirés
  sur les trois bases ; chaque rôle ne reçoit que sa propre base.
- L'import initial des utilisateurs reste dans l'administration. La remise à niveau de DEV
  depuis PROD est une opération d'exploitation authentifiée distincte sur le VPS.

## Exploitation

```bash
ssh ddd@57.131.41.21
systemctl --user status tempo.service tempo-dev.service tempo-staging.service tempo-postgres.service caddy-shared-apply.timer
tail -n 100 ~/apps/tempo/shared/log/tempo.log
curl -fsS http://127.0.0.1:3400/api/health
curl -fsS http://127.0.0.1:3401/api/health
curl -fsS http://127.0.0.1:3402/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://tempo.estrasse.fr/demo
```

Pour travailler explicitement sur DEV :

```bash
cd ~/apps/tempo/repo-work
DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.dev" pnpm db:deploy

# Réinitialisation volontaire des seules fixtures dev :
DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.dev" TEMPO_DEV_SEED_FORCE=1 pnpm db:seed
```

`pnpm db:migrate` applique les migrations versionnées avec `migrate deploy`
sur une cible dev locale uniquement. Les commandes `prisma migrate reset`,
`prisma migrate dev` et `prisma db push`, y compris via `pnpm db:reset`,
exigent une base locale `*_test` et `TEMPO_ENV=dev` explicite. Le remplacement
de cible par `--url` est refusé. La voie de déploiement `migrate deploy` reste
disponible pour DEV, staging et PROD avec les contrôles du script d'installation.
Le seed conserve ses contrôles propres. Playwright exige une `E2E_DATABASE_URL`
explicite et refuse toute URL applicative non loopback.

## Remettre DEV à l'image de PROD

Cette opération détruit volontairement le contenu courant de DEV, jamais celui
de PROD :

```bash
cd /home/ddd/apps/tempo/repo-work
bash deploy/vps/refresh-dev-from-prod.sh
```

Le script tient le même verrou de maintenance que `install.sh`, puis :

1. déclenche et vérifie les dumps des deux bases et sauvegarde les uploads DEV ;
2. produit un instantané PROD dédié sans propriétaires ni ACL ;
3. restaure cet instantané dans une base de staging inaccessible au public ;
4. applique les migrations et les rôles ACL, puis supprime toutes les lignes
   `Session`, `CalendarSubscription` et la file `EmailOutbox` ;
5. compare les volumes organisations/utilisateurs/demandes avec PROD et prépare
   une copie séparée de `uploads-prod` ;
6. arrête uniquement `tempo-dev.service`, permute la base et les uploads, puis
   exige une santé HTTP déclarant l'environnement `dev`.

Une erreur avant ou après la permutation restaure automatiquement l'ancienne
base et les anciens uploads DEV, puis relance l'ancien service s'il était actif.
Après une santé valide, les temporaires sont retirés mais le dump PROD dédié et
l'archive des anciens uploads DEV restent dans `shared/backups`. DEV est un
instantané au moment de cette commande, pas une synchronisation continue avec
PROD.

## Sauvegarde / restauration

`install.sh` installe **`tempo-backup.timer`**, désactivé par défaut. Après activation dans **Administration → Tâches automatiques**, il passe à 00h30, 06h30, 12h30 et 18h30
Europe/Paris
(délai aléatoire de 10 min), `deploy/vps/backup.sh` produit un dump `pg_dump -Fc`
des trois bases dans `~/apps/tempo/shared/backups/`, avec son empreinte SHA-256
en `0600`. Rétention locale : 30 jours. Avant chaque migration PROD,
`install.sh` crée un nouvel instantané et exige une restauration isolée réussie.
Le timer hebdomadaire `tempo-restore-test.timer` répète ce contrôle et refuse un
dump vieux de plus de 48 heures.

```bash
# état et déclenchement manuel
systemctl --user list-timers tempo-backup.timer
systemctl --user start tempo-backup.service
ls -lh ~/apps/tempo/shared/backups/

# vérifier qu'un dump est lisible SANS restaurer
/usr/lib/postgresql/16/bin/pg_restore --list ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump | head
sha256sum -c ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump.sha256

# restauration (destructive — arrêter le service d'abord)
systemctl --user stop tempo.service
/usr/lib/postgresql/16/bin/pg_restore --clean --if-exists \
  -d "postgresql://tempo_prod:$(cat ~/apps/tempo/shared/postgres/tempo_prod.pw)@127.0.0.1:55440/tempo_prod" \
  ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump
systemctl --user start tempo.service
```

Le contrôle de restauration extrait aussi les archives uploads PROD, DEV et
STAGING du même instantané dans un dossier temporaire isolé. Il vérifie leurs
empreintes et refuse traversées de chemins, liens et fichiers spéciaux.

Une copie **hors site** chiffrée est préparée mais reste désactivée tant que sa
destination privée et sa clé publique ne sont pas configurées. La procédure et
l'essai de restauration requis sont décrits dans [backup-offsite.md](backup-offsite.md).

## Porte navigateur de release

Après le build standalone, `install.sh` exécute les scénarios Playwright
`@release` sur l'artefact qui sera activé. Une nouvelle base PostgreSQL
éphémère et des uploads temporaires isolent les tests. Le serveur écoute
uniquement sur loopback, le SMTP est neutralisé et aucune configuration PROD
n'est chargée dans le processus de test. Un échec bloque avant migration PROD.
Le fichier `gate-status` de la release conserve `browser=passed` après succès.

Pour reproduire localement après `pnpm build` et migration d'une base de test
explicitement autorisée :

```bash
E2E_DATABASE_URL='<URL locale de la base dédiée *_test>' \
E2E_BASE_URL=http://127.0.0.1:3119 \
E2E_STANDALONE_DIR=.next/standalone pnpm exec playwright test --grep @release
```

Playwright réinitialise cette base avec les fixtures DEV. Chrome système est
requis, comme pour la suite E2E existante. Le worker des emails et sa supervision
sont documentés dans [email-delivery.md](email-delivery.md).

## Rollback applicatif

```bash
ln -sfn ~/apps/tempo/releases/<release_précédente> ~/apps/tempo/current
systemctl --user restart tempo-dev.service tempo-staging.service tempo.service
bash ~/apps/tempo/current/deploy/vps/sync-jobs-checkout.sh   # tâches planifiées alignées sur la release rétablie
```

Les migrations ne sont pas automatiquement réversibles : ne revenir en arrière
qu'avant utilisation réelle des nouveautés, sinon restaurer le dump pré-release.

## Activation des tâches et ressources (décision du 4 octobre 2026)

Toutes les planifications Tempo sont désactivées par défaut. L’installation
conserve leur état et n’active même pas les sauvegardes au premier bootstrap.
L’administrateur plateforme choisit chaque activation dans
**Administration → Tâches automatiques** (`/admin/taches`), sur PROD.
Le serveur relit l’état systemd, vérifie l’identité active et journalise
l’intention puis le résultat. DEV et staging ne pilotent jamais le gestionnaire.
Une activation peut exécuter immédiatement un créneau manqué (`Persistent=true`).
Désactiver un timer ne coupe pas un service déjà en cours. Les échecs restent
visibles, mais un arrêt volontaire n’est pas un retard. Une opération interrompue
peut laisser une intention sans résultat : l’état systemd affiché fait foi.
La copie hors site reste indisponible, conformément au choix VPS seul.

Quand les sauvegardes sont activées, l’intervalle nominal est de six heures
(00h30/06h30/12h30/18h30 Paris), plus au maximum dix minutes de délai aléatoire
et la durée du dump. Au changement d’heure d’automne, l’intervalle peut atteindre
sept heures. Ce n’est pas une garantie de RPO en cas d’échec. Aucune protection
contre une perte du VPS ; aucune sauvegarde périodique quand le timer est arrêté.
Le déploiement conserve sa sauvegarde ponctuelle et sa restauration de contrôle
avant migration, indépendamment de la planification.

L’installation s’exécute dans un scope utilisateur avec MemoryHigh=6G,
MemoryMax=8G, CPUWeight=25 et nice=10. Elle échoue si ces limites ne peuvent
pas être appliquées. Node est épinglé dans `.nvmrc` et pnpm dans `package.json`.
Les rôles et bases PostgreSQL sont explicitement en UTC pour les nouvelles
connexions ; aucune conversion des dates stockées n’est effectuée.

Les sorties applicatives et des jobs sont dans `shared/log/*.log` (répertoire
0700, fichiers 0600). Le timer de rotation, activable dans l’app, contrôle
les tailles toutes les quinze minutes : seuil 10 Mio, quatorze archives,
compression et âge maximal 30 jours. Ce seuil peut être dépassé entre deux
passages ou si la rotation est désactivée. `copytruncate` peut perdre les rares
octets écrits entre copie et troncature ; le journal métier `AuditEvent` est
indépendant. Les anciens journaux systemd ne sont pas supprimés.
Caddy écrit `tempo-access.log` sous son propre compte : 10 Mio, cinq archives,
quatorze jours. Le champ request entier, les en-têtes de réponse et user_id
sont retirés ; aucun token d’URL, cookie ou adresse IP dans cet accès.
L’agent d’exploitation ddd n’obtient aucun droit supplémentaire sur ces fichiers.
L’audit hebdomadaire des dépendances est aussi opt-in ; il échoue en cas
d’avis high/critical ou de registre indisponible, sans auto-mise à jour.
