# Guide de développement — reprendre le projet en main

Pour une développeuse ou un développeur qui découvre le dépôt. Les
conventions fines vivent aussi dans `AGENTS.md` (racine) — ce guide donne
la vue d'ensemble et les gestes du quotidien.

## 1. Ouvrir le chantier (10 minutes)

```bash
git clone https://github.com/M4D135/tempo.git && cd tempo
pnpm install
pnpm db:start        # PostgreSQL embarqué 127.0.0.1:54330 (./.devdb)
pnpm db:migrate      # appliquer les migrations versionnées, sans reset
pnpm db:seed         # fixtures fictives NovaTech
pnpm dev             # http://localhost:3000
```

<a id="regles-de-migration"></a>

### Règles de migration

`pnpm db:migrate` et le démarrage `pnpm setup` appliquent les migrations
versionnées avec `prisma migrate deploy`. Le wrapper de développement exige
une cible locale de développement et refuse le staging et la production.
Il ne propose plus de réinitialisation en cas d'écart avec le schéma Prisma.
Écrire les migrations SQL additives dans `prisma/migrations/<TS>_nom/` ; ne
jamais modifier une migration déjà appliquée.

Dans la configuration Prisma de ce dépôt, `migrate reset`, `migrate dev`
et `db push` exigent tous :

- `TEMPO_ENV=dev` explicite ;
- une URL PostgreSQL sur `127.0.0.1`, `localhost` ou `::1` ;
- un nom de base en lettres minuscules, chiffres et tirets bas, commençant
  par une lettre et finissant par `_test`.

Les bases `tempo`, `tempo_dev`, `tempo_staging` et `tempo_prod` sont donc
refusées pour ces trois commandes, même avec `--force` ou `--force-reset`.
Le remplacement par `--url` est refusé : définir la cible dans `DATABASE_URL`.
Seuls les paramètres d'URL `schema`, `connection_limit`, `connect_timeout`,
`pool_timeout`, `sslmode`, `pgbouncer`, `statement_cache_size` et
`socket_timeout` sont autorisés ; les paramètres qui changent la cible
(`host`, `dbname`, `socket`, etc.) sont refusés avant connexion.

L'aide, la génération du client et la validation du schéma, ainsi que `migrate deploy`,
`migrate status` et `migrate diff`, conservent leur fonctionnement. Les scripts
de déploiement du VPS gardent leurs propres contrôles. Cette garde s'applique
au chargement du `prisma.config.ts` du dépôt : elle ne remplace pas les droits
PostgreSQL et ne couvre pas un autre fichier de configuration ou un client SQL.

Comptes du seed : `admin@ / manager@ / collaborateur@ / auditeur@tempo.local`,
mot de passe `DEV_SEED_PASSWORD` (défaut `tempo-dev`). Le seed passe par les
vrais services : s'il casse, le moteur a régressé — corriger le moteur.

## 2. Carte du code

```
src/
├── app/(public)/        # vitrine, connexion (+ SSO), demande de compte
├── app/(app)/           # l'application authentifiée (layout = coquille)
│   ├── accueil/         # dashboard personnel (LED, anniversaires, saisons)
│   ├── pilotage/        # centre de contrôle managers (+ graphiques SVG)
│   ├── mes-equipes/     # responsabilités d'équipe, cessions
│   ├── calendrier/      # 6 vues dont « Année », vacances scolaires, anniversaires
│   │   ├── year-view.tsx + year-heatmap.tsx   # vue Année : heatmap + préfs
│   │   └── fullscreen-toggle.tsx              # plein écran + impression PDF
│   ├── messagerie/      # module optionnel (toggle org)
│   └── admin/           # toutes les surfaces d'administration
├── app/api/v1/          # API REST problem+json
├── app/api/auth/oidc/   # SSO : start + callback
├── server/domain/       # MOTEUR PUR : zéro I/O, zéro Prisma, testé seul
├── server/services/     # orchestration + transactions (+ tests mockés)
├── server/acl/          # moteur de permissions (rôles + surcharges)
├── server/oidc.ts       # fédération OIDC sans dépendance
├── components/          # design system (ui.tsx) + coquille + surfaces admin
└── lib/                 # dates civiles, préférences, ordre de navigation…
```

