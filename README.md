# Tempo

## Portage en Rust

Sur cette branche, les services de congés appellent le [moteur Rust](rust/lib.rs).
Les pages, les transactions PostgreSQL et les contrôles d’accès restent dans
l’application existante. Voir le [périmètre du portage](docs/portage-rust.md).

## Rôle et état — 8 septembre 2026

Tempo est l’application de gestion des congés et des présences de l’équipe. Production, développement et staging sont actifs sur le VPS au relevé du 8 septembre 2026. Les instructions de démarrage rapide ci-dessous visent une base de développement locale ; la production dispose de ses propres données, migrations et sauvegardes.

Dépôt : [tempo](https://github.com/M4D135/tempo).

**Installer sur une VM Linux :** [un fichier, un menu, trois étapes](docs/deployment/linux/INSTALLATION.md).

**Déployer par services** avec [Kubernetes ou Docker Compose](deploy/services/README.md), sur une plateforme qui fournit le frontal HTTPS et le stockage. [Guide PDF](docs/deployment/services/Tempo-guide-administration.pdf) · [Recette Linux](docs/deployment/services/RECETTE-LINUX.md) · [Livraison des services](https://github.com/M4D135/tempo/releases/tag/services-20261215). Sur Proxmox VE, commencer par la page 10 du guide.

**Le temps de l’équipe, lisible en un coup d’œil.**

Tempo est une plateforme française de gestion des congés et des présences :
demandes posées en une minute, matin et après-midi visibles séparément,
soldes tenus par un grand livre comptable et validations éclairées par l’impact
réel sur chaque équipe. Elle est pensée pour rester claire, chaleureuse et utile
du collaborateur à l’administrateur.

## Fonctionnalités

- **Poser un congé** en cinq étapes guidées : type (avec solde et règles visibles),
  dates avec calcul en direct (demi-journées, fériés, rythme de travail, franchissement
  d'année), impact équipe simulé, détails (relais, passation), récapitulatif.
- **Soldes exacts** : comptes par type et par année, transactions immuables
  (allocation, réservation, consommation, restitution, ajustement justifié).
- **Workflow de validation** : manager direct (jamais soi-même), étape n+2 au-delà
  d'un seuil, délégations tracées, verrouillage optimiste contre les décisions
  concurrentes, boîte de validation avec couverture d'équipe avant décision.
- **Cycle complet** : brouillon, soumission, modification demandée, rejet motivé,
  annulation d'une demande approuvée avec restitution du solde, chronologie détaillée.
- **Un calendrier, plusieurs lectures** : planning, semaine, mois et agenda,
  matin/après-midi, filtres par équipe mémorisés, détail quotidien, sélection directe
  des cases pour poser une absence, couleurs et avatars personnels.
- **Rythme collectif** : équipes principales et secondaires datées, anniversaires
  opt-in, jours fériés français, saisons, périodes sensibles et confidentialité des
  types masqués.
- **Repères de repos** : indicateurs factuels et explicables fondés sur les jours
  réellement travaillés, les repos approuvés et les fenêtres glissantes, sans
  diagnostic médical ni classement des personnes.
- **Couverture IT** : minimum de présents par équipe (avertir/bloquer), compétences
  critiques (« la dernière personne référente PostgreSQL »), périodes sensibles.
- **Administration complète** : utilisateurs (création, rôles, désactivation sans perte
  d'historique, mot de passe provisoire choisi), demandes de compte publiques à
  valider, types & politiques éditables, ajustements de solde au grand livre, équipes,
  rattachements secondaires, compétences, périodes sensibles, jours fériés
  (générateur France), journal d'audit filtrable.
- **Isolation multi-organisation** : chaque donnée métier reste bornée à
  `organizationId`. Une identité appartient encore à un seul espace.
- **Reprise initiale réservée à l’exploitation** : aucun chargement de données
  métier n’est exposé dans l’application.
- **Exports** CSV (demandes, soldes, audit) et ICS, sécurisés et journalisés.
- **Avatars** : bibliothèque intégrée par thèmes (trombines, trolls & créatures,
  bestiaire, geek…) + import d'image.
- **Pilotage dédié** : centre de contrôle des chefs/managers — pré-validations,
  présence à 14 jours, couverture par équipe, frise des absences, raccourcis
  d'administration filtrés par droits effectifs.
- **ACL façon Active Directory** : rôles + surcharges ALLOW/DENY par compte ;
  responsabilités d'équipe négociées (prises d'orphelines, cessions acceptées).
- **Vacances scolaires** françaises (zones A/B/C/Corse, catalogue officiel
  embarqué) affichées en repère sur les calendriers.
- **Bandeau LED personnalisable** par équipe (couleurs, police, corps, hauteur)
  avec prévisualisation, anniversaires célébrés et décors saisonniers —
  testables dans le laboratoire d'ambiances.
- **SSO OIDC générique** (Entra ID, Google, Keycloak…) : PKCE, jetons vérifiés,
  mot de passe local en secours.
- Mode sombre complet, responsive mobile (barre inférieure + bouton central),
  palette de commandes ⌘K, accessibilité clavier/lecteur d'écran, notifications
  internes idempotentes, API REST `/api/v1` (problem+json).

## Prérequis

- Rust stable avec Cargo (édition 2024) et la cible `wasm32-unknown-unknown`.
- Node.js ≥ 22, pnpm ≥ 10.
- Rien d'autre en dev : PostgreSQL est embarqué (`pnpm db:start`, port 54330).

## Démarrage rapide

```bash
rustup target add wasm32-unknown-unknown
pnpm install
pnpm db:start        # Postgres embarqué (./.devdb)
pnpm db:migrate      # appliquer les migrations versionnées, sans reset
pnpm db:seed         # fixtures de développement NovaTech
pnpm dev             # http://localhost:3000
```

Ou en une commande : `pnpm setup` puis `pnpm dev`.

`db:migrate` utilise `prisma migrate deploy` sur une cible de développement
locale. Les commandes directes `prisma migrate reset`, `prisma migrate dev`
et `prisma db push` exigent `TEMPO_ENV=dev` explicite et une base locale
nommée `*_test` ; `tempo` et `tempo_dev` sont protégées contre ces commandes.
Voir les [règles de migration](docs/guide-developpement.md#regles-de-migration).

### Comptes de développement local

Mot de passe : valeur de `DEV_SEED_PASSWORD` (défaut : `tempo-dev`).

| Compte | Rôle |
|---|---|
| `admin@tempo.local` | Administratrice (Claire Fontaine) |
| `manager@tempo.local` | Manager Plateforme (Karim Benali) |
| `collaborateur@tempo.local` | Collaboratrice (Léa Robin) |
| `auditeur@tempo.local` | Auditeur lecture seule (Marc Ferrand) |

## Variables d'environnement

Voir `.env.example`. Essentielles : `DATABASE_URL`, `APP_BASE_URL`,
`TEMPO_ENV` (`dev` ou `prod`), `UPLOADS_DIR`, `PORT`. Les sessions sont des
jetons opaques hachés en base : aucun secret de signature n'est requis.
Le seed et le reset refusent toute base de production ou hôte non local.

## Qualité

```bash
pnpm test            # suite Vitest métier, sécurité et intégration
E2E_DATABASE_URL="postgresql://tempo:tempo@127.0.0.1:54330/tempo" \
  pnpm test:e2e      # 10 parcours Playwright (desktop + mobile)
pnpm lint
pnpm typecheck
pnpm build           # build de production (sortie standalone)

# tests d'intégration : cycles réservation/consommation sur une vraie base
DATABASE_URL="postgresql://tempo:tempo@127.0.0.1:54330/tempo" npx vitest run tests/integration
```

Le seed passe par les vrais services (soumission, décisions, délégation) : c'est
aussi un test de bout en bout du moteur.
Playwright exige volontairement `E2E_DATABASE_URL` : aucune base implicite ne
peut être réinitialisée si plusieurs copies du dépôt tournent en parallèle.

Les captures produit de la page d'accueil publique se régénèrent avec le serveur
local et une base contenant uniquement des données fictives :

```bash
CAPTURE_FIRST_NAME=David node scripts/capture-screens.mjs http://localhost:3105
```

Le script refuse toute URL non locale. Les six images 16:9 atterrissent dans
`public/screenshots/` (accueil, calendrier et impact, en clair + sombre) et sont
importées par `src/app/(public)/page.tsx`, qui bascule d'une variante à l'autre
selon le thème.

## Documentation

Le dossier complet — guide utilisateurs, guide d'administration, architecture,
règles métier, sécurité, audit et runbook — vit dans `docs/` et est servi dans
l'application (Administration → Documentation). Sommaire : `docs/README.md`.

- `docs/guide-utilisateurs.md` — premiers pas, congés, calendrier, messagerie
- `docs/guide-administration.md` — rôles, surcharges individuelles, équipes, modules, LED, SSO
- `docs/architecture.md` — couches, flux d'une demande, concurrence, choix assumés
- `docs/business-rules.md` — calculs, grand livre, workflow, couverture, confidentialité
- `docs/security.md` + `docs/audit-securite-2026-08.md` — menaces, contrôles, audit
- `docs/maintenance.md` + `docs/deployment.md` — runbook VPS : déploiement, sauvegardes, incidents
- `AGENTS.md` — conventions pour développeurs et agents

## Limites connues

- Une politique active par type d'absence (pas d'affectation par équipe/site).
- Pas de pièces jointes aux demandes, pas d'astreintes, pas d'acquisition mensuelle
  automatique (allocation annuelle + ajustements).
- Auth locale + SSO OIDC générique (activé par variables d'environnement, voir le guide d'administration).
- Notifications internes uniquement (pas d'email sortant en v1).
- Rate limiting en mémoire (mono-processus).
- Une identité appartient encore à un seul espace et l’adresse email est unique
  globalement. Le vrai multicompte demandera la séparation `Account` +
  `OrganizationMembership`.
- Aucun parcours d’essai, de vente ou de facturation n’est exposé pour le moment.
- Tempo applique des règles configurables et ne constitue pas un avis juridique.
