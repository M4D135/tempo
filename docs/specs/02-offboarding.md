# 02 — offboarding

**Statut** : Verrouillé  
**Priorité** : P0  
**Dernière mise à jour** : 2026-07-28  

## 1. Contexte et motivation
La désactivation d’un compte (`User.status = DISABLED`) ne déclenche aucun traitement de cohérence. Des demandes en cours, des délégations, des sauvegardes et des soldes restent actifs, ce qui bloque les workflows, fausse la couverture et crée des réservations de solde inutiles. Un processus d’offboarding complet garantit l’intégrité des données et la continuité opérationnelle.

## 2. Objectifs (et non-objectifs)

**Objectifs**  
- Désactiver un utilisateur de façon atomique et idempotente.  
- Réaffecter ou annuler les `ApprovalStep` en attente dont l’approbateur est désactivé.  
- Mettre à jour ou annuler les `LeaveRequest` futures (`status = APPROVED`) dont le demandeur ou le backup est désactivé.  
- Invalider les `Delegation` actives impliquant le compte désactivé.  
- Geler les `LeaveBalanceAccount` du compte désactivé afin d’empêcher tout `ACCRUAL` ou `ALLOCATION` ultérieur.  
- Invalider les sessions actives (`Session.userId`).  
- Enregistrer un `AuditEvent` détaillé.  

**Non‑objectifs**  
- Intégration avec un SIRH externe.  
- Gestion des contrats ou des indemnités de départ (hors solde de congés).  
- Migration de données historiques antérieures à la mise en production du processus.

## 3. État actuel du code
- `User.status` passe à `DISABLED` et `deactivatedAt` peut être renseigné, mais aucun traitement supplémentaire n’est exécuté.  
- `leave-requests.ts` filtre sur `status: ACTIVE_STATUSES`; les demandes d’un utilisateur désactivé restent visibles dans les calendriers.  
- `workflow.ts` considère un approbateur valide uniquement si `u.status === 'ACTIVE'`. Aucun re‑routing automatique.  
- `Delegation` possède le champ `active Boolean` mais n’est pas désactivé lors de l’offboarding.  
- `LeaveBalanceAccount` ne possède pas de mécanisme de gel.  
- `Session` possède une relation cascade mais aucune purge proactive.  
- Aucun `AuditEvent` de type `user.deactivate` n’est créé.

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|----------------------|
| Introduire un service `offboarding.ts` invoqué par l’UI admin et par un job de nettoyage. | Centralise la logique, garantit la transactionnalité. | Répartir la logique dans plusieurs services (complexité, risque d’incohérence). |
| Utiliser `userId` comme clé d’idempotence et stocker `offboardingProcessedAt` sur `User`. | Permet de relancer sans duplication et de tracer le moment du traitement. | Créer une table dédiée `OffboardingJob`; surcharge inutile. |
| Geler les comptes via un nouveau champ `LeaveBalanceAccount.frozen Boolean`. | Simple, contrôlable au niveau du service `balances.ts`. | Bloquer les écritures par logique métier uniquement (risque d’oubli). |
| Réaffecter les `ApprovalStep` en attente selon la hiérarchie (`managerId`) ou les délégations actives. | Respecte les règles existantes de délégation et minimise les blocages. | Annuler systématiquement les étapes (perte de validation). |
| Annuler les `LeaveRequest` futures (`status = APPROVED`) ou les transférer à un remplaçant choisi par l’administrateur. | Offre un contrôle granulaire à l’admin, évite les réservations orphelines. | Conserver les demandes (fausse la couverture). |
| Invalider les `Delegation` où `delegateId` ou `delegatorId` est désactivé. | Empêche les délégations inutiles après départ. | Conserver les délégations (risque de déclenchement futur). |
| Purger les `Session` actives via une requête `DELETE FROM Session WHERE userId = $userId`. | Sécurité immédiate, aucune session résiduelle. | Laisser les sessions expirées naturellement (fenêtre d’exposition). |
| Créer un `AuditEvent` avec `action = 'user.deactivate'` et `data` contenant `reason`, `effectiveDate`, `effectsSummary`. | Traçabilité complète, conformité. | Se contenter d’un log texte (moins structuré). |

## 5. Modèle de données (changements Prisma)

```prisma
model User {
  // ... champs existants
  offboardingProcessedAt DateTime?   // Date/heure à laquelle l’offboarding a été exécuté
}

model LeaveBalanceAccount {
  // ... champs existants
  frozen Boolean @default(false)    // Empêche tout nouveau BalanceTransaction lorsqu’il est true
}
```

Aucun autre modèle n’est modifié.

## 6. Règles métier détaillées

1. **Désactivation**  
   - `User.status` ← `DISABLED`  
   - `User.deactivatedAt` ← date ISO (ex. `2026-07-27`)  
   - `User.offboardingProcessedAt` ← `null` (initialement) puis mise à jour à la fin du traitement.  

