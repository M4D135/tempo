# 06 — delegations-ui

**Statut** : Livré (2026-07-28)
**Priorité** : P1  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Les approbations de congés peuvent être déléguées par un manager à un pair ou à son supérieur hiérarchique. Aucun écran n’existe actuellement pour créer, visualiser ou révoquer ces délégations, ce qui empêche les managers de préparer leurs absences ou de gérer les périodes de surcharge. La spécification décrit la mise en place d’une UI manager ainsi que les services associés.

## 2. Objectifs (et non-objectifs)

**Objectifs**  
- Permettre à un manager de créer, visualiser et révoquer des délégations.  
- Garantir la détermination unique de l’ordre des approbateurs lorsqu’une délégation est active.  
- Notifier le délégué à la création et à la révocation.  
- Enregistrer chaque création ou révocation dans `AuditEvent`.  
- Conserver la logique de résolution temporelle pure déjà implémentée dans `workflow.ts`.

**Non‑objectifs**  
- Gestion des délégations hors du périmètre approbation (ex. délégation de notifications).  
- Historisation détaillée des changements de délégation au-delà de l’audit (pas de versioning).  
- Modification du modèle de décision de workflow autre que la limitation de récursion.

## 3. État actuel du code
- Modèle Prisma `Delegation` présent avec les champs `delegatorId`, `delegateId`, `startsAt`, `endsAt`, `active`.  
- Fonction `applyDelegation` dans `src/server/domain/workflow.ts` résout une délégation active au moment de l’appel.  
- Interface `ActiveDelegation` déjà définie, résolution temporelle effectuée à chaque appel.  
- Aucun endpoint UI ni action serveur pour créer ou révoquer une délégation.  
- ACL existante mais aucune permission spécifique `delegation.manage.self`.  
- Notification disponible via `notify()` et `Message.send`, mais non utilisée pour les délégations.

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| **UI manager sous `/delegations`** | Centralise la gestion des délégations, cohérence avec les autres écrans d’administration. | Utiliser un modal depuis la page des demandes – complexité UI accrue. |
| **Ajout du champ `reason String?` à `Delegation`** | Permet de saisir un motif sans impacter la logique existante. | Ne pas stocker le motif – perte d’information utile pour l’audit. |
| **Limitation de la récursion à 1 niveau** | Évite les boucles infinies et simplifie le calcul d’ordre. | Autoriser plusieurs niveaux – risque de cycles et de complexité de déterminisme. |
| **Ordre déterministe basé sur `sequence` du `ApprovalStep`** | Conserve la logique déjà utilisée pour les étapes d’approbation. | Recalculer un nouvel ordre à chaque résolution – non idempotent. |
| **Idempotence via contrainte unique `(delegatorId, delegateId, startsAt, endsAt)`** | Empêche la création de doublons accidentels. | Aucun contrôle – création multiple possible. |
| **Révocation via mise à jour `active = false`** | Simple, conserves les historiques, compatible avec la résolution temporelle. | Suppression physique – perte d’historique. |
| **Notification via `notify()`** | Utilise le service déjà présent, idempotent grâce à `sourceKey`. | Envoi d’email direct – duplication de logique. |
| **Permission `delegation.manage.self`** | Restreint la délégation aux propres approbations du manager. | Utiliser `ADMIN` uniquement – trop permissif. |

## 5. Modèle de données (changements Prisma)

```prisma
model Delegation {
  id           Int      @id @default(autoincrement())
  delegatorId  Int
  delegateId   Int
  startsAt     DateTime
  endsAt       DateTime
  active       Boolean  @default(true)
  reason       String?  // motif optionnel
  createdAt    DateTime @default(now())
  updatedAt    DateTime @updatedAt

  @@unique([delegatorId, delegateId, startsAt, endsAt])
}
```

- Ajout du champ `reason` (motif) optionnel.  
- Ajout de `createdAt` / `updatedAt` pour traçabilité.  
- Contrainte unique pour garantir l’idempotence de la création.

## 6. Règles métier détaillées

1. **Création**  
   - Le `delegatorId` doit correspondre à l’utilisateur connecté (`actorId`).  
   - Le `delegateId` doit appartenir à la même organisation et être `status = ACTIVE`.  
   - Interdiction de déléguer vers soi‑même ou vers un subordonné (`User.managerId = delegatorId`).  
   - La période `[startsAt, endsAt]` doit être cohérente (`startsAt <= endsAt`).  
   - Si une délégation existante avec les mêmes clés est déjà active, la création est ignorée (idempotence).  
   - Enregistrement d’un `AuditEvent` : `action = 'delegation.create'`, `subjectType = 'Delegation'`, `subjectId = <newId>`, `actorId = actorId`, `data = {reason, startsAt, endsAt}`.  
   - Envoi d’une notification `type = 'delegation.assigned'` au `delegateId` (sourceKey = `delegation:{newId}`).

