# Développer et vérifier Tempo

## Compiler

Utiliser une machine Unix, un compilateur C, Rust stable avec Cargo, rustfmt et Clippy. Le poste de recette utilise macOS et Rust 1.96.1. La production cible Linux. La compilation nécessite la cible WebAssembly même pour une commande d’administration du binaire unique.

```console
rustup target add wasm32-unknown-unknown
cargo build --locked --bin tempo
cargo build --locked --release --bin tempo
```

Cargo construit automatiquement le client `tempo-ui` dans le même dossier de produits. Le script Rust `build.rs` transforme son ABI avec wasm-bindgen, puis le serveur embarque les sorties. Ne pas modifier le contenu de `target/`. Garder la version de wasm-bindgen et celle de wasm-bindgen-cli-support alignées. Les polices et leurs licences sont dans `public/fonts`.

## Tests sans service

```console
cargo fmt --all --check
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown --lib -- -D warnings
cargo clippy --locked -p tempo-ui --target wasm32-unknown-unknown -- -D warnings
cargo test --locked
cargo test --locked --test reference
```

La dernière commande cible uniquement les jeux de référence. Elle est incluse dans la précédente. Les contrôles marqués `ignored` ont besoin d’une base jetable. Le fonctionnement des routes est contrôlé avec Tower, sans écouter sur un port HTTP.

## Intégration isolée

Après compilation, exécuter `target/debug/tempo verify` à la racine du dépôt. L’option `--browser` ajoute les contrôles Chrome. Prévoir les exécutables PostgreSQL 18, notamment `initdb`, `pg_ctl`, `postgres`, `psql`, `pg_dump` et `pg_restore`. Les programmes doivent être dans le chemin de recherche ou dans le dossier `TEMPO_PG_BIN`. Exécuter avec un compte ordinaire. `TEMPO_CHROME` permet d’indiquer le chemin du navigateur.

La commande construit les exécutables de test, rejoue les tests sans service, puis initialise son propre cluster temporaire sur `127.0.0.1`. Le premier passage des migrations installe le schéma. Le second doit appliquer zéro changement. Le lanceur exécute ensuite les tests de base en série, dont la première installation avant les parcours applicatifs. Il ferme le cluster et supprime ses données. Prévoir explicitement l’autorisation de cette écoute. Le navigateur fonctionne par descripteurs de fichiers et charge les pages depuis le routeur en mémoire.

Les essais produisant des images peuvent aussi se lancer avec `tempo capture-screens --mobile --out DOSSIER`, `tempo capture-team-screens --mobile --out DOSSIER` et `tempo capture-docs --out DOSSIER`. Ces commandes créent une base dédiée dans un cluster local de développement et la retirent ensuite. Ne pas les lancer contre un environnement partagé.

## Développement avec une base persistante

Injecter les variables du processus au moyen du gestionnaire local de secrets. L’application lit `DATABASE_URL`, `TEMPO_ENV` et `APP_BASE_URL`. Le serveur ne charge pas automatiquement un fichier de configuration du répertoire courant.

1. Choisir `dev` et une origine locale explicite correspondant au navigateur. Le gestionnaire facultatif `tempo devdb` attend un compte et une base nommés `tempo`, un mot de passe fourni et une adresse locale. Son port par défaut est 54330. Les opérations `start`, `stop` et `status` visent le cluster du projet dans `.devdb`.
2. Sur la base locale autorisée, exécuter `tempo migrate-dev-db`. Le binaire est disponible dans `target/debug` après compilation.
3. Pour la démonstration, utiliser une base vierge et une autorité locale. Fournir `DEV_SEED_PASSWORD` à l’exécution, de 10 à 128 unités UTF-16, puis utiliser `tempo seed`. Les 13 profils, équipes et demandes de NovaTech sont fictifs. L’initialisation ne purge aucune donnée existante.
4. Si l’écoute web est autorisée, lancer `tempo serve`. L’origine de développement doit correspondre à l’adresse et au port. Pour changer le port, régler `PORT` et l’origine ensemble. La vitrine est facultative via `TEMPO_PUBLIC_LANDING=1`.
5. Arrêter le processus web et toute base locale dont on a la charge après usage.

## Modifier le métier

