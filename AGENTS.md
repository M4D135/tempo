<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->


# Conventions Tempo — pour développeurs et agents

## Architecture (à respecter)

- **`src/server/domain/`** : moteur métier PUR (aucune I/O, aucun import Prisma).
  Toute nouvelle règle métier commence ici, avec ses tests dans `tests/unit/`.
- **`src/server/services/`** : orchestration + transactions. Toute mutation de solde
  passe par `postTransaction` (validation de signe/granularité) ; tout changement de
  statut de demande passe par `nextStatus` (machine à états). Ne jamais contourner.
- **Autorisation côté serveur uniquement** : pages → `requirePageUser` (redirige),
  actions/API → `requireUser` puis permissions ACL (`requirePermission`, etc.), accès aux demandes →
  `canViewRequest`. L'UI ne fait que masquer, jamais protéger.
- **Dates civiles = chaînes `YYYY-MM-DD`** (`src/lib/dates.ts`). Interdit de convertir
  une date de congé en `Date` sans passer par ces helpers.
- **Design system** : classes tokens uniquement (`bg-raised`, `text-muted`,
  `rounded-control`, `border-line`…) — jamais de couleur Tailwind standard
  (`bg-gray-100`) : elles cassent le mode sombre. Composants dans `src/components/ui.tsx`.
- Texte produit en français soigné ; erreurs qui expliquent quoi faire.

## Commandes

```bash
pnpm db:start | db:migrate | db:seed        # dev DB embarquée (port 54330)
pnpm dev                                     # serveur de dev
pnpm test | test:e2e | lint | typecheck | build
```

## Attentes

- `pnpm test && pnpm lint && pnpm typecheck && pnpm build` verts avant de livrer.
- Le seed (`prisma/seed.ts`) passe par les vrais services — s'il casse, le moteur
  a régressé : corriger le moteur, pas le seed.
- Toute action significative écrit un `AuditEvent` ; toute notification passe par
  `notify` avec `sourceKey` d'idempotence.
- Ne jamais logger mot de passe, token ou motif privé (redaction pino en place).
- Migrations : `pnpm exec prisma migrate dev --name <nom>` uniquement avec
  `TEMPO_ENV=dev` et une `DATABASE_URL` PostgreSQL loopback vers une base jetable
  suffixée `_test`. Appliquer les migrations versionnées avec `pnpm db:deploy` ;
  ne jamais éditer une migration déjà appliquée en production.
- Pas de bouton sans fonction réelle, pas d'état de chargement/vide/erreur manquant.
- **Invariant de sécurité multi-tenant.** `User.organizationId` est la frontière
  d'isolation : toute lecture, mutation, relation reçue du client, export et tâche
  planifiée doit être borné à l'organisation de l'acteur. Un identifiant fourni par
  le navigateur ne définit jamais le tenant. `isSuperAdmin` contourne les permissions
  ACL, jamais les gardes d'organisation des données métier.
- Aucun parcours d’essai, de vente ou de facturation n’est exposé. Les champs et la
  migration commerciaux historiques restent dormants jusqu’à une future refonte dédiée.
