# Maintenance

Contrôles en lecture, gestion des tâches, sauvegardes et traitement des incidents.

## Reconnaître le contexte

Sur le [VPS partagé](deployment.md), DEV, STAGING et PROD exécutent une même version. Le lien unique `current` pointe sur la livraison active. Relever `current/source-commit` et vérifier la concordance avec `repo-jobs` via `./current/prod/tempo vps assert-active-source` depuis le répertoire d’exploitation. Chaque environnement conserve ses données et ses paramètres.

Une installation par [lanceur Linux](deployment/linux/INSTALLATION.md) utilise les commandes `linux instance` et son propre répertoire d’état. Pour les [services séparés](../deploy/services/README.md), repérer les volumes, la base et l’ordonnanceur de l’instance concernée.

## Changer de version

Sur le VPS, la livraison standard publie `main` et met à jour les trois environnements. Vérifier les autorisations, l’espace, le schéma et la compatibilité avec la version de repli. Conserver un point de reprise **avant toute migration**. La sauvegarde interne de l’installation arrive après les migrations DEV et STAGING.

Après la bascule, comparer le code source actif, la copie des tâches et les unités. Vérifier les bases, les réponses de santé et les minuteurs séparément. Une publication Git peut avoir réussi alors que le site sert encore la version précédente. Une erreur de synchronisation des tâches peut aussi survenir après le redémarrage du web.

## Sauvegardes

Contrôler l’âge, les empreintes, les accès et la présence des dumps et des téléversements. Pour le VPS, `tempo vps backup` crée un jeu pour les trois environnements. `tempo vps restore-test` vérifie les trois archives de téléversements et restaure le dump PROD dans une base temporaire. Tester séparément les dumps DEV et STAGING si leur restauration doit être démontrée. L’option `--migrate` applique à la copie les migrations du binaire exécuté.

Conserver une copie indépendante du serveur. Le transfert hors site par `tempo vps backup-offsite` a besoin d’une destination et d’une configuration explicites.

## Tâches

Les calendriers et noms d’opération sont dans `rust/jobs.rs`. Contrôler les dernières exécutions, les retards, les erreurs et la durée. L’activation d’un minuteur se décide séparément. Éviter les déclenchements concurrents par deux ordonnanceurs. Utiliser `tempo email-outbox-status` pour les compteurs d’envoi et `tempo retention --dry-run` avant toute purge.

### Clôture annuelle

Lorsque la planification est active, `closeout` lance `close-year` **chaque jour à 04 h 05, heure de Paris**. L’horaire de référence ne prouve pas l’activation. Vérifier le minuteur du serveur, le planificateur Compose ou le CronJob Kubernetes suivant l’installation. Dans les services séparés de production, la clôture fait partie des neuf tâches automatiques. Seule la recharge requiert une activation supplémentaire dans ce mode. Sur un serveur dédié Linux avec systemd, la première installation standard active les douze minuteurs, dont la recharge et les deux tâches de sauvegarde et de restauration. Une mise à jour conserve la sélection enregistrée. Chaque programme de recharge reste à activer séparément dans l’application.

Au passage du traitement, la date civile de chaque organisation détermine si elle commence un nouvel exercice. Un exercice débutant le 1er avril à Paris déclenche la clôture de 2026 le 1er avril 2027. Le 1er janvier et le 2 avril ne déclenchent aucune clôture pour cette organisation. Aucun rattrapage historique n’est implicite. Distinguer le journal du passage quotidien (`JobRun`) des clôtures par organisation et exercice (`CloseoutRun`). Un aperçu ou une commande limitée à une organisation ou à une année ne constitue pas un passage automatique.

## Diagnostic

La sonde `/api/ready` indique que le processus web répond. Pour vérifier aussi PostgreSQL, interroger `/api/health`. Le serveur accorde deux secondes à l’obtention d’une connexion et à la requête de contrôle réunies. Une erreur ou un dépassement produit une réponse HTTP 503. Si `/api/ready` répond en 200 mais que `/api/health` renvoie un 503, vérifier la disponibilité de PostgreSQL, les connexions occupées et les requêtes en attente avant de redémarrer le web. Cette limite ne change pas les délais des requêtes métier.

