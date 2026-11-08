# 03 — annulation-garde-temporelle

**Statut** : Verrouillé  
**Priorité** : P0  
**Dernière mise à jour** : 2026-07-28  

## 1. Contexte et motivation
Les demandes de congés approuvées peuvent être annulées ou raccourcies par le collaborateur ou son manager.  
Actuellement aucune garde temporelle n’empêche l’annulation d’un congé déjà partiellement consommé, et la modification partielle nécessite la suppression puis la recréation de la demande, entraînant perte d’historique et d’audit.  

## 2. Objectifs (et non-objectifs)
- Implémenter une garde temporelle qui bloque toute annulation ou raccourcissement d’une portion déjà consommée.  
- Autoriser la modification partielle (raccourcissement) d’une demande approuvée tant que la portion concernée n’est pas consommée.  
- Conserver l’historique complet via `LeaveRequestEvent` et `AuditEvent`.  
- Ne pas modifier la logique de création ou de consommation des soldes déjà existante.  
- Non‑objectif : prise en compte de la prolongation de congé (extension) – hors périmètre.  

## 3. État actuel du code
- `src/server/domain/state.ts` : transitions `cancel`, `request_cancellation`, `approve_cancellation`, `reject_cancellation`.  
- `isActive(status)` renvoie `true` pour `PENDING | APPROVED | CANCELLATION_PENDING`.  
- Aucun contrôle de date d’effet dans le service d’annulation.  
- Pas de transition ou de service dédié au raccourcissement.  
- `LeaveBalanceTransaction` gère les types `RESERVATION`, `RESERVATION_RELEASE`, `CONSUMPTION`, `RESTITUTION`.  
- `LeaveRequest.version` présent pour le verrou optimiste.  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|---------------------|
| Introduire deux nouvelles transitions métier : `request_shortening` (demande de raccourcissement) et `approve_shortening` (validation manager) | Permet de garder le même modèle d’état tout en distinguant clairement les actions de modification | Réutiliser la transition `cancel` puis recréer – perte d’audit |
| Garde temporelle basée sur la date civile du jour (`today`) : aucune partie dont `effectiveDate ≤ today` ne peut être annulée ou raccourcie | Simple, prévisible, conforme aux exigences légales | Seuil configurable (J‑x) – complexité supplémentaire, pas de besoin exprimé |
| Idempotence du raccourcissement via clé composite `requestId + newStartDate + newEndDate + newStartPart + newEndPart` | Garantit qu’un même appel répété ne crée pas de double transaction | Utiliser uniquement `requestId` – ne permet pas de différencier plusieurs raccourcissements successifs |
| Utiliser le même mécanisme de verrou optimiste (`LeaveRequest.version`) pour le raccourcissement | Cohérence avec les autres décisions | Introduire un champ `shortenVersion` – redondance inutile |
| Enregistrement d’un `LeaveRequestEvent.type = 'shortened'` et d’un `AuditEvent.action = 'shorten'` | Traçabilité complète | Ne pas journaliser – violation de la règle d’audit |

## 5. Modèle de données (changements Prisma)
N/A — pas de changement de schéma. La garde temporelle et le raccourcissement s’appuient sur les champs existants (`LeaveRequest.startDate`, `endDate`, `startPart`, `endPart`, `chargedQuantity`, `status`, `version`) et les types de transaction déjà définis.

## 6. Règles métier détaillées
1. **Garde temporelle**  
   - Si `LeaveRequest.status` ∈ {`APPROVED`, `CANCELLATION_PENDING`} **et** `LeaveRequest.startDate` ≤ `today` → aucune annulation ou raccourcissement autorisé.  
   - Retour d’erreur `ForbiddenError` avec code `CANNOT_MODIFY_PAST_CONSUMED`.

2. **Demande de raccourcissement** (`request_shortening`)  
   - Accessible par l’auteur (`User.id = LeaveRequest.userId`) ou son manager (`User.id = User.managerId`).  
   - Le corps de la requête doit contenir au moins un des champs suivants : `newStartDate`, `newEndDate`, `newStartPart`, `newEndPart`.  
   - Validation : la nouvelle plage doit être incluse dans la plage actuelle et ne doit pas chevaucher de dates déjà consommées.  
   - Si validation OK → création d’un `LeaveRequestEvent.type = 'shortening_requested'` et passage du statut à `CHANGES_REQUESTED`.  
   - `LeaveRequest.version` incrémenté.

3. **Approbation du raccourcissement** (`approve_shortening`)  
   - Autorisée par le manager ou le délégué via le même ACL que `request_approval`.  
   - Recalcul de la durée via `domain/duration.calculate(request)` → nouveau `chargedQuantity`.  
   - Création de transactions :  
     - `RESERVATION_RELEASE` pour la partie libérée (quantité négative).  
     - `RESTITUTION` si une partie a déjà été consommée (`CONSUMPTION` existante).  
   - Mise à jour du `LeaveRequest` avec les nouvelles dates/parts et `chargedQuantity`.  
   - Enregistrement de `LeaveRequestEvent.type = 'shortened'` et `AuditEvent.action = 'shorten'`.  
   - `LeaveRequest.status` repasse à `APPROVED`.  
   - Ré‑exécution de `coverage.simulateForUser` avec la nouvelle plage : aucune alerte bloquante attendue, mais les alertes éventuelles sont journalisées.

4. **Annulation totale** (`cancel`)  
   - Identique à l’existant mais avec garde temporelle : si `startDate` ≤ `today` → refus.  
   - Si autorisée, création d’un `RESERVATION_RELEASE` pour la totalité non consommée et d’un `AuditEvent.action = 'cancel'`.  