2. **Révocation**  
   - Seul le `delegatorId` ou un `ADMIN` peut révoquer.  
   - La mise à jour `active = false` est idempotente ; si déjà `false`, aucune modification.  
   - `AuditEvent` : `action = 'delegation.revoke'`, `subjectId = <delegationId>`, `data = {revokedAt}`.  
   - Notification `type = 'delegation.revoked'` au `delegateId`.

3. **Résolution lors de l’approbation** (`applyDelegation`)  
   - Recherche d’une `ActiveDelegation` où `delegatorId = approverId`, `active = true`, `startsAt <= now <= endsAt`.  
   - Si trouvée, le `delegateId` devient l’approbateur effectif (`delegatedFromUserId = approverId`).  
   - Limite de récursion : si le `delegateId` possède à son tour une délégation active, celle‑ci n’est **pas** prise en compte (max 1 niveau).  
   - En cas de chevauchement de plusieurs délégations, la première trouvée par ordre `startsAt ASC, delegateId ASC` est retenue (déterminisme).

4. **Expiration automatique**  
   - La fonction `applyDelegation` ignore les délégations où `now > endsAt`.  
   - Un job quotidien (`delegations/expire`) désactive (`active = false`) les délégations expirées pour réduire le volume de recherche (optionnel, voir §9).

5. **Visibilité**  
   - Un manager voit toutes ses délégations où `delegatorId = userId`, triées par `startsAt`.  
   - Les délégations où `delegateId = userId` sont visibles en lecture seule (section UI).

## 7. Interface utilisateur

- **Page `/delegations`** (React, Server Components)  
  - Tableau listant les délégations actives et futures du manager. Colonnes : délégué, période, motif, statut (Active/Expirée), actions (Révoquer).  
  - Bouton **« Créer une délégation »** ouvrant un formulaire modal.  
- **Formulaire de création**  
  - Sélecteur de l’utilisateur (`delegateId`) limité aux collègues actifs du même manager (exclure subordonnés).  
  - Champs `startsAt` et `endsAt` (type `date`).  
  - Champ texte `reason` (optionnel).  
  - Validation côté client + serveur.  
- **Confirmation** après création avec message de succès et bouton vers la liste.  
- **Notification** visuelle (toast) après création ou révocation.  

## 8. API / Server actions

```ts
// src/app/(app)/delegations/actions.ts
export async function createDelegation(
  delegatorId: number,
  delegateId: number,
  startsAt: string, // ISO YYYY-MM-DD
  endsAt: string,
  reason?: string
): Promise<{ success: boolean; delegationId?: number; error?: string }> { /* … */ }

export async function revokeDelegation(
  delegationId: number,
  actorId: number
): Promise<{ success: boolean; error?: string }> { /* … */ }

export async function listDelegations(
  delegatorId: number
): Promise<Delegation[]> { /* … */ }
```

- Chaque action commence par un appel à `acl.checkPermission(actorId, 'delegation.manage.self')`.  
- Utilise Prisma transaction (`tx`) pour créer/revoker et écrire l’`AuditEvent` atomiquement.  
- `createDelegation` utilise `upsert` avec la contrainte unique pour garantir l’idempotence.  
- `revokeDelegation` effectue un `UPDATE` conditionnel `WHERE id = :id AND active = true`.  

## 9. Job / batch / cron (si applicable)

- **`delegations/expire`** (script `scripts/delegations-expire.ts`) exécuté quotidiennement.  
  - Sélectionne toutes les délégations où `active = true AND endsAt < now()`.  
  - Met à jour `active = false`.  
  - Idempotence assurée par la condition `active = true`.  
  - Émet un `AuditEvent` : `action = 'delegation.expire'` pour chaque ligne mise à jour.

## 10. Sécurité et ACL

- Permission ajoutée dans `src/server/acl/permissions.ts` :

```ts
export const Permissions = {
  DELEGATION_MANAGE_SELF: 'delegation.manage.self',
  // …
};
```