2. **Idempotence**  
   - Si `User.offboardingProcessedAt` n’est pas `null`, le service retourne immédiatement `success` sans répéter les actions.  

3. **Réaffectation des approbations**  
   - Sélectionner `ApprovalStep` où `approverUserId = userId` et `status = PENDING`.  
   - Pour chaque étape, rechercher une `Delegation` active (`delegateId = userId` ou `delegatorId = userId`) couvrant la date actuelle ; sinon remonter la hiérarchie (`managerId`) jusqu’à trouver un utilisateur `ACTIVE`.  
   - Mettre à jour `approverUserId` et `delegatedFromUserId` si délégation, sinon `approverUserId` ← manager trouvé.  
   - Créer un `LeaveRequestEvent` de type `approval.reassigned`.  

4. **Gestion des demandes futures**  
   - Identifier les `LeaveRequest` où `requesterId = userId` **ou** `backupUserId = userId`, `status = APPROVED` et `endDate >= today`.  
   - Selon le choix de l’admin (annuler / transférer / garder) :  
     - **Annuler** → `status` ← `CANCELLATION_PENDING`, créer `LeaveRequestEvent` `cancellation.initiated`.  
     - **Transférer** → `requesterId` ← `newOwnerId` (admin fourni), ajuster `backupUserId` si nécessaire.  
     - **Garder** → aucune modification, mais consigner dans `AuditEvent` `effect: keepFutureRequests`.  

5. **Invalidation des délégations**  
   - `UPDATE Delegation SET active = false WHERE (delegateId = userId OR delegatorId = userId) AND active = true`.  

6. **Gel des comptes**  
   - `UPDATE LeaveBalanceAccount SET frozen = true WHERE userId = userId`.  
   - Tout service `balances.ts` doit vérifier `frozen` avant de créer un `LeaveBalanceTransaction`.  

7. **Purge des sessions**  
   - `DELETE FROM Session WHERE userId = userId`.  

8. **Audit**  
   - `AuditEvent` avec `action = 'user.deactivate'`, `subjectType = 'User'`, `subjectId = userId`, `actorId = adminId`, `data = { reason, effectiveDate, effectsSummary }`.  
   - En cas de réactivation, créer `action = 'user.reactivate'` avec les mêmes champs.

## 7. Interface utilisateur
- **Page admin → Utilisateurs** : bouton « Offboard » ouvrant un modal.  
- Modal :  
  - Champ texte « Motif » (obligatoire).  
  - Sélecteur de date d’effet (par défaut aujourd’hui).  
  - Options pour les demandes futures :  
    - ☐ Annuler toutes les demandes futures  
    - ☐ Transférer les demandes futures à (select utilisateur)  
    - ☐ Conserver les demandes futures (par défaut)  
  - Confirmation avec case « Je confirme la désactivation définitive ».  
- Retour visuel : ligne d’utilisateur marquée en gris, icône `offboarded`.  

## 8. API / Server actions

```ts
// src/server/api/admin/users.ts
export async function offboardUser(
  userId: string,
  actorId: string,
  payload: {
    reason: string;
    effectiveDate: string; // ISO YYYY-MM-DD
    futureRequestsAction: 'cancel' | 'transfer' | 'keep';
    transferTargetUserId?: string;
  },
): Promise<void> {
  // Vérifie ACL, démarre transaction, applique les règles métier,
  // crée AuditEvent, met à jour offboardingProcessedAt.
}
```

- Méthode HTTP `POST /api/admin/users/{userId}/offboard`.  
- Retour `202 Accepted` avec corps `{ status: 'processing' }` (traitement asynchrone).  

## 9. Job / batch / cron (si applicable)

- **Job de nettoyage quotidien** (`scripts/offboard-cleanup.ts`) :  
  - Recherche les `User` avec `status = DISABLED` et `offboardingProcessedAt IS NULL`.  
  - Exécute `offboardUser` en mode « auto » (sans interaction UI) en appliquant les actions par défaut : annuler les demandes futures, garder les demandes déjà approuvées.  
  - Idempotence via `offboardingProcessedAt`.  

## 10. Sécurité et ACL
- Permission `user.deactivate` définie dans `src/server/acl/permissions.ts`.  
- Seuls les rôles `ADMIN` et le profil système `HR_MANAGER` (défini dans `profiles.ts`) possèdent cette permission.  
- Le moteur ACL (`src/server/acl/engine.ts`) valide `actorId` avant toute exécution.  
- `User.role` n’est jamais utilisé pour la décision d’offboarding.

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `User.id`.  
- La transaction Prisma englobe toutes les modifications (mise à jour du statut, réaffectations, gel, purge des sessions, création d’AuditEvent).  
- En cas d’erreur, la transaction est rollbackée ; la prochaine tentative reprend depuis le même état (`offboardingProcessedAt` toujours `null`).  

