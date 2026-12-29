# Tempo • Déploiement par services

Ce pack équipe **une instance neuve**. Le PDF donne le parcours complet. Utilisez les commandes de ce fichier depuis le dossier extrait. Remplacez les noms d’exemple et arrêtez la procédure à la première erreur. Les deux parcours utilisent la même image. Choisissez Kubernetes **ou** Compose pour une instance.

## Déploiement sur Proxmox VE

Voir la page 10 du guide. L’équipe infrastructure exécute les commandes du parcours 3B dans le système Linux amd64 équipé de Docker Compose. Une VM mutualisée convient. Réserver un répertoire stable, un projet Compose et des volumes dédiés. Ne rien installer sur le nœud Proxmox. Si la plateforme fournit Kubernetes, utiliser le parcours 3A.

L’import d’une image OCI dans un conteneur LXC ne déploie pas les dépendances décrites par Compose. Si seuls des CT LXC sont proposés, faire valider le moteur, les montages et les sauvegardes par l’équipe Proxmox avant toute installation. Ce pack ne contient aucun modèle LXC. Voir la [documentation Proxmox VE sur les images OCI](https://pve.proxmox.com/pve-docs/chapter-pct.html#_open_container_initiative_oci_images).

## 1. Réception et configuration

Sur un poste d’administration disposant du client du moteur retenu, sous Linux amd64, vérifiez l’archive avec l’empreinte reçue par un canal de confiance. Après extraction, vérifiez les fichiers.

```sh
sha256sum -c SHA256SUMS
./tempo services test-pack .
docker load -i images/app.tar.gz
docker image inspect {{TEMPO_IMAGE}} --format '{{.Id}} {{.Os}}/{{.Architecture}}'
```

Le résultat doit se terminer par `linux/amd64`. Comparez l’ID complet aux deux champs de l’image dans `images.json`. Le moteur du banc de recette affiche `manifest_digest` (manifeste OCI). Un moteur qui identifie l’image par sa configuration affiche `config_digest`. Arrêtez la procédure si aucune valeur ne correspond. Appliquez le même contrôle à PostgreSQL si vous utilisez cette option. Après publication dans un registre, relevez le digest fourni par ce registre. Pour Kubernetes, importez ou recopiez l’image dans le registre interne autorisé, puis utilisez sa référence immuable. Exemple avec un registre à remplacer, depuis le poste d’import autorisé.

```sh
REG=registre.exemple.fr/equipe/tempo:{{TEMPO_TAG}}
docker tag {{TEMPO_IMAGE}} "$REG"
docker push "$REG"
./tempo services configure --url https://tempo.exemple.fr --image "$REG"
```

Pour Compose sur le moteur où vous avez chargé l’image, omettez la copie vers le registre et lancez uniquement la commande suivante.

```sh
./tempo services configure --url https://tempo.exemple.fr
```

Les commandes de contrôle et de planification sont incluses dans le binaire Rust de l’image. Le dossier neuf `site/` contient les fichiers d’intervention. Le générateur ne contacte aucun serveur et refuse d’écraser un dossier existant. `--dossier site-v2` permet de préparer une mise à jour. Pour une instance de recette isolée, ajoutez `--env staging --dossier recette` ou `--env dev --dossier dev` et changez l’URL. Utilisez obligatoirement des ressources distinctes, un espace Kubernetes ou projet Compose dédié, un frontal à accès restreint et des données de test. L’identité est locale à chaque instance. Le sélecteur intégré à la page de connexion ne change pas de serveur dans ce mode. Utilisez l’URL de chaque site. Aucune tâche automatique hors production.

## 2. Base et coffre

Fournir PostgreSQL 16, une base UTF-8 vide et deux rôles de connexion distincts. Le DBA peut utiliser, une seule fois depuis la base de maintenance du serveur prévu, le fichier suivant. Sur un service géré, il peut créer les mêmes objets dans sa console. Les deux rôles sont sans privilège global. Le rôle opérateur possède la base et doit pouvoir créer dans le schéma public. Le compte applicatif dispose de CONNECT et TEMPORARY. Vérifier les droits de PUBLIC, notamment l’absence de CREATE sur le schéma public.

```sh
psql -X -v ON_ERROR_STOP=1 -d postgres -f site/base.sql
```

La connexion de maintenance doit être sélectionnée au préalable par le DBA. Vérifier le serveur dans sa console. Ce SQL ne change aucun mot de passe. Activer ensuite les deux accès via le gestionnaire de secrets. Les URL doivent désigner le même serveur et la même base. Utiliser une connexion PostgreSQL directe pour les migrations. Encoder les caractères réservés des identifiants en pourcentage. Tester la chaîne de confiance TLS des deux clients avant ouverture. Le binaire Rust vérifie le rôle de migration et applique les scripts SQL via SQLx. La table historique `_prisma_migrations` est conservée.

| Secret Kubernetes | Noms exacts des entrées | Valeur attendue |
|---|---|---|
| tempo-migration | TEMPO_OPERATOR_URL | URL PostgreSQL du propriétaire tempo_operator_prod, base tempo_prod |
| tempo-app | DATABASE_URL | URL PostgreSQL applicative du rôle tempo_prod, base tempo_prod |
| tempo-app | SSO_SECRET_KEY | 32 octets aléatoires encodés en base64 standard |
| tempo-app | MAIL_ACTION_SECRET | 32 autres octets aléatoires encodés en base64 standard |
| tempo-initialisation | TEMPO_FIRST_RUN_CODE_HASH | SHA-256 hexadécimal du code initial normalisé, uniquement pour l’amorçage |
| tempo-smtp, facultatif | SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, MAIL_FROM | Transport complet, par exemple port 587 avec SMTP_SECURE=false pour STARTTLS, selon le relais |

En Compose, injectez les mêmes variables via le coffre dans le processus qui lance la commande concernée. Laissez les variables SMTP absentes si la messagerie est désactivée. Les tâches qui créent des notifications ont aussi besoin de la configuration SMTP. Les courriels ignorés en son absence ne seront pas réexpédiés automatiquement. Pour dev ou staging, substituez le suffixe correspondant à prod dans les noms de rôles et de base.

Générez dans le coffre un code aléatoire de huit symboles dans l’alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`. Transmettez ce code à la personne chargée du premier compte par un canal privé. `tempo services code` le demande deux fois sans écho, enlève espaces et tirets, passe en majuscules et envoie uniquement l’empreinte sur sa sortie standard. Désactivez toute trace de commandes. Pour Compose, avant l’amorçage uniquement, exécutez dans un terminal confidentiel et arrêtez-vous à la moindre erreur.

```sh
set +x
TEMPO_FIRST_RUN_CODE_HASH="$(./tempo services code)" || exit 1
export TEMPO_FIRST_RUN_CODE_HASH
```

Sur Kubernetes, faites fournir le Secret par votre coffre ou utilisez la commande ci-dessous dans le bon contexte si la politique locale autorise la création directe.

```sh
kubectl config current-context
NS=tempo-prod
./tempo services code | kubectl -n "$NS" create secret generic tempo-initialisation --from-file=TEMPO_FIRST_RUN_CODE_HASH=/dev/stdin
```

Vérifiez que la saisie est acceptée. Une empreinte absente ou invalide bloque l’amorçage. Ne transmettez jamais les valeurs au support. Conservez les clés sur la durée de vie de l’instance. Les fichiers livrés ne contiennent aucune valeur de connexion.

## 3A. Kubernetes

Un espace dédié et les Secrets doivent exister. Vérifiez le contexte et les autorisations du registre. Vérifiez la classe de stockage, la taille du PVC et la compatibilité des nœuds. Chaque commande doit réussir avant la suivante. Ne pas appliquer tout le répertoire en une fois.

```sh
NS=tempo-prod
K=site/kubernetes
kubectl -n "$NS" apply -f "$K/00-config.yaml"
kubectl -n "$NS" apply -f "$K/01-migration.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-migration --timeout=31m
kubectl -n "$NS" logs job/tempo-migration
kubectl -n "$NS" apply -f "$K/02-initialisation.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-initialisation --timeout=6m
kubectl -n "$NS" logs job/tempo-initialisation
kubectl -n "$NS" apply -f "$K/03-web.yaml"
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m
kubectl -n "$NS" get svc/tempo-web pvc/tempo-uploads
```

Sur une installation neuve, attendre la réussite de la migration, puis `first-run: armed` et un déploiement disponible avec un pod prêt. Un Job en échec doit être examiné dès sa détection. La commande wait peut rester en attente jusqu’au délai annoncé.

## 3B. Docker Compose

Depuis le dossier extrait, pour PostgreSQL fourni par la plateforme, utilisez les commandes ci-dessous. Le frontal doit pouvoir joindre le service web par son réseau privé. Conservez le même projet Compose et le même volume aux mises à jour. Pour héberger plusieurs instances du même environnement sur un moteur, choisir un nom de projet unique avec l’option -p et la conserver à chaque commande. Le nom tempo-web est résolu dans le réseau Compose. Un frontal situé hors de ce réseau doit disposer d’une route privée stable vers le service. Ne pas configurer le frontal avec l’adresse IP éphémère d’un conteneur.

```sh
docker compose -f site/compose.yaml config --quiet
docker compose -f site/compose.yaml run --rm --no-deps migration
docker compose -f site/compose.yaml run --rm --no-deps initialisation
unset TEMPO_FIRST_RUN_CODE_HASH TEMPO_OPERATOR_URL
docker compose -f site/compose.yaml up -d --wait tempo-web
docker compose -f site/compose.yaml ps
```

**Option PostgreSQL conteneurisé.** À utiliser à la place du service géré. Avant l’étape 2, charger l’image et créer le service sur le même moteur. Le coffre doit injecter POSTGRES_PASSWORD pour le secret du conteneur PostgreSQL. Restreindre cet accès au DBA.

```sh
docker load -i images/postgres.tar.gz
docker compose -f site/compose.yaml -f site/postgres.yaml up -d --wait postgres
docker compose -f site/compose.yaml -f site/postgres.yaml exec -T postgres psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 < site/base.sql
docker compose -f site/compose.yaml -f site/postgres.yaml exec postgres psql -X -U postgres -d postgres
```

Dans psql, le DBA peut utiliser `\password tempo_operator_prod`, puis `\password tempo_prod` et `\q`. Provisionner les accès depuis le coffre. Utiliser le nom interne `postgres` sur 5432 et le volume `pgdata`. Ne pas rejouer le SQL de l’étape 2. Conserver les deux options -f dans toutes les commandes Compose de cette variante. Prévoir le chiffrement des flux selon la politique du site. L’image seule n’apporte pas de certificat serveur.

## 4. Frontal, inscription et recette

Configurer une route dédiée sur HTTPS 443 vers `tempo-web:3000` en HTTP privé. L’extrait `site/nginx.conf` se place dans le bloc server TLS existant. Adapter le nom de service au réseau du frontal, les certificats, les règles de confiance et la restriction d’accès au backend. Avec un autre frontal, reproduire les mêmes contrôles. Aucun port de l’hôte à publier. Ne jamais journaliser corps, cookies, paramètres sensibles ou en-têtes d’autorisation. Interdire les autres accès directs à l’application et à PostgreSQL par la politique réseau du site.

```sh
./tempo services verify https://tempo.exemple.fr
```

Exiger quatre lignes OK. Confirmer dans la configuration du frontal que les trois préfixes sont bloqués pour **toutes les méthodes**, y compris POST. Le test HTTP seul ne prouve pas l’emplacement du filtrage. Adapter le contrôle si une passerelle d’authentification protège le site. Ne pas désactiver la vérification TLS.

Ouvrir `/premiere-installation`, saisir le code, créer l’organisation puis le compte administrateur. L’identifiant technique d’organisation par défaut est `tempo`. Confirmer la connexion, la fermeture de l’assistant, l’édition du profil et la persistance d’un avatar après redémarrage. Retirer l’empreinte du coffre et révoquer l’accès opérateur du déploiement courant. Ne pas supprimer le rôle propriétaire.

## 5. Production après création du compte

Activer exactement un ordonnanceur. Neuf des dix tâches applicatives sont automatiques par défaut. La recharge des soldes reste disponible à la demande. N’activer son exécution quotidienne à 01 h 45 qu’après accord explicite de l’exploitant.

Pour Kubernetes, le manifeste installe `tempo-recharge` avec `spec.suspend` à `true`. Pour activer la recharge, définir cette valeur à `false` dans la configuration gérée de l’instance. Préserver ce choix lors des mises à jour et des reprises après maintenance.

Les horaires et les durées limites figurent dans `site/taches.tsv`. Interdire le chevauchement d’une même tâche. Pour Kubernetes, appliquer le fichier suivant uniquement après la recette.

```sh
kubectl -n "$NS" apply -f "$K/04-taches.yaml"
kubectl -n "$NS" get cronjob -l app=tempo-taches
kubectl -n "$NS" get jobs --sort-by=.metadata.creationTimestamp
```

Pour Compose, le planificateur utilise le fuseau Europe/Paris. La variable `TEMPO_SCHEDULER_RECHARGE_ENABLED` vaut `0` par défaut. Pour activer la recharge, fournir `1` à Compose et recréer le planificateur. Pour la désactiver, rétablir `0` et le recréer. Garder une seule instance. Il ne rejoue pas les créneaux manqués après une interruption. Le profil ponctuel sert à lancer une commande ciblée. Ne jamais démarrer globalement ce profil.

```sh
docker compose -f site/compose.yaml --profile horloge up -d planificateur
docker compose -f site/compose.yaml logs --tail 30 planificateur
```

Un ordonnanceur tiers peut remplacer les deux variantes. Pour chaque tâche activée, lancer le service Compose portant son nom ou reproduire le conteneur du CronJob correspondant. Les deux opérations de sauvegarde et de test de restauration doivent être programmées sur la plateforme. Elles ne sont pas incluses dans les dix tâches métier.

## 6. Maintenance

Conserver une sauvegarde cohérente de la base, des téléversements, des clés, de la configuration et de la référence d’image. Suspendre les tâches et vérifier que plus aucune ne tourne. Couper les écritures web et réaliser le point de retour. Exemples pour une maintenance planifiée, selon le parcours retenu.

```sh
kubectl -n "$NS" get cronjob -l app=tempo-taches -o name | while read -r job; do
  kubectl -n "$NS" patch "$job" --type=merge -p '{"spec":{"suspend":true}}' || exit 1
done
kubectl -n "$NS" get jobs
kubectl -n "$NS" scale deployment/tempo-web --replicas=0
```

```sh
docker compose -f site/compose.yaml stop planificateur
docker compose -f site/compose.yaml stop tempo-web
```

En Kubernetes, archiver l’état des anciens Jobs terminés et supprimer uniquement le Job de migration terminé pour recréer celui de la nouvelle version. Appliquer la nouvelle configuration, la migration puis le web. Forcer le redémarrage si seule la configuration change. Sous Compose, injecter à nouveau les variables, lancer uniquement la migration puis recréer le web. Ne pas réarmer l’assistant. Refaire la recette avant réactivation. Sur Kubernetes, contrôler explicitement que `spec.suspend` vaut false après avoir appliqué les nouveaux CronJobs, en remplaçant true par false dans la boucle si nécessaire. Examiner les créneaux manqués. Restaurer l’ensemble du point de retour si la nouvelle base n’est pas compatible avec l’image précédente.

Les installations VM existantes utilisent potentiellement des identités partagées. Ce pack ne transfère ni comptes, ni données, ni clés de ces installations. Prévoir une reprise sur copie et valider les identités avant toute bascule.

### Vérifier la mise à jour avant de rouvrir

1. Comparer les références chargées avec `images.json` et celles des nouveaux conteneurs. Vérifier la version du web et de chaque tâche, y compris les tâches suspendues.
2. Contrôler la santé, la connexion et les droits avec un compte de recette. Vérifier les écrans sur ordinateur et téléphone. Dans le planning, contrôler les noms longs, les jours entiers au bord de la colonne des noms et les cases matin et après-midi.
3. Vérifier la persistance des fichiers et des préférences. Confirmer que le premier démarrage reste fermé. Réactiver uniquement les tâches précédemment actives et vérifier leur prochaine échéance.
4. Si un contrôle échoue, garder les écritures suspendues. Revenir aux images et à la configuration précédentes uniquement si le schéma est compatible. En cas de doute, répéter la reprise sur une copie isolée et demander une décision avant toute restauration de données.

## 7. Sauvegardes et contrôle de restauration

Le responsable de la plateforme programme quatre sauvegardes par jour à 00 h 30, 06 h 30, 12 h 30 et 18 h 30, ainsi qu’un exercice le dimanche à 04 h 30, heure de Paris. Utiliser les fonctions de sauvegarde cohérente et de restauration du fournisseur. À défaut, suspendre les écritures, attendre l’arrêt du web et des tâches, puis prendre le dump et l’instantané du volume dans la même fenêtre. Fixer la rétention et l’alerte sur sauvegarde manquante. Les sauvegardes contiennent des données personnelles et doivent être protégées.

Exemple pour le DBA avec deux profils libpq préconfigurés et authentification par coffre. Contrôler l’identité des deux serveurs par la console de la plateforme. L’instance de restauration est neuve, déconnectée du trafic, sans tâches ni messagerie, avec les mêmes rôles et une base vide de même nom créée via `base.sql`. Utiliser un répertoire de sauvegarde neuf et privé.

```sh
umask 077
PGSERVICE=tempo_source pg_dump -Fc -d tempo_prod -f tempo.dump
PGSERVICE=tempo_source psql -X -v ON_ERROR_STOP=1 -d tempo_prod -f site/recette.sql
PGSERVICE=tempo_copie pg_restore --exit-on-error --single-transaction --no-owner -d tempo_prod tempo.dump
PGSERVICE=tempo_copie psql -X -v ON_ERROR_STOP=1 -d tempo_prod -f site/recette.sql
```

Utiliser pg_dump et pg_restore de la version 16 pour des serveurs 16. Vérifier leurs versions avant la sauvegarde. Utiliser le propriétaire pour les deux profils. Restaurer aussi le volume cloné et les clés applicatives correspondantes via le coffre, en conservant les URL de connexion propres à la copie. Ne jamais utiliser un profil de production sur la copie. Démarrer le web seul sur le réseau isolé. Comparer les résultats SQL, vérifier la santé, la connexion et les fichiers, consigner le temps de reprise et les écarts. Ne pas lancer l’assistant de première installation.

## Références de plateforme

- [Kubernetes • cadence, fuseaux horaires et rattrapage des CronJobs](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/)
- [Kubernetes • volumes persistants](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
- [Docker Compose • profils et services ponctuels](https://docs.docker.com/compose/how-tos/profiles/)
- [PostgreSQL 16 • restauration d’une archive](https://www.postgresql.org/docs/16/app-pgrestore.html)