Comparer l’environnement attendu avec la réponse de `/api/ready`, puis contrôler `/api/health` qui interroge PostgreSQL. Relever le statut et l’identifiant de requête. Vérifier l’espace du volume, l’état de l’unité, le journal de migrations et le dernier passage des tâches. Ne pas copier de données personnelles dans un rapport.

### Vérifier la rétention

Dans **Rétention RGPD**, rapprocher la **Prévisualisation de la purge** des **Dates limites de suppression**. Vérifier le fuseau affiché et la date civile des jours de travail. **Dernières purges** reprend jusqu’à cinq opérations enregistrées pour l’organisation. Comparer les volumes au journal de la tâche. La consultation et la simulation ne suppriment rien. Toute suppression réelle requiert une décision distincte.

### Recette après mise à jour

Sur des données fictives, dans une instance isolée et sans courrier sortant, effectuer les contrôles suivants.

| Parcours | Résultat attendu |
| --- | --- |
| Planning et frise compacte sur téléphone et ordinateur | Les noms longs restent lisibles. Les demi-journées suivent la hauteur des rangées. Au mois, le premier jour entier reste à côté des noms au retour à aujourd’hui. Sur l’année, les semaines restent accessibles. |
| Carte de chaleur | Le jour ouvert correspond à la case sélectionnée, y compris au clavier. |
| Demande de compte | Annuler le refus puis le rouvrir affiche une note interne vide. La note d’approbation est conservée. La demande reste en attente. |
| Catalogue des événements familiaux | Ouvrir puis annuler la confirmation conserve les types et les politiques. |
| Correction de pointage | La comparaison avant transmission ne crée aucune demande. L’historique d’origine reste disponible après une correction approuvée. |

## Incident

Suspendre les écritures affectées. Préserver les preuves et les sauvegardes. Distinguer une erreur de binaire, de schéma, de droits ou de données. Le retour applicatif ne corrige pas un schéma incompatible. Toute restauration réelle doit être préparée sur une copie et autorisée.

## Contrôles métier

Les contrôles de clôture et de cohérence passent par `tempo check-closed-accounts` et `tempo preflight-t4-integrity`. Utiliser les aperçus et les confirmations de l’administration pour les crédits groupés, acquisitions, départs et décisions. Ne pas rejouer une écriture dont l’issue est inconnue avant d’avoir examiné sa clé de reprise.

## À protéger

Ne pas modifier une migration déployée, partager des secrets entre environnements, désactiver une garde d’organisation, transmettre un journal privé ou restaurer directement sur une base en service. Les opérations de remise à zéro requièrent la demande contrôlée, l’environnement exact et le journal opérateur.

## Vérifier un exercice qui commence le 1er avril

Sur une organisation fictive neuve, régler le début d’exercice avant de créer les comptes de congés. Le gestionnaire habilité peut alors enregistrer le 1er avril. Un compte existant ou une clôture suffit ensuite à bloquer le changement de période.

Avec quatre jours crédités sur chacun des deux exercices, soumettre une demande du 31 mars 2027 après-midi au 1er avril 2027 matin. Prévoir deux jours travaillés au calendrier.

| Étape | Exercice 2026 | Exercice 2027 |
| --- | --- | --- |
| Soumission | 0,5 j réservé | 0,5 j réservé |
| Approbation | 0,5 j consommé, réservation levée | 0,5 j consommé, réservation levée |
| Annulation approuvée | 4 j disponibles | 4 j disponibles |

L’historique civil 2027 présente une seule demande d’un jour. Vérifier les dates des exports, les écritures de chaque exercice et le journal des décisions. Les deux tests HTTP PostgreSQL de préfixe `april_period_` dans `tests/http.rs` reproduisent ce scénario et le verrouillage par clôture seule.