## 12. Tests

| Niveau | Description | Localisation |
|--------|-------------|---------------|
| Unit | `offboardUser` : scénario succès, scénario déjà traité, scénario échec (ACL refusée). | `tests/unit/offboarding.test.ts` |
| Unit | `balances.ts` refuse les transactions sur comptes `frozen`. | `tests/unit/balances.frozen.test.ts` |
| E2E | UI admin : modal d’offboarding, validation des options, affichage du statut. | `tests/e2e/offboarding.e2e.ts` |
| Benchmark | Mesure du temps de traitement d’un offboarding avec 10 demandes futures et 5 délégations. | `scripts/benchmark.ts` (section `offboarding`) |

Aucun test n’accède à `tempo_prod` ni ne charge `env.prod`.

## 13. Migration de données
```bash
# 1. Générer la migration Prisma
pnpm prisma migrate dev --name add_offboarding_fields

# 2. Backfill des utilisateurs existants
pnpm ts-node -e "
import { prisma } from '@/server/prisma';
await prisma.user.updateMany({
  where: { offboardingProcessedAt: null },
  data: { offboardingProcessedAt: null },
});
"
```
Aucun historique à migrer pour `LeaveBalanceAccount.frozen` (valeur par défaut `false`).

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Course condition entre désactivation manuelle et job de nettoyage | Double traitement ou perte de données | Verrouillage transactionnel, clé d’idempotence, vérification `offboardingProcessedAt`. |
| Réaffectation d’approbation vers un manager désactivé | Blocage persistant | Boucle de recherche ascendante jusqu’à un `ACTIVE` ou abort avec `ApprovalStepStatus = REJECTED`. |
| Perte de solde si le gel n’est pas appliqué | Incohérence financière | Vérifier `frozen` dans chaque point d’entrée de `balances.ts`; tests de régression. |
| Sessions persistantes après désactivation | Risque de sécurité | Purge immédiate dans la même transaction. |

## 15. Critères d'acceptation (DoD)

- [ ] Un administrateur peut désactiver un utilisateur via l’UI et choisir le traitement des demandes futures.  
- [ ] Le service `offboardUser` crée un `AuditEvent` complet et met à jour `offboardingProcessedAt`.  
- [ ] Toutes les `ApprovalStep` en attente sont réaffectées ou rejetées conformément aux règles.  
- [ ] Les `LeaveRequest` futures sont annulées, transférées ou conservées selon le choix de l’admin.  
- [ ] Les `Delegation` impliquant le compte sont désactivées.  
- [ ] Les `LeaveBalanceAccount` du compte sont marqués `frozen = true` et aucun nouveau `BalanceTransaction` n’est créé.  
- [ ] Les sessions du compte sont supprimées.  
- [ ] Le job quotidien `offboard-cleanup` traite les comptes désactivés non encore offboardés sans duplication.  
- [ ] Couverture de tests ≥ 90 % sur le service et l’UI.  
- [ ] Migration Prisma appliquée sans perte de données.  

## 16. Décisions ouvertes (à trancher avec David)

1. **Politique de transfert des demandes futures** :  
   - Autoriser uniquement le transfert vers le manager direct ou permettre tout utilisateur actif ?  
2. **Gestion des soldes gelés** :  
   - Conserver le solde actuel ou le réinitialiser à zéro lors du gel ?  
3. **Réaffectation des approbations** :  
   - Prioriser les délégations existantes ou toujours remonter à la hiérarchie ?  
4. **Comportement du job de nettoyage** :  
   - Exécuter automatiquement chaque nuit ou uniquement sur demande manuelle ?  
5. **Notification des parties prenantes** :  
   - Envoyer un `Message` aux approbateurs affectés ou uniquement une notification système ?  
6. **Réactivation** :  
   - Doit‑on réactiver automatiquement les comptes gelés et les délégations, ou laisser l’admin décider ?  

---

> **Verrouillé le 2026-07-28 — décisions tranchées par David :**
>
> 1. **Transfert des demandes futures** → **vers le manager direct uniquement** (pas n'importe quel user actif).
> 2. **Soldes gelés** → **geler à la valeur courante** (pas de remise à zéro). Réversible si réactivation.
> 3. **Réaffectation des approbations** → rester sur la logique existante (délégations actives puis hiérarchie) — non tranché explicitement, conserver le comportement `workflow.ts` actuel.
> 4. **Job de nettoyage** → **automatique chaque nuit** (systemd timer) en plus de l'action manuelle.
> 5. **Notification** → **`Message` in-app + `Notification` système** (pas d'email).
> 6. **Réactivation** → **l'admin décide** (pas de réactivation automatique des comptes/délégations).
