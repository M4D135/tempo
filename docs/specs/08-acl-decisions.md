# 08 — acl-decisions

**Statut** : Livré (2026-07-28)
**Priorité** : P2  
**Dernière mise à jour** : 2026-07-27  

## 1. Contexte et motivation
Le moteur ACL (`src/server/acl/engine.ts`) est fonctionnel, mais le code métier utilise encore `User.role` (cosmétique) pour prendre des décisions d’accès. Cette pratique crée une double source de vérité, empêche la gestion fine des permissions et rend la migration vers de nouveaux profils difficile. La spécification vise à éliminer toute logique décisionnelle basée sur `User.role` et à la remplacer exclusivement par les permissions du moteur ACL.

## 2. Objectifs (et non-objectifs)
**Objectifs**  
- Garantir que toutes les décisions d’accès (lecture, création, modification, approbation, annulation, admin) s’appuient sur `checkPermission` / `requirePermission`.  
- Conserver `User.role` uniquement pour l’affichage (libellés, pastilles).  
- Ajouter les permissions manquantes nécessaires à la couverture fonctionnelle actuelle.  
- Mettre à jour les profils système pour refléter les nouvelles permissions.  

**Non‑objectifs**  
- Refactorisation de l’UI au‑delà de la suppression des tests de rôle.  
- Modification du modèle de données Prisma (aucune nouvelle table ou champ requis).  

## 3. État actuel du code
- Moteur ACL opérationnel avec 28 permissions définies.  
- 4 profils système (`Administration`, `Manager`, `Employé`, `Auditeur`) assignés à 24 utilisateurs, 2 super‑admin (`isSuperAdmin = true`).  
- Décisions basées sur `User.role` identifiées dans :  
  - `src/server/calendar-subscription.ts` (scopeForRole)  
  - `src/server/leave-requests.ts` (vues, overrides)  
  - `src/server/auth.ts` (admin gate)  
  - `src/app/admin/*` (redirections)  
  - `src/app/palette-actions.ts` (routing)  
  - `src/app/validations/[id]/page.tsx` (admin check)  
  - `src/app/calendrier/page.tsx` (admin check)  
  - `src/app/messagerie/*` (affichage)  
- Les occurrences listées sont soit cosmétiques (affichage) soit décisionnelles (gating).  

## 4. Décisions de conception
| Décision | Motivation | Alternative écartée |
|----------|------------|----------------------|
| Remplacer chaque `if (user.role === 'ADMIN')` par `requirePermission('admin.access')` ou permission équivalente. | Centralise la logique d’accès, évite la duplication du rôle. | Conserver le rôle comme source de décision (maintient la double source). |
| Conserver `User.role` uniquement pour l’affichage UI (libellés, pastilles). | Le champ est déjà marqué « cosmétique » dans le schéma. | Utiliser `User.role` pour la logique métier (contradiction avec le principe 6). |
| Introduire la permission `admin.access` (lecture/écriture de la zone `/admin`). | Aucun permission existante ne couvre globalement l’accès admin UI. | Réutiliser `audit.view` ou `user.manage` (pas assez granulaire, risque de confusion). |
| Mettre à jour les profils système (`src/server/acl/profiles.ts`) afin d’inclure `admin.access` pour le profil `Administration`. | Garantit la continuité des accès actuels. | Créer un nouveau profil dédié (complexité inutile). |
| Utiliser `checkPermission(userId, perm)` dans les composants côté serveur et `requirePermission(perm)` dans les API / actions. | Uniformité du point d’entrée ACL. | Mélanger les deux appels (incohérence). |
| Auditer chaque décision d’accès via `AuditEvent` avec `action: 'access.check'`, `subjectType: 'Permission'`, `subjectId: perm`, `actorId: userId`, `data: {resource: <resource>}`. | Traçabilité complète, conformité. | Aucun audit (perte de visibilité). |
| Idempotence des audits : clé d’idempotence = `hash(subjectId + actorId + action + day)` (stockée dans `Notification` ou `AuditEvent` via `@@unique([actorId, action, subjectId, day])`). | Empêche la création de multiples événements identiques lors de retries. | Aucun mécanisme d’idempotence (doublons possibles). |

## 5. Modèle de données (changements Prisma)
N/A — aucune modification du schéma Prisma n’est requise pour la migration ACL.

## 6. Règles métier détaillées
1. **Accès à la zone admin**  
   - Permission requise : `admin.access`.  
   - Vérification : `requirePermission('admin.access')`.  
2. **Lecture de toutes les demandes**  
   - Permission : `request.view.all`.  
   - Remplace les checks `role === 'ADMIN' || role === 'AUDITOR'`.  
3. **Approbation de toute demande**  
   - Permission : `request.approve.any`.  
   - Remplace le check `approver.role === 'ADMIN' && !isAssigned`.  
4. **Annulation de toute demande**  
   - Permission : `request.cancel.any`.  
5. **Vue calendrier**  
   - `calendar.view.team` → accès aux calendriers de son équipe.  
   - `calendar.view.all` → accès global (remplace `role === 'ADMIN'`).  
   - `scopeForRole` devient `getEffectivePermissions(userId).includes('calendar.view.all') ? 'FULL' : 'TEAM'`.  
6. **Gestion des soldes**  
   - `balance.view.self`, `balance.view.team`, `balance.adjust`, `balance.allocate` restent inchangées.  
7. **Audit**  
   - Toute décision d’accès génère un `AuditEvent` avec les champs décrits en 6.  

