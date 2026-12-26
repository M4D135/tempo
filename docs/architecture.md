# Architecture de Tempo

Un binaire Rust sert les pages et les API. Il réunit le moteur métier, les tâches, les migrations et les commandes opérateur.

## Une application, plusieurs modes

La commande `tempo serve` lance Axum. Maud construit le HTML et SQLx dialogue avec PostgreSQL. Les outils de migration et de maintenance entrent par des sous-commandes séparées de `rust/main.rs`. Le serveur ne lance ni migration automatique ni ordonnanceur à chaque démarrage.

## Séparation des responsabilités

Les modules métier purs vivent dans `rust/`. Les gestionnaires et services dans `rust/web/` contrôlent les droits et chargent les données. Le module `rust/client` contient les interactions du navigateur, compilées en WebAssembly. Le fichier `build.rs` produit la liaison du navigateur avec wasm-bindgen, intègre les migrations et calcule une empreinte des sources de livraison.

## Données et migrations

Les tables PostgreSQL historiques, noms de colonnes, identifiants, écritures de compte et versions restent en place. La liste SQL dans `prisma/migrations` et le journal `_prisma_migrations` sont conservés. Le binaire vérifie les empreintes des scripts déjà joués avant de traiter les suivants.

## Du brouillon à la décision

Le formulaire recueille le type, les dates et les demi-journées. L’assistance calcule l’impact sans mouvement de solde. Une demande soumise vérifie notamment les droits, la version, les périodes, la couverture et le circuit de décision. Les services de décision réévaluent les conditions et traitent les réservations, consommations et restitutions. Une modification déclenche les contrôles du statut dans `rust/state.rs`.

## Concurrence

Les mutations regroupent les lectures sensibles, les contrôles de version, les écritures métier, les événements et les notifications dans une transaction. Le module `rust/web/store.rs` limite les reprises après conflit de sérialisation. Les opérations du grand livre passent par `Ledger::post_transaction`. Les clés d’idempotence distinguent un nouvel ordre d’une réponse perdue.

## Accès

Le serveur détermine la personne depuis sa session, vérifie ses permissions et contrôle les rattachements effectifs à la date utile. Les actions sur les permissions, les décisions et les imports rechargent les données critiques au moment de confirmer. Une préférence de menu ne donne jamais un droit.

## Services communs

La file de courrier possède des baux de livraison. Les liens de décision nécessitent une confirmation. Les images téléversées passent par des routes contrôlées. Les polices et les images publiques sont intégrées au binaire. Les guides internes et leurs captures nécessitent un accès documentaire.

## Contrats HTTP

Les 84 chemins de pages et 39 chemins HTTP de référence sont recensés dans `tests/fixtures/pages.txt` et `tests/fixtures/routes.txt`. Le routeur est construit par `rust/web.rs`. Les erreurs API renvoient un statut et un détail exploitable sans divulguer l’erreur SQL.

## Choix de conception

Les dates de congé sont civiles. Le fuseau intervient pour convertir un instant, traiter le jour de service et les changements d’heure. Les exports de calendrier PDF et PNG utilisent le même rendu. Les classeurs sont limités en taille et leurs formules ne sont jamais exécutées. Le module JSON du moteur reste testable indépendamment de la base.

## Organisations et identités

Le compte d’appartenance fixe la frontière des données. Les liens vers une équipe, un agent, un compte de solde et une demande doivent tous appartenir à la bonne organisation. Une identité partagée peut prouver l’authentification sans transférer les permissions d’un environnement à l’autre. Le sélecteur d’environnement remet la requête au proxy, chaque environnement possède ses propres sessions.
