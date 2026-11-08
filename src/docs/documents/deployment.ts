import type { DocDocument } from '../types';

export const deploymentDocument: DocDocument = {
  slug: 'deployment',
  label: 'Déploiement VPS',
  audience: 'Exploitation',
  summary: 'Topologie, vhost partagé, bascule prod/dev/préproduction, sauvegarde, rollback.',
  sections: [
    {
      id: 'topologie',
      title: 'Topologie sur le VPS',
      blocks: [
        { kind: 'p', text: 'Tempo utilise une seule URL et un seul artefact applicatif, avec trois processus **systemd utilisateur** strictement séparés (compte `ddd`, linger actif, aucun root nécessaire). Chaque processus possède son propre `TEMPO_ENV`, `DATABASE_URL`, répertoire d’uploads et cookie de session :' },
        {
          kind: 'table',
          headers: ['Base', 'Accès', 'Processus', 'Base PostgreSQL', 'Cookie de session'],
          rows: [
            ['Production', 'choix par défaut sur https://tempo.estrasse.fr', '`tempo.service`, 127.0.0.1:3400', '`tempo_prod`', '`tempo_session`'],
            ['Développement', 'choix « Développement » à la connexion', '`tempo-dev.service`, 127.0.0.1:3401', '`tempo_dev`', '`tempo_dev_session`'],
            ['Préproduction', 'choix « Préproduction » à la connexion', '`tempo-staging.service`, 127.0.0.1:3402', '`tempo_staging`', '`tempo_staging_session`'],
          ],
        },
        { kind: 'p', text: 'Le choix ne modifie jamais Prisma ou `DATABASE_URL` dans un processus vivant : Caddy route toute la requête vers l’un des trois processus. Une valeur absente ou invalide revient toujours à Production. L’ancienne URL `/demo` répond explicitement `404` et expire son ancien cookie.' },
        {
          kind: 'code',
          lang: 'text',
          code: `~/apps/tempo/
  repo-work/                 checkout du dépôt utilisé pour les déploiements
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
  vhosts.d/s.estrasse.fr.Caddyfile -> release courante de l'autre
                             application hébergée (symlink)`,
        },
        { kind: 'p', text: 'Unités : `tempo-postgres.service`, `tempo.service`, `tempo-dev.service`, `tempo-staging.service`, `caddy-shared-apply.{service,timer}` (60 s).' },
      ],
    },
    {
      id: 'vhost',
      title: 'Vhost Caddy — mécanisme partagé',
      blocks: [
        { kind: 'p', text: 'Le Caddyfile racine (`/etc/caddy/Caddyfile`, root) désactive l’auto-HTTPS et ne contient ni `s.estrasse.fr` ni `tempo.estrasse.fr`. Ces vhosts sont injectés **au runtime** via l’API locale de Caddy (127.0.0.1:2019) par `~/apps/caddy-shared/apply-vhosts.sh`, qui :' },
        { kind: 'list', ordered: true, items: [
          'concatène le Caddyfile racine + tous les blocs de `vhosts.d/*.Caddyfile` ;',
          'active l’émission ACME (Let’s Encrypt puis ZeroSSL) pour chaque domaine géré ;',
          'normalise le chemin temporaire ajouté par file_server, compare à la configuration vivante et ne recharge que si nécessaire.',
        ] },
        { kind: 'p', text: 'Le timer reconstruit la configuration toutes les 60 secondes afin de suivre notamment le symlink vers la release VIGIE courante. Sans changement, il se termine sans appel à `/load` et sans rechargement Caddy.' },
        { kind: 'callout', tone: 'warn', title: 'Un seul applicateur', text: 'Cet applicateur remplace l’ancien applicateur mono-application (désactivé à l’installation) : deux applicateurs s’écraseraient mutuellement toutes les 60 secondes. Si une application hébergée réactive son propre timer d’application Caddy, le redésactiver (`systemctl --user disable --now <timer>`) — sinon les vhosts clignoteraient en alternance.' },
      ],
    },
    {
      id: 'choix-env',
      title: 'Choix Production / Développement / Préproduction sans second DNS',
      blocks: [
        { kind: 'p', text: 'Le sélecteur de la page de connexion envoie un formulaire vers l’un de ces trois endpoints Caddy exacts :' },
        { kind: 'list', items: [
          '`POST /__tempo/environment/dev` pose `tempo_runtime=dev` pour huit heures ;',
          '`POST /__tempo/environment/staging` pose `tempo_runtime=staging` pour huit heures ;',
          '`POST /__tempo/environment/prod` expire `tempo_runtime`.',
        ] },
        { kind: 'p', text: 'Caddy n’accepte la bascule qu’avec l’en-tête `Origin: https://tempo.estrasse.fr`. Le cookie de routage est `HttpOnly`, `Secure`, `SameSite=Strict`, limité à `/`, et n’est donc ni lisible ni fabriqué par le JavaScript de l’application. Toutes les routes — pages, API et assets — suivent le même choix. DEV et Préproduction portent en plus `X-Robots-Tag: noindex`.' },
        { kind: 'p', text: 'Les cookies de session sont distincts : une session d’un environnement n’est jamais présentée à un autre. Les trois sessions peuvent coexister dans le navigateur. Les clients ICS qui ne possèdent pas le cookie de routage atteignent toujours Production ; un rafraîchissement DEV supprime par ailleurs tous les abonnements calendrier clonés.' },
      ],
    },
    {
      id: 'deployer',
      title: 'Déployer une mise à jour',
      blocks: [
        { kind: 'p', text: 'Depuis le clone Mac jetable, après commit :' },
        {
          kind: 'code',
          lang: 'bash',
          code: 'bash scripts/deploy-from-mac.sh',
        },
        { kind: 'p', text: 'Le script pousse et relit d’abord `main` sur GitHub, transporte uniquement les objets manquants dans un bundle Git contrôlé par SHA-256, puis impose un fast-forward strict du checkout VPS avant `install.sh`. Le transfert par bundle ne nécessite aucun identifiant GitHub sur le VPS.' },
        { kind: 'p', text: '`install.sh` est idempotent : cluster, bases et env créés seulement s’ils manquent, invariants de séparation réappliqués à chaque passage, migrations, rôles ACL et catalogue scolaire appliqués à DEV, Préproduction puis PROD, bootstrap et normalisation plateforme limités à PROD, build unique et nouvelle release horodatée.' },
        { kind: 'p', text: 'La porte qualité exige typecheck, lint, tests unitaires et intégration sur une base éphémère, puis le build de production. Les parcours Playwright **desktop et mobile** marqués `@release` s’exécutent ensuite sur **l’artefact standalone exact** de la future release, avec une autre base éphémère. Un échec interrompt avant toute migration PROD. Le fichier `gate-status` conserve `gate=passed` et `browser=passed` ; une dérogation d’urgence est explicitement tracée.' },
        { kind: 'p', text: 'DEV puis Préproduction doivent répondre à `/api/health` avec leur environnement attendu avant que PROD ne soit redémarrée. PROD doit ensuite répondre avec `"environment":"prod"`. En cas d’échec, le lien de release, les trois services et Caddy reviennent à leur état précédent.' },
      ],
    },
    {
      id: 'sauvegardes',
      title: 'Sauvegarde / restauration',
      blocks: [
        { kind: 'p', text: '`tempo-backup.timer` produit chaque nuit à 03h30, heure de Paris, les dumps des trois bases et les archives uploads PROD, DEV et STAGING dans `shared/backups/`, avec leurs empreintes SHA-256. Rétention locale : trente jours. Avant migration PROD puis chaque semaine, le test restaure le dump dans une base temporaire et extrait les trois archives du même instantané dans des dossiers isolés, sans remplacer les fichiers actifs.' },
        {
          kind: 'code',
          lang: 'bash',
          code: `# état et déclenchement manuel
systemctl --user list-timers tempo-backup.timer
systemctl --user start tempo-backup.service
ls -lh ~/apps/tempo/shared/backups/

# vérifier qu'un dump est lisible SANS restaurer
/usr/lib/postgresql/16/bin/pg_restore --list ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump | head
sha256sum -c ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump.sha256

# restauration (destructive — arrêter le service d'abord)
systemctl --user stop tempo.service
/usr/lib/postgresql/16/bin/pg_restore --clean --if-exists \\
  -d "postgresql://tempo_prod:$(cat ~/apps/tempo/shared/postgres/tempo_prod.pw)@127.0.0.1:55440/tempo_prod" \\
  ~/apps/tempo/shared/backups/tempo_prod-<horodatage>.dump
systemctl --user start tempo.service`,
        },
        { kind: 'callout', tone: 'warn', title: 'Copie hors site', text: 'Le transfert chiffré hors site est préparé et désactivé par défaut. Le déploiement ne l’active pas : destination privée, clé publique de chiffrement et accès doivent être configurés, puis une copie et son déchiffrement réellement vérifiés. Tant que cette activation n’est pas validée, la sauvegarde locale reste sur le même VPS que la base.' },
      ],
    },
    {
      id: 'rollback',
      title: 'Rollback applicatif',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `ln -sfn ~/apps/tempo/releases/<release_précédente> ~/apps/tempo/current
systemctl --user restart tempo-dev.service tempo-staging.service tempo.service
bash ~/apps/tempo/current/deploy/vps/sync-jobs-checkout.sh   # tâches planifiées alignées sur la release rétablie`,
        },
        { kind: 'callout', tone: 'warn', text: 'Les migrations ne sont pas automatiquement réversibles : ne revenir en arrière qu’avant utilisation réelle des nouveautés, sinon restaurer le dump pré-release.' },
      ],
    },
    {
      id: 'contrat',
      title: 'Contrat des trois bases',
      blocks: [
        { kind: 'list', items: [
          'Production est la destination par défaut et la seule cible des tâches métier planifiées (clôture, offboarding, rappels, acquisition et projections).',
          'Développement est une copie de travail isolée, sans timer métier et sans possibilité de connexion PostgreSQL avec le rôle PROD.',
          'Préproduction valide la release sur une troisième base et un troisième rôle, sans sous-domaine ni certificat séparé.',
          'Les privilèges PostgreSQL `PUBLIC CONNECT` et `PUBLIC TEMPORARY` sont retirés sur les trois bases ; chaque rôle ne reçoit que sa propre base.',
          'Aucun import métier n’est exposé dans l’interface. La remise à niveau de DEV est une opération d’exploitation authentifiée sur le VPS.',
          'Seules `tempo_prod`, `tempo_dev` et `tempo_staging` sont applicatives : l’installateur refuse de continuer s’il trouve un artefact d’une ancienne base de démonstration.',
        ] },
      ],
    },
    {
      id: 'exploitation',
      title: 'Exploitation',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `ssh ddd@<vps>
systemctl --user status tempo.service tempo-dev.service tempo-staging.service tempo-postgres.service caddy-shared-apply.timer
journalctl --user -u tempo.service -n 100 --no-pager
curl -fsS http://127.0.0.1:3400/api/health
curl -fsS http://127.0.0.1:3401/api/health
curl -fsS http://127.0.0.1:3402/api/health`,
        },
        { kind: 'p', text: 'Pour travailler explicitement sur DEV :' },
        {
          kind: 'code',
          lang: 'bash',
          code: `cd ~/apps/tempo/repo-work
DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.dev" pnpm db:deploy

# Réinitialisation volontaire des seules fixtures dev :
DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.dev" TEMPO_DEV_SEED_FORCE=1 pnpm db:seed`,
        },
        { kind: 'p', text: 'Le seed, `pnpm db:migrate` et `pnpm db:reset` refusent `tempo_prod`, tout environnement autre que `dev`, et tout hôte non local. `pnpm db:migrate` applique les migrations versionnées avec `migrate deploy`. Les commandes Prisma `migrate reset`, `migrate dev` et `db push` sont réservées à une base locale `_test` avec `TEMPO_ENV=dev`. Playwright exige une `E2E_DATABASE_URL` explicite et refuse toute URL applicative non loopback.' },
      ],
    },
    {
      id: 'refresh',
      title: 'Remettre DEV à l’image de PROD',
      blocks: [
        { kind: 'p', text: 'Cette opération détruit volontairement le contenu courant de DEV, jamais celui de PROD :' },
        {
          kind: 'code',
          lang: 'bash',
          code: `cd /home/ddd/apps/tempo/repo-work
bash deploy/vps/refresh-dev-from-prod.sh`,
        },
        { kind: 'p', text: 'Le script tient le même verrou de maintenance que `install.sh`, puis :' },
        { kind: 'list', ordered: true, items: [
          'déclenche et vérifie les dumps des deux bases et sauvegarde les uploads DEV ;',
          'produit un instantané PROD dédié sans propriétaires ni ACL ;',
          'restaure cet instantané dans une base de staging inaccessible au public ;',
          'applique les migrations et les rôles ACL, puis supprime toutes les sessions, les abonnements calendrier et la file email issue de PROD avant publication dans DEV ;',
          'compare les volumes organisations/utilisateurs/demandes avec PROD et prépare une copie séparée de `uploads-prod` ;',
          'arrête uniquement `tempo-dev.service`, permute la base et les uploads, puis exige une santé HTTP déclarant l’environnement `dev`.',
        ] },
        { kind: 'p', text: 'Une erreur avant ou après la permutation restaure automatiquement l’ancienne base et les anciens uploads DEV, puis relance l’ancien service s’il était actif. Après une santé valide, les temporaires sont retirés mais le dump PROD dédié et l’archive des anciens uploads DEV restent dans `shared/backups`. DEV est un instantané au moment de cette commande, pas une synchronisation continue avec PROD.' },
      ],
    },
  ],
};