Règles d'or (non négociables, vérifiées en relecture) :

1. **Toute règle métier naît dans `server/domain/`** avec ses tests purs.
   Les services orchestrent ; l'UI n'autorise rien.
2. **Dates civiles = chaînes `YYYY-MM-DD`** (`lib/dates`), jamais `Date`
   nue sur un objet métier.
3. **Soldes** : uniquement via `postTransaction` ; statuts : uniquement via
   `nextStatus`. Ne jamais contourner.
4. **Multi-tenant** : chaque requête filtre par `organizationId` ; un
   identifiant venu du navigateur ne définit jamais le tenant.
5. **Design tokens uniquement** (`bg-raised`, `text-muted`…) — une couleur
   Tailwind brute casse le mode sombre.
6. **Français soigné** dans le produit ; les erreurs disent quoi faire.

## 3. Parcours de lecture recommandé (un après-midi)

Dans l'ordre, pour qu chaque fichier éclaire le suivant :

1. `prisma/schema.prisma` — le modèle mental entier en commentaires ;
2. `server/domain/state.ts` + `duration.ts` — la matière première métier ;
3. `server/domain/balance.ts` puis `server/services/balances.ts` — le grand
   livre et son invariant « tout passe par postTransaction » ;
4. `server/services/leave-requests.ts` — l'orchestrateur de référence
   (transactions sérialisables, verrou optimiste, notifications idempotentes) ;
5. `server/acl/engine.ts` — rôles puis surcharges, de bout en bout ;
6. `server/auth.ts` — sessions opaques hachées, garde du mot de passe ;
7. `server/domain/calendar-window.ts` + `calendar-access.ts` — pourquoi la
   fenêtre d'affichage et la visibilité restent des décisions serveur ;
8. `components/app-shell.tsx` — la coquille et la navigation réorganisable ;
9. `deploy/vps/install.sh` — lire le déploiement comme une spécification.

## 4. Les sous-systèmes qui méritent une lecture attentive

- **ACL (`server/acl/`)** : rôles GRADE (niveau maximal seul effectif) +
  APP cumulables, puis surcharges par compte (`UserPermissionOverride`,
  ALLOW/DENY, refus prioritaire). `getEffectivePermissions` est mis en cache
  par requête ; `getFresh…` pour les flux sans session longue (ICS).
- **Grand livre** : comptes par (personne, type, année), transactions
  immuables signées, réservation → consommation → restitution. Les tests
  d'intégration rejouent des cycles SERIALIZABLE réels.
- **Sélection quotidienne des MOTD** : hash FNV-1a stable (même message
  toute la journée civile, redémarrages compris).
- **Vacances scolaires** : catalogue officiel embarqué dans le domaine
  (2025-2028 pour A/B/C, 2025-2027 pour la Corse) — une mise à jour =
  contrôler `pnpm school-holidays:check`, puis éditer le domaine. Le déploiement
  synchronise automatiquement toutes les organisations via
  `pnpm school-holidays:sync`. Le contrôle interroge uniquement l'Open Data du
  ministère ; l'application reste autonome en production.
- **Vue Année (`calendrier/`)** : le serveur calcule l'année civile (layout
  de 12 mois, jours réels, présences par demi-journée via le domaine de
  présence), détecte les **fenêtres à risque** (absences concentrées ×
  vacances scolaires × couverture minimale — `server/domain/risk-windows.ts`,
  moteur pur testé) et passe à un composant client la heatmap : un composant
  client reçoit des **données sérialisables uniquement** — jamais de
  fonctions en props (les libellés de mois arrivent en `monthTitles`, les
  URLs en préfixe/suffixe reconstruits côté client).