5. **Gestion des versions**  
   - Toute transition incrémente `LeaveRequest.version`.  
   - Les `ApprovalStep` liés sont marqués `OBSOLETE` et de nouveaux `ApprovalStep` sont créés si le raccourcissement nécessite une nouvelle approbation (ex. dépassement du seuil `extraApprovalThresholdDays`).  

## 7. Interface utilisateur
- **Page “Mes congés”** : bouton « Raccourcir » visible uniquement si la demande est `APPROVED` et que `startDate` > `today`.  
- Modal de raccourcissement : champs éditables `newEndDate`, `newEndPart` (ou `newStartDate`, `newStartPart`). Validation côté client (date ≥ `today`, plage incluse).  
- Affichage d’un message d’avertissement si la demande ne peut être modifiée (date passée).  
- Historique des événements : ligne `shortened` avec delta affiché.  

## 8. API / Server actions
```ts
// src/server/actions/leave-request.ts
export async function requestShortening(params: {
  requestId: string;
  actorId: string;
  newStartDate?: string; // ISO YYYY-MM-DD
  newEndDate?: string;
  newStartPart?: DayPart;
  newEndPart?: DayPart;
}): Promise<void> { /* … */ }

export async function approveShortening(params: {
  requestId: string;
  actorId: string;
}): Promise<void> { /* … */ }
```
- Chaque fonction vérifie l’ACL via `aclEngine.check(actorId, permission, request)`.  
- Utilise une transaction Prisma (`tx`) pour garantir atomicité des mises à jour, des événements et des transactions de solde.  

## 9. Job / batch / cron (si applicable)
N/A — aucune tâche planifiée n’est requise. Le raccourcissement est déclenché par action utilisateur.

## 10. Sécurité et ACL
- Permissions définies dans `src/server/acl/permissions.ts` :  
  - `request.shorten.self` : `User.id === LeaveRequest.userId && LeaveRequest.status === APPROVED && LeaveRequest.startDate > today`.  
  - `request.shorten.team` : `User.id === managerId(User.teamId) && same conditions`.  
- Le moteur ACL (`src/server/acl/engine.ts`) est invoqué avant toute mutation.  
- Aucun champ `passwordHash` n’est exposé en session.  

## 11. Idempotence et reprise sur échec
- **Clé d’idempotence** : `requestId|newStartDate|newEndDate|newStartPart|newEndPart`.  
- Avant création, recherche d’un `LeaveRequestEvent` avec le même `type = 'shortened'` et les mêmes paramètres ; si trouvé, la fonction retourne sans répéter les écritures.  
- La transaction Prisma assure le rollback complet en cas d’erreur.  

## 12. Tests
- **Unitaires** (`vitest`, `tests/unit/leave-request.test.ts`) :  
  - Validation de la garde temporelle (annulation refusée après date de début).  
  - Calcul correct de `chargedQuantity` après raccourcissement.  
  - Génération des transactions `RESERVATION_RELEASE` et `RESTITUTION`.  
  - Vérification de l’incrémentation de `version` et de la création d’un `ApprovalStep` obsolète.  
- **E2E** (`playwright`, `tests/e2e/shorten-request.spec.ts`) :  
  - Parcours UI complet du raccourcissement, vérification de l’affichage des messages d’erreur et de succès.  
  - Confirmation que les notifications sont envoyées au backup et au manager.  
- **Benchmark** (`scripts/benchmark.ts`) : mesure du temps de transaction pour un raccourcissement sur un jeu de 10 000 demandes.  

## 13. Migration de données
Aucune migration nécessaire car le schéma reste inchangé.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Incohérence entre solde et demande après raccourcissement | Solde négatif ou double comptage | Tests unitaires sur `balances.ts` et validation post‑transaction (`assertBalanceConsistency`). |
| Concurrence sur même demande (deux raccourcissements simultanés) | Perte de données | Verrou optimiste (`LeaveRequest.version`) rejette la seconde transaction avec `OptimisticLockError`. |
| Oubli de notification du backup | Mécontentement utilisateur | Vérifier dans les tests E2E que `notify` est appelé avec `backupUserId`. |

## 15. Critères d'acceptation (DoD)
- Garde temporelle appliquée : aucune annulation ou raccourcissement possible sur une demande dont le `startDate` ≤ `today`.  
- Raccourcissement fonctionnel : mise à jour des dates/parts, recalcul de `chargedQuantity`, création des transactions appropriées, mise à jour du statut à `APPROVED`.  
- Historique complet (`LeaveRequestEvent` + `AuditEvent`) enregistré avec les deltas.  
- ACL respectée selon les permissions définies.  
- Idempotence vérifiée par test de double appel avec même payload.  
- Couverture de tests : ≥ 90 % sur les fonctions `requestShortening` et `approveShortening`.  
- Aucun impact régressif sur les flux d’annulation totale existants.  

## 16. Décisions ouvertes (à trancher avec David)

> **Verrouillé le 2026-07-28 — décisions tranchées par David :**
>
> - **Seuil de garde temporelle** → **`today`** (interdit d'annuler un congé déjà commencé). Pas de `cancellationGraceDays` configurable au MVP.
> - **Transition** → **`request_shortening` + `approve_shortening`** (2 étapes), pas de `modify_approved` unique. Conserve l'audit du manager.
> - **Violation `maximumConsecutiveDays`** → **rejeter** (fail-fast, pas de nouvelle approbation).
> - **Notification** → **notifier le demandeur aussi** (en plus du backup et du manager), cohérent avec `notifyDecisions`.