## 7. Interface utilisateur
- **Libellés de rôle** : affichage via `ROLE_LABELS[user.role]` (inchangé).  
- **Pastilles** : composant `RoleBadge` utilise uniquement `user.role`.  
- **Pages admin** : suppression du `if (user.role !== 'ADMIN') redirect('/')` au profit de `if (!hasPermission('admin.access')) redirect('/')`.  
- Aucun changement visuel autre que la suppression du code de rôle dans les contrôles d’accès.

## 8. API / Server actions
- Tous les endpoints qui effectuaient un contrôle `user.role` doivent appeler `requirePermission`.  
- Exemple :  
```ts
// src/server/api/leave-requests/approve.ts
import { requirePermission } from '@/server/acl/engine';

export async function approveLeaveRequest(requestId: string, actorId: string) {
  requirePermission(actorId, 'request.approve.any');
  // logique d’approbation existante
}
```  
- Les réponses d’erreur restent `403 Forbidden` avec message générique.

## 9. Job / batch / cron (si applicable)
N/A — aucune tâche batch n’est concernée par la migration ACL.

## 10. Sécurité et ACL
- Toutes les décisions d’accès sont centralisées via le moteur ACL.  
- `isSuperAdmin` continue de bypasser toutes les vérifications (`ALL_PERMISSIONS`).  
- `User.role` n’est jamais utilisé dans la logique métier.  
- Les nouvelles permissions (`admin.access`) sont ajoutées à la liste `ALL_PERMISSIONS` et assignées uniquement au profil `Administration`.  
- Les contrôles d’accès sont exécutés **avant** toute lecture ou écriture de données sensibles.

## 11. Idempotence et reprise sur échec
- **AuditEvent** : clé d’idempotence `hash(subjectId + actorId + action + day)` stockée via contrainte `@@unique([actorId, action, subjectId, day])`.  
- Les appels `requirePermission` sont purement fonctionnels et n’ont pas d’effet de bord, donc idempotents.  
- Les migrations de profils (`profiles.ts`) sont appliquées une seule fois via script de déploiement (`scripts/migrate-acl-profiles.ts`) qui vérifie l’existence de la permission avant insertion.

## 12. Tests
- **Unitaires** (`tests/unit/acl.test.ts`) :  
  - Vérifier que chaque profil possède les permissions attendues.  
  - Tester `checkPermission` et `requirePermission` pour chaque permission.  
- **Intégration** (`tests/unit/leave-requests.test.ts`) :  
  - Simuler un `approveLeaveRequest` avec un utilisateur possédant / ne possédant pas `request.approve.any`.  
- **E2E** (`tests/e2e/acl-decision.spec.ts`) :  
  - Scénario pour chaque profil (Administration, Manager, Employé, Auditeur) : accès aux pages admin, approbation, visualisation, etc.  
  - Vérifier l’absence de duplication d’`AuditEvent` lors de retries.  
- **Benchmark** (`scripts/benchmark.ts`) : mesurer le temps moyen d’une vérification de permission (cible < 2 ms).  

## 13. Migration de données
- Aucun changement de données persistées.  
- Script de migration `scripts/migrate-acl-profiles.ts` :  
  - Ajoute la permission `admin.access` à la table (code source) si absente.  
  - Met à jour le profil `Administration` pour inclure `admin.access`.  
  - Vérifie que les 24 utilisateurs conservent leurs affectations de profil.  

## 14. Risques et mitigations
| Risque | Impact | Mitigation |
|--------|--------|------------|
| Oubli d’un contrôle `role` dans le code | Accès non autorisé | Analyse statique (`grep -R "role ==="`) post‑migration, revue de code. |
| Perte de permissions pour un profil existant | Régression fonctionnelle | Tests de régression automatisés, validation manuelle sur environnement de pré‑production. |
| Duplication d’`AuditEvent` lors de retries | Pollution de logs | Clé d’idempotence décrite en §11, contrainte unique en base. |
| Super‑admin bypass non documenté | Sécurité | Documentation du comportement `isSuperAdmin` dans `engine.ts`. |

## 15. Critères d'acceptation (DoD)
- Aucun `if (user.role ...)` ne subsiste dans le code serveur ou les actions API (excluant les affichages UI).  
- La permission `admin.access` est définie, assignée au profil `Administration` et fonctionnelle.  
- Tous les tests unitaires et e2e passent sur la branche `main`.  
- Le script de migration s’exécute sans erreur et laisse les affectations de profil inchangées.  
- Un audit de sécurité confirme que chaque décision d’accès est tracée via `AuditEvent`.  
- Performance de la vérification de permission ≤ 2 ms en moyenne (benchmark).  

## 16. Décisions ouvertes (à trancher avec David)
1. **Granularité de `admin.access`** – doit‑elle couvrir uniquement la zone `/admin` ou également les endpoints d’export (`export.all`) et de gestion des utilisateurs (`user.manage`)?  
2. **Gestion des permissions héritées** – faut‑il introduire un mécanisme de « permission fallback » pour les profils personnalisés futurs, ou garder la liste explicite actuelle ?  
3. **Stratégie de versionnage du moteur ACL** – versionner les ensembles de permissions dans la base (table `PermissionSet`) ou rester en code ?  
4. **AuditEvent idempotence** – choisir entre contrainte unique en base ou logique d’insertion « upsert » dans le service d’audit.  
5. **Impact sur le cache ACL** – rafraîchir le cache après chaque modification de profil ; fréquence de purge à définir.  