- **SSO** : tout l'état vit dans un cookie HMAC de 10 minutes ;
  `verifyIdToken` est pur et testé avec de vraies clés RSA générées.
- **Navigation réorganisable** : `lib/nav-order.ts` (CSV d'ids
  whitelistés) — ajouter un item = l'ajouter à `NAV_ITEM_IDS` et à la
  construction dans `app-shell.tsx`.

## 5. Tester

```bash
pnpm test          # 500+ tests unitaires (domaine + services mockés)
pnpm test:e2e      # Playwright — exige E2E_DATABASE_URL explicite
pnpm lint && pnpm typecheck && pnpm build         # portes avant livraison
```

Captures d'écran de la documentation (voir `scripts/capture-docs.ts`) :
le script crée un compte `capture.admin@tempo.local` **sur la base de dev
uniquement** (garde `assertDestructiveDevelopmentDatabase`), se connecte au
serveur de dev et écrit les pages clés dans `public/screenshots/`. Sur le
VPS, le navigateur est Chrome canal système (argument `channel: 'chrome'`).

Doctrine : un test de non-régression n'est une preuve que s'il a été VU
échouer sur le code d'avant (`git checkout HEAD -- fichier`, relancer,
restaurer).

## 6. Ajouter une fonctionnalité (recette)

1. Domaine pur + tests (`server/domain/`, `tests/unit/`).
2. Service organisateur (transactions, audit, permissions).
3. Action serveur ou route API (`requirePermission` d'abord).
4. UI (tokens, états vide/chargement/erreur, accessibilité).
5. Si nouvelle permission : catalogue `acl/permissions.ts` (elle devient
   dispo partout : moteur, matrice, surcharges).
6. Si nouveau réglage org : colonne explicite ou `settings` JSON structuré
   (précédent : `settings.celebrations`).
7. Docs : le centre de documentation lit les documents typés de
   `src/docs/documents/` ; mettre aussi à jour le guide mainteneur de `docs/`
   concerné et le tableau de `nouveautes-2026.md`. Aucun Markdown sous
   `public/`, servi sans connexion (voir `docs/README.md`).
8. Portes qualité, commit français descriptif, `install.sh` sur le VPS.

## 7. Déployer (VPS amiga)

Le dépôt de travail est `~/apps/tempo/repo-work` (voir `maintenance.md`).
Workflow éprouvé à deux machines : miroir local + `rsync` **sans jamais
écraser `src/generated`** — depuis `src/` l'exclusion se nomme `generated`
(`rsync -az --exclude 'generated' src/ …`), jamais `src/generated`.
Toujours `npx prisma generate` sur le VPS après sync (le client committé ne
prouve rien tant qu'il n'est pas régénéré localement), portes qualité sur le
VPS, commit sur place, `deploy/vps/install.sh` (build unique, migrations dev
puis prod, health-checks, rollback auto).

## 8. Pièges connus (gagnés à l'usage)

- Créer le SQL additif à la main dans `prisma/migrations/<TS>_nom/`, puis
  l'appliquer avec `migrate deploy` ; voir les règles ci-dessous.
- **Frontière serveur ↔ client** : un composant client ne reçoit jamais de
  fonction en props (Next refuse : « Functions cannot be passed directly to
  Client Components… »). Passer des données (`Record`, préfixes de liens) ;
  le composant construit ses handlers localement.
- Le client Prisma est **committé** (`src/generated`) : une divergence
  fait échouer `install.sh` volontairement.
- Playwright : le binaire n'est pas téléchargeable sur le VPS, utiliser le
  canal Chrome système (`chromium.launch({ channel: 'chrome' })`).
- Les tests du composant LED exigent l'objet `appearance` (optionnel mais
  typé) — les fixtures historiques ont été complétées en conséquence.
- `pkill -f` sur une commande ssh qui contient le motif tue la session
  elle-même : cibler le nom du processus (`next-server`).