Partir d’un cas observable. Écrire le test de règle au voisinage de la fonction pure. Ajouter un scénario à `tests/http.rs` ou à son module thématique pour les contrats HTTP, permissions, transactions et rejouabilité. Réutiliser les méthodes de `tests/support`. Pour une interaction, intégrer une vérification dans le navigateur de `rust/web/commands/capture`. Le fichier [validation-rust.md](validation-rust.md) relie les anciens scénarios aux contrôles de la branche.

Les scripts de migration sont numérotés et leurs sommes sont vérifiées. Tester chaque évolution sur une base locale jetable suffixée `_test`. Le contrôle du journal rejette les migrations inconnues, interrompues, dupliquées, modifiées ou appliquées en désordre. Toute remise à zéro est une opération distincte et destructive. Ne jamais la faire sur une base partagée.

## Vérifier une modification d’interface

Le calendrier sépare le choix de période et l’affichage dans `rust/calendar.rs`. Le serveur prépare les droits et les dates dans `rust/web/calendarpage.rs`, puis le HTML des grilles dans `rust/web/calendarpage/views.rs`. Le client `rust/client/calendar.rs` gère les raccourcis et l’ancrage horizontal. L’instant injecté par le banc de rendu reste une extension interne à la requête.

1. Fixer la date, le fuseau, les données fictives et les droits. Comparer les mêmes états ouverts ou fermés, avec le même focus et les polices chargées.
2. Essayer les cinq périodes de **Planning** et **Frise compacte** en clair et sombre, sur un téléphone étroit et un grand écran. Contrôler les lignes sous le premier écran, les noms longs, les deux demi-journées et la première semaine partielle.
3. Déplacer la grille aux deux extrémités puis activer **Aller à aujourd’hui** au clavier lorsque la commande existe. Mesurer l’alignement de la première cellule visible avec le bord de la colonne fixe et vérifier que le jour actif est visible en entier.
4. En **Calendrier** et **Carte de chaleur**, déplacer le focus avec les flèches et ouvrir une date. Vérifier le jour obtenu et la confidentialité des données.
5. Pour les formulaires, ouvrir, annuler puis rouvrir. Une note de refus de compte ne doit pas être reprise à la réouverture ni effacer la note d’approbation. Déplier le catalogue familial ou examiner une correction de pointage ne doit déclencher aucune écriture métier.

Les tests HTTP de `tests/http.rs` couvrent notamment `calendar_displays_markers_and_privacy`, `calendar_selection_and_night_planning`, `calendar_today_follows_the_local_midnight_in_paris` et les deux scénarios `april_period_`. Les mesures de lisibilité et les interactions ci-dessus complètent ces tests.

## Mettre à jour l’aide intégrée

Les guides Markdown du dépôt et les documents intégrés sont deux sources distinctes. Modifier le guide concerné et les blocs typés de `docs/centre/`. Garder les références de section stables. Aligner le titre, le résumé et le slug de chaque guide avec `sommaire.json`.

`rust/web/help.rs` embarque les fichiers et les quatre captures autorisées. Après modification, recompiler le binaire et exécuter `cargo test --locked all_sections_and_screenshots`. Ce test attend neuf documents et 103 sections. Si le nombre de sections change volontairement, mettre à jour le contrôle associé. Le scénario PostgreSQL `docs_and_calendar_preferences_obey_live_rights` vérifie aussi le refus d’accès aux documents et aux images. Vérifier enfin la navigation sur mobile et l’impression.

## Maintenir les dépendances

Le verrou Cargo fixe les versions du serveur, du moteur et de l’interface. Après une mise à jour, exécuter `cargo audit --deny warnings` avec une base RustSec récente et rejouer la vérification complète. Le pilote PostgreSQL de SQLx active uniquement le support JSON. Les noms d’import `chrono` et `chrono_tz` désignent les paquets `sad-chrono` et `sad-chrono-tz` déclarés dans le manifeste.

Le module `rust/web/civil.rs` conserve le type natif des colonnes. Une date SQL compte les jours depuis le 1er janvier 2000, un horodatage sans fuseau compte les microsecondes depuis minuit à cette date. Le métier fixe le fuseau avant toute écriture. Les conversions contrôlent les bornes, les valeurs absentes et la distinction des deux types. Le test `postgres_civil_dates_and_microseconds` compare le résultat au texte produit par PostgreSQL.
