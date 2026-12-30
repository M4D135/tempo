# Tempo

Tempo gère les congés, les soldes, les horaires et le pointage d’équipes. L’application se compile avec Cargo. Le binaire sert les pages, les API et les fichiers publics. Il exécute aussi les migrations, les tâches et les commandes d’administration.

Pour commencer, consultez le [guide utilisateur](docs/guide-utilisateurs.md) ou le [guide d’administration](docs/guide-administration.md). Les personnes habilitées retrouvent ces parcours dans **Administration → Documentation**. Les guides intégrés sont embarqués à la compilation.

## Choisir une installation

| Infrastructure | Livraison | Première vérification |
| --- | --- | --- |
| Machine Linux dédiée, installation connectée | [Lanceur autonome `.sh`](docs/deployment/linux/INSTALLATION.md) et [guide illustré](docs/deployment/linux/Tempo-guide-de-deploiement.pdf) | Vérifier le SHA-256 puis lancer `--verify-bundle` |
| Conteneurs gérés séparément sur Linux amd64 | [Archive des services](deploy/services/README.md) et [guide PDF](docs/deployment/services/Tempo-guide-administration.pdf) | Vérifier les sommes puis lancer `./tempo services test-pack .` |
| SI avec K3s sur trois nœuds Linux amd64 | [Kit 97819f3 et limites de la recette](docs/deployment/services/97819f3/README.md) et [fiche SI](docs/deployment/services/97819f3/Services-SI/Fiche-SI-conteneurs.pdf) | Vérifier le ZIP, les trois nœuds, le volume partagé et la réplication PostgreSQL |

Le lanceur embarque le paquet source et l’outil Rust. La construction des images nécessite un accès réseau. Le pack par services inclut les images de l’application et de PostgreSQL, et fonctionne avec Compose ou Kubernetes. Pour mettre à jour un site existant, conserver ses volumes et ses secrets, tester la restauration et examiner les migrations avant de changer de version.

## Prise en main

Prévoir Rust stable avec l’édition 2024, la cible WebAssembly, un compilateur C et PostgreSQL. La version utilisée pour la recette est Rust 1.96.1. La compilation intègre le module du navigateur, les styles, les polices, les guides et les migrations SQL.

```console
rustup target add wasm32-unknown-unknown
cargo build --locked --bin tempo
cargo test --locked
```

Le dernier contrôle s’exécute sans serveur. Pour une vérification complète sur machine de développement, `target/debug/tempo verify --browser` démarre une base PostgreSQL jetable sur la boucle locale, rejoue les migrations et les tests, puis la supprime. Chrome communique par tubes avec le routeur en mémoire. La commande requiert l’autorisation d’ouvrir le port de la base locale. Les détails et prérequis sont dans le [guide de développement](docs/guide-developpement.md).

## Exécution

La configuration vient de l’environnement du processus. Injecter les valeurs confidentielles par le mécanisme de secrets de la machine. Les trois paramètres à vérifier en premier sont `TEMPO_ENV`, `DATABASE_URL` et `APP_BASE_URL`. Une URL publique doit correspondre à l’origine du navigateur. Sur poste de développement en HTTP, préciser explicitement une origine locale. Les sessions et les fichiers téléversés doivent rester propres à chaque environnement.

| Commande du binaire | Effet |
| --- | --- |
| `migrate` | Applique les migrations manquantes et vérifie le journal existant. |
| `seed` | Initialise une base locale de développement vierge avec le jeu fictif NovaTech. |
| `serve` | Lance le serveur sur `HOSTNAME_TEMPO` et `PORT`, par défaut `127.0.0.1` et `3000`. |
| `verify` | Compile les tests et les exécute, y compris les scénarios PostgreSQL sur une base isolée. |
| `retention --dry-run` | Calcule les volumes concernés par la politique de conservation. |

Ne lancer les opérations qui démarrent un service ou modifient une base que dans le périmètre autorisé. Le démarrage web n’applique aucune migration. Le répertoire [prisma/migrations](prisma/migrations) conserve le chemin, le nom et les octets des migrations historiques. L’exécution est assurée par Rust et SQLx.

## Fonctionnalités

- Demande en cinq étapes, brouillons, relais, approbations, délégations, annulation et raccourcissement.
- Soldes, acquisition, rattrapage, reports, ajustements, clôture, droits et projections.
- Calendrier d’équipe de la semaine à l’année, planning par personne, frise compacte, calendrier mural, liste et carte de chaleur. Jours fériés, vacances scolaires, couverture, événements et abonnements iCalendar.
- Configuration des cycles, simulations, publication, échanges, compétences et cahier de relève.
- Badgeuse, comparaison avant correction, bilan hebdomadaire ou mensuel et suivi des présences.
- Messagerie, notifications, profils, permissions, identités partagées et connexion fédérée.
- Imports, rapprochements Excel, exports CSV, XLSX, PNG, PDF et données personnelles.

## Documentation

| Besoin | Lecture |
| --- | --- |
| Utiliser Tempo | [Guide utilisateur](docs/guide-utilisateurs.md) et [guide d’administration](docs/guide-administration.md) |
| Développer | [Architecture](docs/architecture.md), [règles métier](docs/business-rules.md), [guide de développement](docs/guide-developpement.md) et [conventions](AGENTS.md) |
| Vérifier le portage | [Périmètre et limites](docs/portage-rust.md) et [correspondance des contrôles](docs/validation-rust.md) |
| Exploiter | [Maintenance](docs/maintenance.md), [VPS](docs/deployment.md), [Linux](docs/deployment/linux/README.md) et [pack services](deploy/services/README.md) |
| Retrouver un sujet | [Index de la documentation](docs/README.md) |

Les sources applicatives du serveur et du navigateur sont en Rust. Cargo produit la liaison JavaScript standard de WebAssembly avec wasm-bindgen, y compris l’appel d’initialisation. Le binaire embarque ces octets. L’interface dispose aussi d’un rendu HTML côté serveur. Les migrations, styles, manifestes, polices sous licence et illustrations restent dans leurs formats respectifs.
