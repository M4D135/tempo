# Conventions Tempo pour les développeurs et les agents

## Architecture

- Commencer les nouvelles règles métier par des fonctions pures dans `rust/` avec leurs tests. Garder les accès aux données et les décisions d’autorisation dans `rust/web/`.
- Faire passer les mouvements de solde par `Ledger::post_transaction` dans `rust/web/accounts.rs` et les transitions de demande par `Status::next` dans `rust/state.rs`. Conserver les contrôles de signe, de granularité et de version.
- Authentifier et autoriser côté serveur. Vérifier la session, les permissions effectives, la visibilité de la demande et les rattachements. Le masquage d’un contrôle dans le navigateur ne confère aucune autorisation.
- Maintenir l’isolation des organisations. `User.organizationId` est la frontière pour chaque lecture, écriture, relation, export et tâche. Un identifiant envoyé par le navigateur ne choisit jamais l’organisation. Le statut de super-administrateur peut lever un contrôle ACL, jamais une garde d’organisation sur les données métier.
- Utiliser des dates civiles au format `YYYY-MM-DD` et `chrono::NaiveDate`. Appliquer le fuseau métier pour passer à un instant. Tester les jours de changement d’heure.
- Construire le HTML avec Maud, les interactions avec `rust/client` et les styles à partir des variables de thème. Tester les modes clair et sombre, le mobile, les libellés, le clavier et le focus. Écrire en français soigné. Expliquer comment résoudre une erreur.
- Conserver une fonction réelle derrière chaque commande, avec les états de chargement, de résultat vide et d’erreur.
- Tracer toute action significative par un `AuditEvent`. Utiliser le service de notification et sa clé d’idempotence `sourceKey`. Ne jamais journaliser de mot de passe, jeton ou motif privé.
- Garder le jeu de démonstration de `rust/web/commands/seed` sur les services réels. Corriger le moteur en cas de régression.
- Conserver les migrations appliquées à l’identique. Ajouter les évolutions dans un nouveau dossier daté de `prisma/migrations`. Développer et éprouver les changements de schéma avec `TEMPO_ENV=dev` et une base jetable PostgreSQL locale suffixée `_test`. Appliquer les scripts versionnés avec `tempo migrate`.
- Aucun parcours d’essai, de vente ou de facturation. Laisser dormants les champs et migrations commerciaux historiques jusqu’à décision dédiée.

## Vérification

```console
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked -p tempo-ui --target wasm32-unknown-unknown -- -D warnings
cargo build --locked --bin tempo
cargo test --locked
```

Avec autorisation de lancer une base jetable uniquement sur la boucle locale, terminer par `target/debug/tempo verify --browser`. Cette commande englobe les tests Cargo, les intégrations PostgreSQL et les parcours du navigateur. Consulter [le guide de développement](docs/guide-developpement.md) pour les prérequis et les limites.