- Profil `MANAGER` reçoit cette permission ; `ADMIN` possède toutes les permissions.  
- Vérification dans chaque service (`delegations.ts`) via `aclEngine.check(actorId, Permissions.DELEGATION_MANAGE_SELF)`.  
- Le champ `delegateId` est vérifié pour `status = ACTIVE` et `managerId !== delegatorId` (pas de subordonné).  
- Aucun `passwordHash` n’est exposé ; le `SafeUser` type est utilisé dans les réponses UI.

## 11. Idempotence et reprise sur échec

- **Création** : `upsert` basé sur la contrainte unique `(delegatorId, delegateId, startsAt, endsAt)`. Si la délégation existe déjà, la fonction renvoie l’identifiant existant sans créer de doublon.  
- **Révocation** : `UPDATE ... SET active = false WHERE id = :id AND active = true`. Si déjà `false`, l’opération est un no‑op.  
- **Job d’expiration** : condition `active = true` garantit qu’une exécution répétée ne désactive pas deux fois la même ligne.  
- En cas d’erreur de transaction, Prisma rollback assure la cohérence.

## 12. Tests

- **Unitaires (`vitest`)**  
  - `delegations.service.test.ts` : validation des règles (self‑delegation, subordonné, période).  
  - Test d’idempotence de `createDelegation` et `revokeDelegation`.  
  - Mock de `aclEngine` et `notify`.  

- **Intégration**  
  - Test de la transaction incluant `AuditEvent` et `Notification`.  

- **E2E (`playwright`)**  
  - Scénario : manager crée une délégation, vérifie la présence dans la liste, révoque, s’assure de la disparition.  
  - Vérification de la notification affichée dans l’interface du délégué.  

- **Benchmark** (`scripts/benchmark.ts`)  
  - Mesure du temps de création et de listage avec 10 000 délégations simulées.  

## 13. Migration de données

```bash
# 1. Générer la migration Prisma
pnpm prisma migrate dev --name add_delegation_reason

# 2. Backfill (aucune donnée existante, le champ reste NULL)
```

- Aucun script de transformation nécessaire car le nouveau champ `reason` est nullable.

## 14. Risques et mitigations

| Risque | Impact | Mitigation |
|--------|--------|------------|
| **Cycle de délégation** (A délègue à B, B à A) | Blocage de la résolution | Limitation à 1 niveau de récursion, validation empêchant la création si `delegateId` possède déjà une délégation active vers le même `delegatorId`. |
| **Chevauchement de plusieurs délégations** | Indétermination de l’approbateur | Ordre déterministe basé sur `startsAt ASC, delegateId ASC`. |
| **Performance de la recherche** | Latence lors du calcul d’approbation | Index sur `delegatorId`, `active`, `startsAt`, `endsAt`; job d’expiration pour réduire le nombre de lignes actives. |
| **Révocation tardive** | Approveur inattendu pendant la période de transition | Notification immédiate au délégué et audit; UI indique clairement le statut `active`. |

## 15. Critères d'acceptation (DoD)

- [ ] Page `/delegations` accessible uniquement aux utilisateurs avec la permission `delegation.manage.self`.  
- [ ] Création d’une délégation valide persiste en base, crée un `AuditEvent` et envoie une notification.  
- [ ] Révocation désactive la délégation, crée un `AuditEvent` et envoie une notification.  
- [ ] La contrainte unique empêche les doublons ; la fonction renvoie l’identifiant existant.  
- [ ] La résolution d’approbation utilise le délégué selon les règles décrites, sans boucle infinie.  
- [ ] Job quotidien `delegations/expire` désactive les délégations expirées sans erreur.  
- [ ] Couverture de tests : ≥ 90 % unit, ≥ 80 % e2e, benchmarks passés.  
- [ ] Migration appliquée sans perte de données.  

## 16. Décisions ouvertes (à trancher avec David)

1. **Motif obligatoire ou optionnel** – garder `reason` nullable ou le rendre obligatoire pour des raisons de conformité.  
2. **Limite de récursion** – 1 niveau est proposé, mais envisager 2 niveaux si besoin métier.  
3. **Gestion des chevauchements** – règle actuelle (premier `startsAt`) vs. priorité au délégataire le plus senior.  
4. **Canal de notification** – `notify()` (in‑app) uniquement ou envoi d’email en plus.  
5. **Visibilité des délégations reçues** – afficher en lecture seule dans la même UI ou créer une page séparée `/delegations/received`.  
6. **Planification du job d’expiration** – fréquence (daily vs. hourly) et impact sur la charge DB.  
