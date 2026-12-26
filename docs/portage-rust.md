# Portage de Tempo en Rust

La référence de départ est `07afb3b`. La branche permet de faire fonctionner
le moteur de congés en Rust dans les parcours existants. L’application complète
utilise encore Next.js, TypeScript, Prisma et PostgreSQL.

## Compiler et vérifier

À la racine du dépôt, avec Rust 1.96.1, Node 22 ou 24 et pnpm 11.10.

```sh
rustup target add wasm32-unknown-unknown
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --check
pnpm install --frozen-lockfile
pnpm rust:build
pnpm test tests/unit/duration.test.ts tests/unit/balance.test.ts tests/unit/workflow.test.ts tests/unit/coverage.test.ts
pnpm typecheck
pnpm lint
pnpm build
```

`cargo test` utilise le code Rust natif, sans serveur ni base. Le serveur
appelle ces mêmes fonctions via WebAssembly. `pnpm dev`, `pnpm build`,
`pnpm db:seed`, `pnpm test`, `pnpm test:watch` et `pnpm test:e2e` recompilent
le module au démarrage. Si le
code Rust change pendant le développement, relancer la commande. Avant un
appel direct à `tsx` ou à `vitest`, exécuter `pnpm rust:build`.

Le module produit dans `src/generated/tempo.wasm` est local et reproductible
depuis le code source et `Cargo.lock`. Son absence fait échouer le chargement.
Le serveur doit être lancé à la racine de l’application. Le Dockerfile Linux
construit le module dans une étape dédiée. Une construction hors conteneur,
y compris avec les scripts VPS, nécessite aussi la chaîne Rust et la cible
WebAssembly sur la machine de construction.

## Limites de ce lot

Le code métier natif vit dans [rust/](../rust/). Les modules de
[src/server/domain/](../src/server/domain/) conservent leurs signatures,
leurs classes d’erreurs et leurs formats de retour. Le pont
[tempo.ts](../src/server/tempo.ts) fait un appel synchrone en mémoire.
Les calculs fonctionnent sans réseau, sans accès à PostgreSQL et sans
horloge implicite. Aucune donnée n’est envoyée à un service de calcul.

| Domaine | Code exécuté en Rust |
| --- | --- |
| Durées et calendrier | Demi-journées, horaires partiels, jours fériés, catalogue et synchronisation des 13 zones françaises |
| Soldes | Signe, granularité, cumul du grand livre, disponibilité, projection, acquisition mensuelle et rattrapage, clôture, report, expiration, remboursement de dette |
| Ajustements et droits | Normalisation des demandes et décisions, refus des doubles crédits, fractionnement et report maladie |
| Demandes | Transitions, annulation, raccourcissement, départ, approbation directe et durée des blocs consécutifs |
| Aide au planning | Dates alternatives, chevauchements, disponibilité et confirmation des relais |
| Validations et couverture | Chaîne des approbateurs, délégations, seuils par demi-journée, compétences, périodes sensibles et regroupement des alertes |

La variante générique de fusion qui accepte une fonction JavaScript de
l’appelant reste en TypeScript. Les règles de validité des compétences
utilisées par le navigateur et les autres écrans ont toujours leur propre
implémentation. Les tests historiques de Tempo restent en place.

## Suite du portage

1. Terminer les règles partagées avec le navigateur, les périodes comptables,
   le pointage, les cycles, le planning et les échanges de poste.
2. Porter les services et l’accès PostgreSQL en conservant les migrations SQL,
   la portée par organisation, les transactions, les écritures immuables,
   les verrous de version, l’audit et les notifications idempotentes.
3. Remplacer les routes, les tâches planifiées et l’identité. Vérifier les
   permissions, les contrats d’API, les exports et le SSO sur des données de test.
4. Porter l’interface et la livraison, puis retirer le pont, Node et Prisma
   après comparaison des parcours de bout en bout avec la référence.

Aucune modification de schéma n’est nécessaire pour ce lot. Pour revenir
à l’application de référence, utiliser la révision de départ et ses dépendances.
