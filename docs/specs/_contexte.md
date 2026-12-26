# Contexte commun des spécifications Tempo

Tempo gère les organisations, leurs équipes et les comptes de congés, les demandes, le calendrier, le planning, la badgeuse, les transmissions et les notifications. Les décisions de David datées et l’état vérifié du chantier permettent de préciser le périmètre. Les dix premiers brouillons sont des documents historiques. Leurs hypothèses sur les fonctionnalités manquantes correspondent à leur date de rédaction.

## Sources de référence

- Suivre les conventions de `AGENTS.md` et les contrats décrits dans `docs/architecture.md` et `docs/business-rules.md`. Pour décrire un champ ou un index, vérifier le schéma effectivement construit par les migrations de `prisma/migrations`. Conserver les migrations appliquées et proposer une évolution additive.
- Garder les règles pures dans `rust/`. Les lectures et écritures applicatives passent par `rust/web/`. Les soldes évoluent via `Ledger::post_transaction` dans `rust/web/accounts.rs` et les demandes via `Status::next` dans `rust/state.rs`. Contrôler `LeaveRequest.version` et `ApprovalStep.requestVersion`.
- Résoudre le locataire et les permissions depuis la session et les données fraîches. Vérifier `User.organizationId` sur chaque relation, y compris les exports et les traitements de fond. Les rôles affichés ne suffisent pas à autoriser une opération. Voir `rust/web/acl.rs`.
- Conserver les dates civiles au format ISO YYYY-MM-DD. Préciser le fuseau qui fixe la date d’un instant et les conventions relatives aux demi-journées, aux périodes et aux services de nuit.
- Les écrans rendus par Maud et le client de `rust/client` partagent les mêmes contrats HTTP. Prévoir clavier, mobile, thèmes clair et sombre, états vides, chargement, erreur et reprise. Conserver les chemins publics.
- Décrire les événements `AuditEvent` et la clé `sourceKey` des notifications. Vérifier les horaires et les conditions de reprise des tâches dans `rust/jobs.rs`. Ne pas ajouter de flux commercial.
- Relier les cas aux tests unitaires Rust, aux tests d’intégration de `tests/` et aux parcours du navigateur de `rust/web/commands/capture`. Le guide de développement précise le périmètre de la base jetable et des essais de charge. Ne jamais utiliser un environnement de production pour les tests.

## Plan obligatoire

Indiquer le statut, la priorité et la date de révision sous le titre. Conserver la numérotation et motiver les sections sans objet.

1. Contexte et motivation
2. Objectifs et limites du périmètre
3. État actuel du code
4. Décisions de conception
5. Modèle de données et évolutions SQL
6. Règles métier détaillées
7. Interface utilisateur
8. API et actions du serveur
9. Tâches et planification
10. Sécurité et permissions
11. Idempotence et reprise sur échec
12. Tests
13. Migration de données
14. Risques et mesures de réduction
15. Critères d’acceptation
16. Décisions ouvertes pour David
