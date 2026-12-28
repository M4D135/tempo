# Déploiement VPS

Le VPS héberge trois environnements indépendants derrière un proxy partagé. Chaque mise en service exige une autorisation explicite et une sauvegarde vérifiée.

Pour une nouvelle installation indépendante, choisir le [guide du lanceur Linux connecté](deployment/linux/Tempo-guide-de-deploiement.pdf) ou le [guide des services séparés](deployment/services/Tempo-guide-administration.pdf). Les instructions ci-dessous concernent le VPS à proxy partagé.

## Topologie

Le compte Linux d’exploitation utilise le répertoire `/home/ddd/apps/tempo`. Les dépôts de construction et de tâches y sont séparés. Les versions applicatives sont immuables. Les liens sous `current` désignent la version active de chaque environnement. Les unités utilisateur systemd lancent le binaire de cet environnement avec `serve`. Les données et paramètres privés restent hors du dépôt.

## Proxy partagé

La commande `tempo vps validate-vhost CHEMIN` vérifie le candidat Caddy. Les routes internes d’identité ne doivent pas être exposées. La suppression de la protection DEV exige les preuves d’identité et de transition. La commande `tempo vps apply-vhosts` agit sur le proxy partagé et nécessite une fenêtre d’exploitation autorisée.

## Choix de la base

Le formulaire de connexion envoie un POST à l’une des routes du proxy `/__tempo/environment/dev`, `/__tempo/environment/staging` ou `/__tempo/environment/prod`. Le proxy pose un cookie de sélection pour huit heures ou le supprime pour la production. Vérifier l’origine, le nom de cookie et la cible PostgreSQL de chaque processus.

## Préparer et installer une version

Vérifier le commit source, les migrations additives, la place libre, les limites de ressources et la capacité de restauration. Le déploiement depuis le Mac est une opération de publication explicite. La commande `tempo vps deploy-from-mac` travaille sur une branche principale propre et pousse son contenu. Ne jamais l’utiliser pour une simple vérification.

Sur le serveur, `tempo vps install` contrôle les sources, compile, vérifie les tests et la restauration puis active dans l’ordre DEV, STAGING et PROD. Les options `--provision-only` et `--initialize-prod` sont réservées au provisionnement et à la toute première installation. Ne jamais initialiser une production utilisée.

## Sauvegardes et restauration

La commande `tempo vps backup` produit un jeu vérifiable pour les trois environnements. `tempo vps restore-test` contrôle la restauration sur une copie. `--migrate` éprouve aussi les migrations de la version cible sur cette copie. L’option `--expect-empty` est réservée au contrôle d’une installation vierge.

## Retour arrière

Conserver la dernière version validée, la preuve du schéma et les sauvegardes. Une erreur pendant l’activation déclenche la remise en place des liens et unités concernés. La compatibilité du binaire précédent avec le schéma actif doit être établie avant tout retour applicatif. Une restauration de données est une opération distincte, à préparer et autoriser séparément.

## Contrat des bases

La topologie VPS utilise PostgreSQL local sur le port 55440 avec `tempo_dev`, `tempo_staging` et `tempo_prod`. Les comptes, paramètres de session, téléversements et secrets restent séparés. Les droits de migration sont distincts des droits courants du serveur.

## Exploitation

Conserver les tâches métier en production uniquement. `tempo vps assert-active-source` contrôle la révision active, `tempo vps sync-jobs-checkout` réaligne la copie des tâches sous verrou. Les services de sauvegarde sont distincts des tâches métier. Les unités et minuteurs de référence sont dans `deploy/vps/`.

## Rafraîchir DEV

La commande opérateur `tempo vps refresh-dev-from-prod` remplace DEV. Elle exige une sauvegarde préalable, une copie isolée et le traitement des données personnelles et des files de livraison. Vérifier la séparation des clés, les identités locales et l’absence de destinataires réels. Ne jamais transmettre un dump de production au navigateur.
