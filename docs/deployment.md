# Déployer Tempo sur le VPS partagé

DEV, STAGING et PROD exécutent **la même version de Tempo** derrière un proxy partagé. Chaque environnement conserve sa base, ses comptes, ses sessions et ses téléversements. Une livraison standard publie `main` et met à jour les trois environnements. Obtenir l’autorisation pour ces deux opérations et vérifier le retour arrière avant de commencer.

Pour une instance indépendante, suivre le [guide du lanceur Linux](deployment/linux/Tempo-guide-de-deploiement.pdf) ou le [guide des services séparés](deployment/services/Tempo-guide-administration.pdf). Chacun possède ses propres procédures de sauvegarde et de mise à jour.

Pour le profil K3s à trois nœuds, suivre la [fiche SI et les contrôles de reprise](deployment/services/97819f3/README.md). Ce profil est destiné aux installations indépendantes. Le VPS partagé conserve ses services systemd.

## Repérer la version active

Le compte d’exploitation travaille dans `/home/ddd/apps/tempo`. Les sources de construction sont dans `repo-work`, celles des tâches dans `repo-jobs`. Le lien unique `current` pointe sur une livraison sous `releases`. Les unités utilisateur systemd lancent le binaire de chaque environnement avec `serve`. Les données et paramètres privés restent hors du dépôt.

Avant et après la livraison, depuis le répertoire d’exploitation du serveur, relever la révision active puis vérifier sa concordance avec la copie des tâches. La deuxième commande exige le binaire de production actif.

```sh
cat current/source-commit
./current/prod/tempo vps assert-active-source
```

Le serveur PostgreSQL local écoute sur le port 55440. Contrôler les cibles `tempo_dev`, `tempo_staging` et `tempo_prod`. Les droits du compte de migration sont distincts des droits courants du serveur.

## Protéger les données avant la livraison

Vérifier l’espace disponible, les limites de ressources et la compatibilité des migrations avec le binaire précédent. Relever la version de repli, les unités, la configuration du proxy et la date du dernier essai de restauration. Garder les références des clés dans le coffre.

Pendant la fenêtre autorisée, créer un point de reprise **avant toute migration**, y compris en DEV et STAGING. Depuis le répertoire d’exploitation du serveur, exécuter chaque commande séparément et arrêter au premier échec.

```sh
./current/prod/tempo vps backup
./current/prod/tempo vps restore-test
```

Conserver l’horodatage renvoyé par `backup`. Pour chaque environnement, vérifier la présence du dump PostgreSQL, de l’archive des téléversements et de leurs empreintes. Protéger une copie indépendante du serveur.

`restore-test` contrôle les trois archives de téléversements et restaure le dump **PROD** du dernier jeu retenu dans une base temporaire. Cette opération ne démontre pas la restauration des dumps DEV et STAGING. Si leur reprise fait partie de la recette, l’éprouver séparément sur des cibles isolées. L’option `--migrate` applique à la copie les migrations embarquées dans le binaire exécuté. Réserver `--expect-empty` à une installation vierge.

## Publier et activer la version

1. Sur le Mac, confirmer la révision testée, la branche `main` propre, la destination de publication et le périmètre autorisé. `tempo vps deploy-from-mac` pousse `main` avant d’actualiser les sources du serveur. Un échec ultérieur peut donc laisser la publication Git en avance sur la version active.
2. Le déploiement appelle `tempo vps install` sur le serveur. Celui-ci vérifie les sources, construit et teste la version, puis valide la configuration Caddy. Il migre DEV et STAGING avant de créer sa sauvegarde interne. Conserver le point de reprise préalable.
3. Le programme teste la restauration et les migrations sur une copie de PROD. Après succès, il migre PROD, contrôle son état puis bascule `current`. Il redémarre DEV, STAGING et PROD dans cet ordre et contrôle leur santé, le proxy puis la réponse HTTPS de production.
4. Après activation, vérifier la synchronisation de `repo-jobs`, les unités, les minuteurs et la révision de `current/source-commit`. Si la synchronisation seule a échoué, contrôler d’abord la version active. La commande `tempo vps sync-jobs-checkout` réaligne la copie des tâches sous verrou.

Ne pas relancer manuellement `install` si la commande Mac a terminé la livraison. Réserver `--provision-only` à la préparation de l’hôte et `--initialize-prod` au tout premier démarrage d’une production vide.

## Vérifier le routage et les écrans

Le formulaire de connexion envoie un POST à `/__tempo/environment/dev`, `/__tempo/environment/staging` ou `/__tempo/environment/prod`. Pour DEV et STAGING, le proxy pose le cookie `tempo_runtime` pendant huit heures. Pour PROD, il le supprime. Vérifier la cible effective de chaque session et de chaque processus sans enregistrer les cookies.

- Vérifier le statut HTTP 200 et le champ `environment` attendu de `/api/health`. Sans sélection, la réponse publique doit annoncer `prod` et `ok`.
- En recette sur données fictives, ouvrir **Calendrier** sur ordinateur et mobile. Vérifier les noms en semaine, les deux demi-journées et la première date visible dans le planning mensuel. Revenir à aujourd’hui après défilement. En carte de chaleur, contrôler qu’une date ouvre le bon jour.
- Vérifier les droits d’un salarié puis d’un responsable. En production, limiter le contrôle aux accès et consultations autorisés. Réserver les écritures de test à une copie isolée sans courrier sortant.

Le contrôle `tempo vps validate-vhost CHEMIN` vérifie le candidat Caddy. Les routes internes d’identité doivent rester inaccessibles depuis l’extérieur. La levée de la protection DEV exige les preuves d’identité et de transition. `tempo vps apply-vhosts` modifie le proxy partagé et relève d’une opération autorisée distincte.

## Traiter un échec et revenir en arrière

- **Avant la bascule**, comparer la révision publiée à la révision active et relever les migrations déjà appliquées. Conserver les preuves du dernier point de reprise.
- **Pendant l’activation**, le programme tente de rétablir les liens, fichiers et unités concernés en cas d’échec. Vérifier le résultat sur les trois environnements. Ce mécanisme n’annule ni la publication Git ni les migrations SQL.
- **Après l’activation**, un incident sur les tâches peut survenir alors que le web tourne déjà sur la nouvelle version. Vérifier séparément la santé, la révision du web et celle des tâches avant toute relance.
- **Si le schéma est incompatible**, maintenir les écritures suspendues et faire autoriser la restauration coordonnée des bases, fichiers et clés du point retenu. Évaluer les données saisies depuis ce point. Refaire les contrôles de santé, de droits et de persistance avant réouverture.

Conserver les tâches métier en production uniquement. Les services de sauvegarde sont distincts. Les unités et minuteurs de référence sont dans [deploy/vps](../deploy/vps/).

## Rafraîchir DEV

La commande `tempo vps refresh-dev-from-prod` remplace DEV. Elle exige une sauvegarde préalable, une copie isolée et le traitement des données personnelles et des files de livraison. Vérifier la séparation des clés, les identités locales et l’absence de destinataires réels. Ne jamais transmettre un dump de production au navigateur.
