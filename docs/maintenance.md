# Maintenance

Contrôles en lecture, gestion des tâches, sauvegardes et traitement des incidents.

## Reconnaître le contexte

Identifier le site, la révision et l’environnement avant toute opération. Sur le VPS, le binaire sous `current/prod` correspond à la version active. Les commandes `vps` contrôlent le compte et les chemins autorisés. Pour une instance Linux autonome, utiliser la famille `linux instance` et son répertoire d’état privé.

## Changer de version

Suivre le guide de déploiement. Vérifier le schéma, les migrations, l’espace disque, la sauvegarde restaurée et les identifiants de livraison. Installer et vérifier les environnements de validation avant la production. Conserver les preuves d’activation.

## Sauvegardes

Contrôler l’âge, la complétude, les empreintes et les droits des archives. Tester la restauration dans une copie avec `tempo vps restore-test`. Une sauvegarde de la base seule ne remplace pas les téléversements. Le transfert hors site par `tempo vps backup-offsite` a besoin d’une destination et d’une configuration explicites.

## Tâches

Les calendriers et noms d’opération sont dans `rust/jobs.rs`. Contrôler les dernières exécutions, les retards, les erreurs et la durée. L’activation d’un minuteur se décide séparément. Éviter les déclenchements concurrents par deux ordonnanceurs. Utiliser `tempo email-outbox-status` pour les compteurs d’envoi et `tempo retention --dry-run` avant toute purge.

## Diagnostic

Comparer l’environnement attendu avec la réponse de `/api/ready`, puis contrôler `/api/health` qui interroge PostgreSQL. Relever le statut et l’identifiant de requête. Vérifier l’espace du volume, l’état de l’unité, le journal de migrations et le dernier passage des tâches. Ne pas copier de données personnelles dans un rapport.

## Incident

Suspendre les écritures affectées. Préserver les preuves et les sauvegardes. Distinguer une erreur de binaire, de schéma, de droits ou de données. Le retour applicatif ne corrige pas un schéma incompatible. Toute restauration réelle doit être préparée sur une copie et autorisée.

## Contrôles métier

Les contrôles de clôture et de cohérence passent par `tempo check-closed-accounts` et `tempo preflight-t4-integrity`. Utiliser les aperçus et les confirmations de l’administration pour les crédits groupés, acquisitions, départs et décisions. Ne pas rejouer une écriture dont l’issue est inconnue avant d’avoir examiné sa clé de reprise.

## À protéger

Ne pas modifier une migration déployée, partager des secrets entre environnements, désactiver une garde d’organisation, transmettre un journal privé ou restaurer directement sur une base en service. Les opérations de remise à zéro requièrent la demande contrôlée, l’environnement exact et le journal opérateur.
