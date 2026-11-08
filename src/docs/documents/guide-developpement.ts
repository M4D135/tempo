import type { DocDocument } from '../types';

export const guideDeveloppementDocument: DocDocument = {
  slug: 'guide-developpement',
  label: 'Guide de développement',
  audience: 'Développeuses et développeurs',
  summary: 'Reprendre le projet : carte du code, règles d’or, recettes, pièges.',
  sections: [
    {
      id: 'ouvrir',
      title: 'Ouvrir le chantier (dix minutes)',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `git clone <url-du-dépôt> tempo && cd tempo
pnpm install
pnpm db:start        # PostgreSQL embarqué 127.0.0.1:54330 (./.devdb)
pnpm db:migrate      # migrations
pnpm db:seed         # fixtures fictives (jeu de démonstration)
pnpm dev             # http://localhost:3000`,
        },
        { kind: 'p', text: 'Comptes du seed : `admin@ / manager@ / collaborateur@ / auditeur@tempo.local`, mot de passe `DEV_SEED_PASSWORD` (valeur par défaut dans le `.env.example`). Le seed passe par les vrais services : s’il casse, le moteur a régressé — corriger le moteur.' },
      ],
    },
    {
      id: 'carte',
      title: 'Carte du code',
      blocks: [
        {
          kind: 'code',
          lang: 'text',
          code: `src/
├── app/(public)/        # vitrine, connexion (+ SSO), demande de compte
├── app/(app)/           # l'application authentifiée (layout = coquille)
│   ├── accueil/         # tableau de bord personnel (LED, anniversaires, saisons)
│   ├── pilotage/        # centre de contrôle managers (+ graphiques SVG)
│   ├── mes-equipes/     # responsabilités d'équipe, cessions
│   ├── calendrier/      # vues planning/semaine/mois/compacte/agenda + Année
│   │   ├── year-view.tsx + year-heatmap.tsx   # vue Année : heatmap + préfs
│   │   └── fullscreen-toggle.tsx              # plein écran + impression PDF
│   ├── messagerie/      # module optionnel (interrupteur organisation)
│   └── admin/           # toutes les surfaces d'administration
├── app/api/v1/          # API REST problem+json
├── app/api/auth/oidc/   # SSO : start + callback
├── server/domain/       # MOTEUR PUR : zéro I/O, zéro Prisma, testé seul
├── server/services/     # orchestration + transactions (+ tests mockés)
├── server/acl/          # moteur de permissions (rôles + surcharges)
├── server/oidc.ts       # fédération OIDC sans dépendance
├── components/          # design system (ui.tsx) + coquille + surfaces admin
├── docs/                # centre de documentation : datasets + rendu web
└── lib/                 # dates civiles, préférences, ordre de navigation…`,
        },
        { kind: 'p', text: 'Règles d’or (non négociables, vérifiées en relecture) :' },
        { kind: 'list', ordered: true, items: [
          '**Toute règle métier naît dans `server/domain/`** avec ses tests purs. Les services orchestrent ; l’UI n’autorise rien.',
          '**Dates civiles = chaînes `YYYY-MM-DD`** (`lib/dates`), jamais `Date` nue sur un objet métier.',
          '**Soldes** : uniquement via `postTransaction` ; statuts : uniquement via `nextStatus`. Ne jamais contourner.',
          '**Multi-tenant** : chaque requête filtre par `organizationId` ; un identifiant venu du navigateur ne définit jamais le tenant.',
          '**Design tokens uniquement** (`bg-raised`, `text-muted`…) — une couleur Tailwind brute casse le mode sombre.',
          '**Français soigné** dans le produit ; les erreurs disent quoi faire.',
        ] },
      ],
    },
    {
      id: 'parcours',
      title: 'Parcours de lecture recommandé (un après-midi)',
      blocks: [
        { kind: 'p', text: 'Dans l’ordre, pour que chaque fichier éclaire le suivant :' },
        { kind: 'list', ordered: true, items: [
          '`prisma/schema.prisma` — le modèle mental entier en commentaires ;',
          '`server/domain/state.ts` + `duration.ts` — la matière première métier ;',
          '`server/domain/balance.ts` puis `server/services/balances.ts` — le grand livre et son invariant « tout passe par postTransaction » ;',
          '`server/services/leave-requests.ts` — l’orchestrateur de référence (transactions sérialisables, verrou optimiste, notifications idempotentes) ;',
          '`server/acl/engine.ts` — rôles puis surcharges, de bout en bout ;',
          '`server/auth.ts` — sessions opaques hachées, garde du mot de passe ;',
          '`server/domain/calendar-window.ts` + `calendar-access.ts` — pourquoi la fenêtre d’affichage et la visibilité restent des décisions serveur ;',
          '`components/app-shell.tsx` — la coquille et la navigation réorganisable ;',
          '`deploy/vps/install.sh` — lire le déploiement comme une spécification.',
        ] },
      ],
    },
    {
      id: 'sous-systemes',
      title: 'Sous-systèmes qui méritent une lecture attentive',
      blocks: [
        { kind: 'list', items: [
          '**ACL (`server/acl/`)** : rôles GRADE (niveau maximal seul effectif) + APP cumulables, puis surcharges par compte (`UserPermissionOverride`, ALLOW/DENY, refus prioritaire). `getEffectivePermissions` est mis en cache par requête ; `getFresh…` pour les flux sans session longue (ICS).',
          '**Grand livre** : comptes par (personne, type, année), transactions immuables signées, réservation → consommation → restitution. Les tests d’intégration rejouent des cycles SERIALIZABLE réels.',
          '**Sélection quotidienne des messages du jour** : hash FNV-1a stable (même message toute la journée civile, redémarrages compris).',
          '**Vacances scolaires** : catalogue officiel embarqué dans le domaine, jusqu’à la dernière année publiée pour A/B/C et la Corse. `pnpm school-holidays:check` contrôle la fraîcheur contre l’Open Data du ministère ; chaque déploiement synchronise ensuite automatiquement les organisations, sans dépendance réseau au runtime.',
          '**Vue Année (`calendrier/`)** : le serveur calcule l’année civile (douze mois, jours réels, présences par demi-journée via le domaine de présence), détecte les **fenêtres à risque** (absences concentrées × vacances scolaires × couverture minimale — `server/domain/risk-windows.ts`, moteur pur testé) et passe à un composant client la heatmap : un composant client reçoit des **données sérialisables uniquement** — jamais de fonctions en props (les libellés de mois arrivent en `monthTitles`, les URLs en préfixe/suffixe reconstruits côté client).',
          '**SSO** : tout l’état vit dans un cookie HMAC de dix minutes ; `verifyIdToken` est pur et testé avec de vraies clés RSA générées.',
          '**Navigation réorganisable** : `lib/nav-order.ts` (liste d’ids whitelistés) — ajouter un item = l’ajouter à `NAV_ITEM_IDS` et à la construction dans `app-shell.tsx`.',
        ] },
      ],
    },
    {
      id: 'tester',
      title: 'Tester',
      blocks: [
        {
          kind: 'code',
          lang: 'bash',
          code: `pnpm test          # suite complète : domaine + services mockés
pnpm test:e2e      # Playwright — exige E2E_DATABASE_URL explicite
pnpm lint && pnpm typecheck && pnpm build   # portes avant livraison`,
        },
        { kind: 'p', text: 'Captures d’écran de la documentation (`scripts/capture-docs.ts`) : le script crée un compte dédié **sur la base de dev uniquement** (garde `assertDestructiveDevelopmentDatabase`), se connecte au serveur de dev et écrit les pages clés dans `public/screenshots/`. Sur le VPS, le navigateur est Chrome canal système (argument `channel: \'chrome\'`).' },
        { kind: 'callout', tone: 'info', title: 'Doctrine', text: 'Un test de non-régression n’est une preuve que s’il a été **vu échouer** sur le code d’avant (`git checkout HEAD -- fichier`, relancer, restaurer).' },
      ],
    },
    {
      id: 'recette',
      title: 'Ajouter une fonctionnalité (recette)',
      blocks: [
        { kind: 'list', ordered: true, items: [
          'Domaine pur + tests (`server/domain/`, `tests/unit/`).',
          'Service organisateur (transactions, audit, permissions).',
          'Action serveur ou route API (`requirePermission` d’abord).',
          'UI (tokens, états vide/chargement/erreur, accessibilité).',
          'Si nouvelle permission : catalogue `acl/permissions.ts` (elle devient disponible partout : moteur, matrice, surcharges).',
          'Si nouveau réglage d’organisation : colonne explicite ou `settings` JSON structuré (précédent : `settings.celebrations`).',
          'Mettre à jour la documentation concernée (`src/docs/documents/`).',
          'Portes qualité, commit français descriptif, `install.sh` sur le VPS.',
        ] },
      ],
    },
    {
      id: 'deployer',
      title: 'Déployer',
      blocks: [
        { kind: 'p', text: 'Sur le VPS, le dépôt de travail est `~/apps/tempo/repo-work` (détail dans le runbook et la fiche déploiement). Le cycle : commit poussé vers le dépôt distant, pull sur le VPS (checkout propre exigé), puis `deploy/vps/install.sh` — build unique, migrations dev puis prod, health-checks, rollback automatique. Le client Prisma est régénéré à chaque build et doit rester identique à la version committée : l’installateur vérifie et refuse une divergence.' },
      ],
    },
    {
      id: 'pieges',
      title: 'Pièges connus (gagnés à l’usage)',
      blocks: [
        { kind: 'list', items: [
          '`prisma migrate dev` en non-interactif sur le VPS peut refuser : créer le SQL à la main dans `prisma/migrations/<horodatage>_nom/` puis `migrate deploy`.',
          '**Frontière serveur ↔ client** : un composant client ne reçoit jamais de fonction en props (Next refuse : « Functions cannot be passed directly to Client Components… »). Passer des données (`Record`, préfixes de liens) ; le composant construit ses handlers localement.',
          'Le client Prisma est **committé** (`src/generated`) : une divergence fait échouer `install.sh` volontairement.',
          'Playwright : le binaire n’est pas téléchargeable sur le VPS, utiliser le canal Chrome système (`chromium.launch({ channel: \'chrome\' })`).',
          'Les tests du composant LED exigent l’objet `appearance` (optionnel mais typé).',
          '`pkill -f` sur une commande ssh qui contient le motif tue la session elle-même : cibler le nom du processus (`next-server`).',
          '`cp -a public dest/public` quand `dest/public` existe déjà imbrique le dossier (fichiers non servis) : le déploiement purge `prod/public` avant recopie.',
        ] },
      ],
    },
  ],
};
