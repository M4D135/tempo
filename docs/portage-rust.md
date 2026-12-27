# Portage de Tempo en Rust

La révision de référence est `07afb3bcd605c980775a0c04abd1fc6873133b36`. Le serveur, les pages, les interactions du navigateur, les traitements métier, les tâches, les opérations de maintenance et les tests sont désormais construits depuis les sources Rust avec Cargo. Le navigateur utilise la liaison produite par wasm-bindgen et son appel d’initialisation. Cette liaison est générée et embarquée dans le binaire. Les styles, illustrations, polices, documents, données de référence, migrations SQL et définitions de services gardent leur format propre.

## Retrouver un point d’entrée

| Besoin | Commande ou emplacement |
| --- | --- |
| Compiler | `cargo build --locked --release --bin tempo` |
| Tests sans service | `cargo test --locked` |
| Tests PostgreSQL et Chrome | `tempo verify --browser` depuis la racine d’une copie de développement |
| Serveur | `tempo serve` |
| Cluster privé de développement | `tempo devdb start`, `status`, `stop` |
| Migrations | `tempo migrate-dev-db` pour la base locale, `tempo migrate` pour les scripts versionnés |
| Jeu fictif | `tempo seed` dans une base de développement vierge |
| Contrôle des migrations candidates | `tempo check-migrations --applied FICHIER` avec un nom de migration déjà appliquée par ligne |
| Contrôle du journal et des soldes | `tempo preflight-t4-integrity`, `tempo check-closed-accounts` |
| Vérification des scénarios de charge | `tempo benchmark`, `tempo benchmark-volume` sur base de test dédiée |
| Captures | `tempo capture-screens`, `tempo capture-team-screens`, `tempo capture-docs` |
| Tâches | `rust/jobs.rs`, `rust/web/tasks.rs`, `rust/services/scheduler.rs` |
| Installation Linux et services | `tempo linux`, `tempo services`, [guide Linux](deployment/linux/README.md) |
| Opérations du VPS | `tempo vps`, [procédures et limites](deployment.md) |
| Détail des tests | [Index de validation](validation-rust.md) |

Ces commandes décrivent les points d’entrée de l’exécutable. Les opérations sur les bases, les services, les réseaux et les machines distantes doivent rester dans leur périmètre d’autorisation. Le [guide de développement](guide-developpement.md) décrit les prérequis et le comportement de la vérification.

## Contrats de conservation

- Les scripts SQL déployés sont repris à l’identique. Le moteur de migration lit le journal existant, vérifie les empreintes et sérialise les applications concurrentes. Chaque nouvelle migration est transactionnelle.
- Les mouvements passent par le grand livre. Une décision, une restitution, un crédit et une notification possèdent leurs propres mécanismes de rejouabilité. Le serveur fixe le locataire et vérifie les droits avant chaque opération sensible.
- Les comptes, soldes et données de production restent en place. La validation locale s’effectue uniquement sur des données de démonstration et des clusters temporaires. Une vérification sur copie restaurée est requise avant une mise en service réelle.
- Les API historiques ont conservé leurs chemins et leurs verbes. Les formulaires HTML utilisent des routes explicites. Le statut d’un contrôle de routage ne démontre à lui seul ni le contenu de chaque réponse ni la parité visuelle.
- La commande optionnelle de préparation de spécifications repose sur un outil de mémoire externe et exige une demande distincte. L’application et ses tests n’en ont pas besoin.

## Comparer les réponses des deux versions

La navigation HTML et les appels de données ont des contrats distincts. Pour les ajustements et certaines vues d’équipe, un navigateur authentifié peut recevoir une page de repli avec un statut 200. Le contenu doit alors indiquer que la page est introuvable ou inaccessible et ne doit révéler aucune donnée réservée. Les tests de navigation vérifient également le refus des écritures. Pour les redirections, relever le chemin et le statut de chaque étape. Certaines pages historiques demandaient une navigation dans le document HTML déjà envoyé.

Pour comparer les exports du journal, partir du même état avant chaque lecture. Chaque export autorisé ajoute une trace. Vérifier aussi sa présence et son contenu. Les champs `uptime` et `generatedAt` dépendent de l’horloge de chaque processus. Vérifier la durée de fonctionnement et l’instant de génération séparément des données métier, sans remplacer ces valeurs dans le service.

Le test navigateur de configuration vérifie aussi l’aperçu d’un profil, sa fermeture sans modification, puis son application au formulaire sans enregistrement. Pour le calendrier, vérifier conjointement le libellé de la période, l’équipe, les deux demi-journées et la sélection au clavier ou à la souris. Lorsque les effectifs sont filtrés à l’écran, les seuils de couverture restent calculés sur l’ensemble de l’équipe autorisée.

## Différences à connaître

Le rapprochement Excel accepte un fichier de 2 Mo au maximum. Cette limite reprend celle des actions historiques d’inspection et de comparaison. Leur écran indiquait à tort 5 Mo, qui est la limite de l’import initial du planning. En mode interactif, sélectionner un fichier déclenche l’aperçu. Toute modification du format, des colonnes, de la légende ou de la période exige une nouvelle confirmation avant la comparaison. L’aperçu dans un deuxième onglet reste disponible sans WebAssembly.

Les écrans sont rendus côté serveur par Maud et enrichis par le client Rust. La sélection des demi-journées, la palette de commandes, les étapes de saisie et la reprise de pointage fonctionnent dans le navigateur. Les imports de personnel et de planning conservent le fichier sélectionné dans la page jusqu’à la confirmation. Le serveur vérifie son empreinte à chaque étape. Sans le client WebAssembly, il faut sélectionner le même fichier à chaque envoi. Les documents PDF du calendrier utilisent des pages matricielles. Une identité partagée sans version vérifiable est refusée dès la connexion. Le jeu de démonstration demande un mot de passe explicite.

Le fonctionnement en conditions réelles de Docker, systemd, du proxy, du support hors ligne, des transferts hors site, du fournisseur SSO, du SMTP et des appels externes au catalogue scolaire doit être qualifié séparément. Ne pas déduire une autorisation de mise en production des seuls essais locaux.
