# TEMPO en conteneurs séparés

**Exploitation SI • Linux amd64 • Révision 97819f3**

Le site utilise un projet Docker Compose ou un espace Kubernetes dédié. La plateforme conserve la gestion du réseau, des données et des sauvegardes. Une instance correspond à une URL, une identité locale et une base.

## Choisir selon votre plateforme

| Parcours | Plateforme | Ordre de lecture |
| --- | --- | --- |
| B · Docker Compose | Moteur Docker avec Compose prenant en charge les profils, les secrets et --wait. Volumes persistants. PostgreSQL géré ou fourni dans le kit. | Pages 1, 2, 3 puis 5 à 8 et 10 |
| A · Kubernetes | Cluster existant, registre privé, stockage persistant, PostgreSQL fourni par le SI et prise en charge de CronJob avec fuseau horaire. | Pages 1, 2, 4 à 7 et 9 à 16 |

Une adresse HTTPS sur le port 443 dessert **tempo-web:3000** en réseau privé. Le web accède à PostgreSQL et aux fichiers. Les opérations de migration, d’initialisation et de planification utilisent la même image Rust avec des commandes et des droits distincts. La migration s’exécute dans cette image avec SQLx. Le nom historique de la table `_prisma_migrations` ne demande aucune installation de Prisma.

## Vérifier le transfert et choisir une préparation

Vérifier le manifeste du transfert SI par un canal indépendant. Sur un poste Linux amd64, suivre `LIRE-EN-PREMIER.md`. Si `preparer-si.sh` a créé le dossier de l’instance, s’y placer et aller directement à la page 2, étape 2. Définir aussi URL pour la page 5.

**Préparation manuelle.** Dans un dossier neuf, exécuter les commandes suivantes. Arrêter au premier échec.

```sh
sha256sum Tempo-services-amd64.tar.gz
sha256sum -c Tempo-services-amd64.tar.gz.sha256
tar -xzf Tempo-services-amd64.tar.gz
cd Tempo-services
sha256sum -c SHA256SUMS
./tempo services test-pack .
```

Contrôler le kit intact avant de générer `site/`. Dans une copie de `RECETTE.md`, consigner les contrôles et les références de `images.json`.

Cette fiche complète le guide intégré au kit 97819f3. Le préparateur ajoute le contrôle des tâches fréquentes en production (page 9). Pour le web K3s, choisir un réplica (page 11) ou trois (pages 12 à 16).

> **Pour une instance existante** | Passer ensuite à la page 6. Ne pas réexécuter la création de base ni l’initialisation. Pour une reprise depuis un site à identité partagée, préparer une migration de comptes et de données sur copie.

---

# Préparer une instance neuve

**Préparation commune**

Utiliser le binaire du kit sur le poste d’administration. Les commandes partent du dossier extrait. Les exemples ciblent la production. Pour la recette, ajouter `--env staging` à la configuration. Isoler l’URL, les données, le coffre et les volumes. Adapter les chemins et le suffixe des rôles et de la base. Aucune tâche automatique hors production.

## 1   Générer les fichiers du site

Réserver un nom DNS qualifié en minuscules et un certificat reconnu. Définir l’origine HTTPS sans port explicite, chemin ni barre finale. Remplacer le domaine d’exemple et choisir une seule des commandes de configuration.

```sh
URL=https://tempo.exemple.fr
```

**B • Compose.** Utiliser les images locales du kit.

```sh
./tempo services configure --url "$URL"
```

**A • Kubernetes.** Importer `images/app.tar.gz` dans le registre autorisé. Donner à `REG` la référence immuable du registre vérifiée après import. Autoriser les nœuds à la lire.

```sh
./tempo services configure --url "$URL" --image "${REG:?}"
```

## 2   Préparer PostgreSQL et le coffre

PostgreSQL 16 en UTF-8. Sur un serveur géré, le DBA choisit la connexion de maintenance. Créer une seule fois les deux rôles sans privilèges globaux et la base. Avec PostgreSQL en conteneur, suivre la variante de la page 3 à la place de cette commande.

```sh
psql -X -v ON_ERROR_STOP=1 -d postgres -f site/base.sql
```

| Secret Kubernetes | Entrées du coffre, également utilisées par Compose |
| --- | --- |
| tempo-migration | TEMPO_OPERATOR_URL. Accès direct du propriétaire tempo_operator_prod à tempo_prod, réservé à la migration. |
| tempo-app | DATABASE_URL du rôle tempo_prod vers cette même base. SSO_SECRET_KEY et MAIL_ACTION_SECRET exigent chacune 32 octets aléatoires distincts encodés en base64 standard. |
| tempo-initialisation | TEMPO_FIRST_RUN_CODE_HASH. Empreinte du code à usage unique, utilisée avec DATABASE_URL pour l’amorçage. |

Activer les deux accès via le coffre et vérifier la connexion au même serveur. Tester la chaîne TLS de la base et encoder les caractères réservés des identifiants dans les URL. Générer le code de huit symboles selon `Tempo-services/LISEZ-MOI.md`. Utiliser `./tempo services code` en terminal privé sans traces pour en obtenir l’empreinte. Transmettre le code initial par canal privé. Omettre le Secret facultatif tempo-smtp en recette. Les courriels ignorés ne seront pas réexpédiés.

---

# Démarrer avec Docker Compose

**Parcours B • Compose**

Réserver un projet et des volumes par instance. À chaque nouvelle session et avant chaque commande up, rétablir le projet, les fichiers et les variables du coffre selon la page 8.

## 1   Choisir les fichiers et charger l’image

**Production.** Avec PostgreSQL fourni par le SI, conserver le premier export COMPOSE_FILE. Ajouter postgres.yaml seulement pour la variante en conteneur. **Dev et staging.** Remplacer le nom du projet selon la page 8.

Dans `images.json`, utiliser images.app.ref pour `APP_REF` et images.postgres.ref pour `PG_REF`. Vérifier linux/amd64 et l’ID de chaque image (manifest_digest ou config_digest).

```sh
export COMPOSE_PROJECT_NAME=tempo-prod
export COMPOSE_FILE=site/compose.yaml
docker load -i images/app.tar.gz
docker image inspect "${APP_REF:?}" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
```

## 2   Variante avec PostgreSQL en conteneur

Avec une base gérée, attendre sa disponibilité avant l’étape 3. Sinon, injecter POSTGRES_PASSWORD via le coffre pour le secret pg_admin. Vérifier l’ID avant démarrage.

```sh
export COMPOSE_FILE=site/compose.yaml:site/postgres.yaml
docker load -i images/postgres.tar.gz
docker image inspect "${PG_REF:?}" --format '{{.Id}} {{.Os}}/{{.Architecture}}'
docker compose up -d --wait postgres
docker compose exec -T postgres psql -X -U postgres -d postgres \
  -v ON_ERROR_STOP=1 < site/base.sql
```

Activer les deux accès via le coffre. Les deux URL utilisent le nom DNS postgres. Conserver les fichiers choisis et le volume `pgdata`. Protéger les flux vers le service privé postgres sur 5432.

## 3   Migrer, initialiser puis démarrer le web seul

Injecter les variables de la page 2 selon l’opération. Exiger un code de sortie nul à chaque étape. Sur une base neuve, attendre le message `first-run: armed` à l’initialisation.

```sh
docker compose config --quiet
docker compose run --rm --no-deps migration
docker compose run --rm --no-deps initialisation
unset TEMPO_OPERATOR_URL TEMPO_FIRST_RUN_CODE_HASH
docker compose up -d --wait tempo-web
docker compose --profile horloge ps
```

> **Suite page 5** | Exiger un web sain et le volume uploads accessible en écriture à l’UID et au GID 1001. Aucun port hôte à publier. Ne jamais démarrer en bloc le profil ponctuel. Hors production, omettre le profil horloge.

---

# Démarrer sur Kubernetes

**Parcours A • Kubernetes**

Préparer les Secrets de la page 2. Vérifier la confiance TLS de PostgreSQL avant les Jobs (page 13). Réserver 100 mCPU et 256 Mio par conteneur, limite mémoire 1 Gio. Prévoir les tâches simultanées et kubectl avec Kustomize en production.

## 1   Confirmer la cible et le réseau des pods

```sh
NS=tempo-prod
K=site/kubernetes
kubectl config current-context
kubectl get namespace "$NS"
```

Contrôler le contexte, l’espace, le registre, le stockage et les nœuds Linux amd64. Vérifier le réseau après redémarrage. Réserver `K3s-reseau-isole.md` à un banc K3s jetable sans route par défaut.

Dans `00-config.yaml`, garder l’écoute IPv4 par défaut. Pour des pods exclusivement IPv6, donner à HOSTNAME_TEMPO la valeur `"[::]"` dans la ConfigMap, guillemets compris. Tester DNS, sondes et base.

## 2   Appliquer la configuration et les deux Jobs

```sh
kubectl -n "$NS" apply -f "$K/00-config.yaml"
kubectl -n "$NS" apply -f "$K/01-migration.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-migration --timeout=31m
kubectl -n "$NS" logs job/tempo-migration
```

Attendre la réussite de la migration et les droits. En cas d’échec, suivre la page 9. Sur base neuve uniquement, lancer l’initialisation et vérifier `first-run: armed`.

```sh
kubectl -n "$NS" apply -f "$K/02-initialisation.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-initialisation --timeout=6m
kubectl -n "$NS" logs job/tempo-initialisation
```

## 3   Déployer le web une seule fois

Le fichier 03-web.yaml contient le PVC, le Deployment et le Service. Utiliser par défaut la commande suivante. **Sur K3s, la remplacer par la page 11 pour l’attente facultative ou par la page 14 pour trois réplicas.**

```sh
kubectl -n "$NS" apply -f "$K/03-web.yaml"
```

**Avec un seul réplica.** Attendre le pod prêt et le PVC tempo-uploads lié (10 Gio, ReadWriteOnce). Vérifier les droits 1001:1001 sur /app/uploads et le Service ClusterIP tempo-web sur 3000.

```sh
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m
kubectl -n "$NS" get pods,pvc,service
```

Le démarrage et la vivacité contrôlent le port TCP. La disponibilité pour le trafic est contrôlée par `/api/health`. En cas de perte de la base, regarder les événements et les points de terminaison prêts avant de redémarrer le pod.

> **Suite page 5** | Ne jamais utiliser apply -f sur le dossier complet. Appliquer taches/ seulement après création du compte et validation du site (page 5). Recreate peut interrompre l’unique réplica.

---

# Contrôler le site et les tâches

**Ouverture des accès**

Réserver l’accès à l’équipe de recette. Le SI configure le frontal selon `site/nginx.conf`.

## 1   Contrôler HTTPS depuis un poste autorisé

Acheminer la racine vers `tempo-web:3000` en privé. Conserver le nom public et HTTPS. Réécrire les en-têtes de confiance, bloquer les accès directs, limiter le corps à 6 Mio et désactiver le cache privé.

```sh
./tempo services verify "$URL"
```

Adapter --env à staging ou dev. Chaîne reconnue, exiger quatre OK sur GET. **Autorité privée ou statut 0, voir page 10.** Contrôler aussi HSTS et les refus 404 en POST sur `/api/internal`, `/demo` et `/__tempo`.

## 2   Créer le compte, vérifier les droits et la persistance

Sur `/premiere-installation`, saisir le code, créer l’organisation et le compte admin. Vérifier connexion et fermeture de l’assistant. Comme propriétaire, avec `site/recette.sql`, exiger USAGE, refuser CREATE et la modification des migrations au rôle applicatif. Retirer le secret initial et l’accès opérateur des sessions courantes. Conserver le rôle propriétaire pour le DBA.

Sur copie, tester avatar et accès salarié et responsable. Sur mobile et ordinateur, vérifier noms et dates après défilement du calendrier, sélection d’une demi-journée et détail du jour.

## 3   Activer un seul ordonnanceur en production

**B • Compose.** Reprendre le projet page 3, réinjecter les variables et le choix de recharge page 8.

```sh
docker compose --profile horloge up -d planificateur
docker compose --profile horloge ps
docker compose --profile horloge logs --tail 30 planificateur
```

Une fois la base prête, vérifier la santé du web, le planificateur actif sans sonde HTTP, les journaux et JobRun, y compris après redémarrage.

**A • Kubernetes.** Après le premier compte, reprendre K et NS de la page 4. Si le fichier de référence 04-taches.yaml a été adapté et validé, le recopier d’abord dans taches/ (page 9).

```sh
cmp "$K/04-taches.yaml" "$K/taches/04-taches.yaml"
kubectl kustomize "$K/taches"
```

Arrêter à tout écart. Exiger dix CronJobs, dont neuf actifs et tempo-recharge suspendu par défaut. Appliquer le rendu validé. Le -f direct du guide intégré (p. 7) annule le complément.

```sh
kubectl -n "$NS" apply -k "$K/taches"
kubectl -n "$NS" get cronjob -l app=tempo-taches
```

Éviter le chevauchement d’une même tâche (Forbid). Sous Compose, garder neuf tâches actives et `TEMPO_SCHEDULER_RECHARGE_ENABLED=0` sauf décision explicite. Horaires Europe/Paris dans `site/taches.tsv`.

> **Dans les dix premières minutes** | Avec site/recette.sql, vérifier l’état SUCCEEDED et l’heure de passage de attendance-reminders, email-outbox et shift-swap-expiry toutes les cinq minutes. Surveiller les autres échéances. Alerter si une exécution manque ou échoue.

---

# Redémarrer ou changer de version

**Exploitation**

Prévoir une interruption du web. Vérifier la cible, le dernier point de reprise et les volumes. Reprendre les réglages des pages 3 ou 4. Conserver une copie des anciens fichiers.

## Redémarrer le web sans changer la version

**B • Compose.** Vérifier que la base répond, puis attendre que le web redevienne sain.

```sh
docker compose restart tempo-web
docker compose --profile horloge ps
```

**A • Kubernetes.** Contrôler la disponibilité du pod et la conservation du volume.

```sh
kubectl -n "$NS" rollout restart deployment/tempo-web
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m
kubectl -n "$NS" get pods,pvc
```

Après redémarrage du nœud, vérifier stockage, PostgreSQL, réseau, santé, connexion, avatar et ordonnanceur. Examiner les états avant de relancer un service volontairement arrêté.

## Préparer puis appliquer une mise à jour

**Compose.** Avant chaque up, réinjecter les variables du coffre (page 8). Utiliser `--profile horloge` pour ps, stop et tout down en production. Préférer stop, sans supprimer les volumes.

| Étape | Action et critère de passage |
| --- | --- |
| 1 • Préparer | Vérifier le nouveau kit. Générer un nouveau site nommé site-v2. Reporter le nom du projet ou de l’espace, les volumes, les clés, l’écoute réseau et les choix de planification. En HA, vérifier volumes et certificats. Reporter la mise à jour en mode dégradé. |
| 2 • Suspendre | Restreindre le trafic. Arrêter le planificateur ou suspendre chaque CronJob. Attendre la fin des traitements. Arrêter tempo-web ou passer à zéro réplica. Sauvegarder selon la page 7. |
| 3 • Migrer | Adapter COMPOSE_FILE ou K à site-v2 et conserver la même base. Appliquer la configuration et lancer uniquement migration. Sur Kubernetes, remplacer le Job terminé selon la page 9. Ne rejouer ni base.sql ni initialisation. |
| 4 • Remplacer | Déployer le web, vérifier santé, identités et fichiers. Examiner les créneaux manqués avant de reprendre les seules tâches prévues, à la même version. Éviter les doublons. Compose ne rattrape pas les créneaux. |

> **En cas d’échec** | Maintenir les écritures suspendues. Reprendre la configuration et l’image antérieures seulement si le schéma le permet. Sinon, faire autoriser une restauration complète et évaluer la perte de données avant réouverture.

---

# Sauvegarder et prouver la reprise

**Continuité de service**

Le SI planifie les sauvegardes et les exercices de restauration en dehors des dix tâches applicatives. Fixer la rétention, les alertes, la perte de données admissible et la durée maximale de reprise.

## 1   Constituer un point de reprise cohérent

Associer la sauvegarde PostgreSQL au volume `/app/uploads`, aux versions des clés, à la configuration et à l’image active. Si les instantanés ne sont pas coordonnés, suspendre les écritures et les tâches durant la copie. Chiffrer et conserver un jeu indépendant du stockage principal.

Utiliser les outils PostgreSQL 16. Le DBA vérifie les profils libpq privés. Sur la source, `tempo_source` dispose des droits de lecture complets nécessaires à la sauvegarde et `tempo_controle` utilise le propriétaire pour la recette. Définir `RACINE_SAUV` sur un stockage chiffré durable hors du kit.

```sh
umask 077
REPRISE=$(mktemp -d "${RACINE_SAUV:?}/tempo.XXXXXXXX") || exit 1
PGSERVICE=tempo_source pg_dump -Fc -d tempo_prod -f "$REPRISE/tempo.dump"
PGSERVICE=tempo_controle psql -X -v ON_ERROR_STOP=1 -d tempo_prod -f site/recette.sql
```

## 2   Restaurer uniquement sur une copie isolée

Sur un autre serveur, recréer les deux rôles et la base vide de même nom avec `site/base.sql`. Isoler le projet ou l’espace, sans SMTP ni tâches. Vérifier que `tempo_copie` vise cette base comme propriétaire tempo_operator_prod. Avec --no-owner, les objets appartiennent au rôle qui restaure.

```sh
PGSERVICE=tempo_copie pg_restore --exit-on-error --single-transaction \
  --no-owner --role=tempo_operator_prod -d tempo_prod "$REPRISE/tempo.dump"
PGSERVICE=tempo_copie psql -X -v ON_ERROR_STOP=1 -d tempo_prod -f site/recette.sql
PGSERVICE=tempo_copie psql -X -v ON_ERROR_STOP=1 -d tempo_prod -c "
  SELECT count(*) FROM pg_tables WHERE schemaname='public'
  AND tableowner <> 'tempo_operator_prod'"
```

Exiger zéro table détenue par un autre rôle. Restaurer les fichiers sur un volume neuf avec les droits 1001:1001. Reprendre les clés et l’image du même point. Garder les adresses et identifiants de connexion de la copie. Démarrer le web seul sans amorçage. Comparer les comptes, les organisations, les migrations et les droits. Exiger zéro migration inachevée. Vérifier connexion, santé, avatar et soldes après redémarrage.

## 3   Consigner la décision du SI

Compléter la copie de `RECETTE.md` avec l’image active, le volume, le dernier point restauré, la durée mesurée, les écarts et le responsable de la décision. Garder les références du coffre et exclure les valeurs privées, les données personnelles et les journaux bruts.

> **Limites à confirmer sur le site** | Faire qualifier l’entrée HTTPS, les politiques réseau, la restauration complète de la plateforme, la haute disponibilité et les performances réelles. Un réseau de pods exclusivement IPv6 exige une recette dédiée.

---

# Exploiter Docker Compose

**Services natifs • Révision 97819f3**

À chaque nouvelle session et avant chaque commande up, reprendre le projet et les fichiers de la page 3. Réinjecter depuis le coffre les variables de tempo-app, celles de tempo-smtp si utilisé, et POSTGRES_PASSWORD si postgres.yaml est présent. Rétablir `TEMPO_SCHEDULER_RECHARGE_ENABLED` selon le choix validé en production. Éviter les traces et les sorties qui affichent la configuration complète.

## 1   Distinguer une panne web d’une panne de base

Seul tempo-web utilise une sonde HTTP. PostgreSQL conserve sa sonde pg_isready. Les migrations, l’initialisation, les tâches et le planificateur n’ouvrent aucun port HTTP. Contrôler leur état et leurs journaux. Ne joindre aucun ancien fichier de surcharge.

Au démarrage du web et du planificateur, une indisponibilité transitoire reconnue de PostgreSQL entraîne jusqu’à huit tentatives de connexion, chacune limitée à dix secondes, espacées de trois secondes. Une erreur de droits ne déclenche pas cette attente. Migration, initialisation et tâche ponctuelle ne sont pas rejouées.

Un processus web peut répondre 200 sur `/api/ready` alors que la base est indisponible. `/api/health` exige la réussite de SELECT 1 sous deux secondes, acquisition de connexion comprise. En cas d’échec, le statut est 503. Le délai de la sonde Compose est de cinq secondes. Vérifier la connexion, la charge de la base et la récupération du statut 200.

## 2   Remplacer les exports en dev et staging

Depuis Tempo-staging, utiliser les commandes suivantes pour une base gérée. Adapter le nom du projet à tempo-dev pour dev. Aucun profil horloge hors production.

```sh
export COMPOSE_PROJECT_NAME=tempo-staging
export COMPOSE_FILE=site/compose.yaml
```

Avec PostgreSQL fourni, remplacer le dernier export par la commande suivante.

```sh
export COMPOSE_FILE=site/compose.yaml:site/postgres.yaml
```

## 3   Intervenir en production

Avec le conteneur fourni, démarrer PostgreSQL et attendre sa disponibilité avant le web (page 3). Pour une maintenance planifiée, vérifier les traitements en cours avant d’arrêter le planificateur. Contrôler leur fin avant l’arrêt du web. Exécuter séparément chaque commande.

```sh
docker compose --profile horloge stop planificateur
docker compose --profile horloge stop tempo-web
```

> **Reprise contrôlée** | Une modification des fichiers demande une recréation des services concernés. Un simple restart conserve l’ancienne configuration. Vérifier la santé et les passages dans JobRun avant toute reprise manuelle.


---

# Exploiter Kubernetes

**Production • Révision 97819f3**

La commande web native est `/app/tempo services web`. Les options K3s des pages 11 et 14 la précèdent d’un contrôle. Les tâches de production ont leur propre dossier taches/. Garder Compose hors du cluster.

## 1   Vérifier séparément le web et les tâches

Contrôler le contexte, la ConfigMap puis le web. Au démarrage, le web peut effectuer huit tentatives de connexion à PostgreSQL sur erreur transitoire (page 8). Vérifier les cibles prêtes du Service, une par réplica attendu.

```sh
kubectl -n "$NS" apply --dry-run=server -f "$K/00-config.yaml"
kubectl -n "$NS" get deployment tempo-web \
  -o jsonpath='{.spec.template.spec.containers[0].command}'
kubectl -n "$NS" get endpointslice -l kubernetes.io/service-name=tempo-web
```

**Tâches après le premier compte.** Le script prépare `site/kubernetes/taches/`. À la main, créer ce dossier, y copier 04-taches.yaml à l’identique et y placer `Services-SI/attente-taches.yaml` sous le nom `kustomization.yaml`. Suivre la page 5.

Seuls shift-swap-expiry, attendance-reminders et email-outbox exécutent `services check taches` avant la commande initiale. Sur erreur de connexion PostgreSQL, prévoir au plus quatre pauses de trois secondes, hors contrôles. Vérifier aussi les accès du coffre si cette erreur persiste. La commande initiale démarre une seule fois. La cadence, le délai du Job, backoffLimit et les droits restent inchangés.

## 2   Remplacer un Job lors d’une mise à jour

Comparer les versions. Reporter l’IPv6 entre guillemets si nécessaire et le choix de tempo-recharge. Définir K=site-v2/kubernetes. Garder les tâches suspendues. Avant reprise, synchroniser les copies (page 5).

Le modèle du Job est immuable. Réappliquer le fichier ne le relance pas. Après sauvegarde et archivage, retirer l’ancien Job de migration uniquement s’il existe, a réussi et doit être remplacé.

```sh
kubectl -n "$NS" delete job/tempo-migration
```

Appliquer la configuration et la migration page 4. Attendre le succès, sans réarmer l’assistant.

**Statut incertain.** Sur le banc, lors d’un redémarrage K3s, le motif Unknown et la sortie 255 ont été relevés alors que les 73 migrations étaient appliquées. Suspendre les opérations. Avant tout retrait ou rejeu, examiner traces, verrous, état des migrations et droits avec le DBA selon LIRE-EN-PREMIER.md.

## 3   Traiter un créneau manqué

Les Jobs ne sont pas relancés automatiquement (backoffLimit à zéro). Vérifier les exécutions en cours, JobRun et les effets déjà produits. Avant de lever une suspension, examiner les rattrapages possibles.

```sh
kubectl -n "$NS" get jobs
```

**Reprise exceptionnelle autorisée uniquement.** Garder le CronJob suspendu et vérifier l’absence de doublon. Définir CRON sur son nom exact et REPRISE_JOB sur un nouveau nom unique.

```sh
kubectl -n "$NS" create job "${REPRISE_JOB:?}" --from="cronjob/${CRON:?}"
```

> **Avant réactivation** | Vérifier le résultat en base et rétablir les seules cadences prévues.

---

# Contrôler le frontal avec une AC privée

**Recette HTTPS • Annexe C**

L’autorité de certification (AC) de votre SI peut signer le certificat du frontal. Sur cette révision, `./tempo services verify` peut alors signaler quatre échecs de statut 0, même avec SSL_CERT_FILE. Le statut 0 indique que la commande n’a pas obtenu de réponse HTTP exploitable. Consigner ce résultat séparément. Vérifier la chaîne de confiance, le nom, le DNS et les dates du certificat.

## 1   Choisir le contrôle adapté

**Chaîne reconnue par la commande intégrée.** Exiger les quatre OK de la page 5. Contrôler également le filtrage des POST et la politique de transport HTTPS du site. Une erreur sur cette chaîne demande un diagnostic.

**Autorité privée.** Sur un poste Linux autorisé, utiliser Python 3.9 ou ultérieur et curl avec prise en charge TLS. Obtenir le certificat public PEM du SI par un canal de confiance. Vérifier son empreinte indépendamment. Ne fournir aucune clé privée. Utiliser un accès direct au frontal, sans proxy.

## 2   Lancer le contrôle complémentaire du ZIP

Dans le dossier Services-SI vérifié du ZIP, remplacer les exemples par le nom public du site, le chemin absolu du certificat public et le nom de l’environnement (prod, staging ou dev). Utiliser l’origine HTTPS en minuscules sans port ni chemin. Ce script accompagne le transfert SI, en dehors du kit Rust intégré et du DVD.

```sh
URL=https://tempo.exemple.fr
AC=/chemin/autorite-publique.pem
python3 ./verifier-https.py "$URL" "$AC" prod
```

Uniquement sur un banc isolé sans DNS, ajouter `--resolve` suivi de l’adresse IP approuvée du frontal. Le nom TLS reste celui de l’URL. Le script appelle curl avec --cacert, sans suivre les redirections ni désactiver la vérification TLS. Chaque requête est limitée à douze secondes, dont quatre pour la connexion.

## 3   Exiger neuf réponses conformes

La première ligne doit confirmer `GET /api/health 200`. Le contrôle exige un seul en-tête x-tempo-environment identique à l’environnement attendu et un objet JSON contenant uniquement status égal à ok et environment égal à cet environnement. Les clés en double sont refusées.

Huit réponses 404 sont ensuite attendues, en GET et en POST vide, sur les quatre chemins suivants.

```text
/api/internal/identity/authenticate
/API/INTERNAL/identity/authenticate
/demo
/__tempo/environment/dev
```

Chaque réponse doit porter un seul en-tête Strict-Transport-Security avec max-age d’au moins 31 536 000 secondes, comme prévu par le modèle de frontal. Exiger neuf lignes OK et un code de sortie nul.

> **Au premier échec** | Arrêter l’ouverture du site. Vérifier le routage, la chaîne TLS, le filtrage et les en-têtes avant une nouvelle tentative. Ce contrôle ne teste ni la connexion d’un utilisateur ni la conservation des données. Reprendre page 5, étape 2 après réussite.

---

# Attendre la base au démarrage sur K3s

**Option web • Production • 97819f3**

Le web attend déjà PostgreSQL pour certaines erreurs transitoires. Le ZIP propose un contrôle supplémentaire à chaque démarrage du conteneur web. Le préparateur ne l’active pas. Cette page vise un seul réplica. Pour trois réplicas, suivre les pages 12 à 16.

## 1   Vérifier le besoin

Sur le banc K3s isolé, le web a démarré avant PostgreSQL. Il a fallu deux démarrages supplémentaires avant le retour automatique du service. Le diagnostic signalait une connexion indisponible. Il ne permet pas de départager le DNS, le routage des services ou la disponibilité des points de terminaison.

Le précontrôle `services check web` effectue au plus huit essais sur indisponibilité de connexion, y compris si certains identifiants sont erronés. Sept pauses de cinq secondes au plus s’ajoutent au temps des contrôles. Après succès, le processus web prend la suite. Tout autre diagnostic ou un huitième échec arrête le conteneur. Kubernetes peut alors le relancer.

## 2   Préparer une copie du manifeste retenu

Dans Tempo-prod, définir NS et K comme page 4. Définir SI sur le dossier Services-SI vérifié du ZIP. Confirmer le contexte. Après validation de la migration et de l’initialisation éventuelle, préparer un dossier web neuf et arrêter au premier échec.

```sh
SI=/chemin/Services-SI
W="$K/web"
mkdir "$W"
cp "$K/03-web.yaml" "$W/03-web.yaml"
cp "$SI/attente-web.yaml" "$W/kustomization.yaml"
cmp "$K/03-web.yaml" "$W/03-web.yaml"
kubectl kustomize "$W"
```

Vérifier que le rendu conserve le PVC, le Service et le Deployment attendus. Seule la commande du conteneur tempo change. Ne modifier ni les sondes, ni les droits, ni les volumes. Garder ce dossier distinct des tâches et de Compose.

## 3   Appliquer et vérifier

Dans la fenêtre autorisée, remplacer la commande web page 4 par ce bloc. Recreate interrompt le service. Exiger trois objets à la simulation. Arrêter en cas de conflit sans forcer.

```sh
kubectl -n "$NS" apply --server-side=true --validate=strict \
  -k "$W" -o name --dry-run=server
kubectl -n "$NS" apply --server-side=true --validate=strict -k "$W" -o name
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m
kubectl -n "$NS" get pods,pvc,service
```

Sur la VM K3s de test, après redémarrage complet, le deuxième contrôle a réussi. Le web est reparti une fois, sans relance supplémentaire. Trois sondes TCP ont échoué pendant l’attente avant le retour de la santé HTTPS à 200. Vérifier la connexion et les données sur le site.

> **Mise à jour et retrait** | Refaire la copie à chaque changement du fichier 03-web.yaml. Pour retirer l’option, réappliquer le manifeste natif du site avec le même gestionnaire de champs, puis revérifier le web. Ne jamais supprimer le PVC ni appliquer le dossier complet.
---

# Préparer trois nœuds K3s

**Haute disponibilité • Périmètre**

Cette variante répartit le web sur trois nœuds et s’appuie sur une base PostgreSQL répliquée. Le SI reste responsable du cluster, de l’entrée HTTPS, du stockage partagé et de la bascule de la base. Le ZIP ne crée aucune de ces infrastructures.

## 1   Vérifier les dépendances avant l’installation

| Composant | Condition à vérifier |
| --- | --- |
| Plan de contrôle | Trois serveurs K3s avec etcd intégré. Deux membres sur trois doivent pouvoir communiquer pour maintenir le quorum. Sauvegarder et éprouver la restauration d’etcd séparément. |
| Web | Trois nœuds Linux amd64 disponibles, noms d’hôtes distincts, un pod tempo-web par nœud. Prévoir la charge sur deux nœuds après une panne. |
| Entrée HTTPS | Retirer les cibles défaillantes. Avant réadmission, exiger trois contrôles HTTPS réussis par cible avec le nom et le certificat attendus. Voir le mémo du ZIP. |
| Base de données | Un primaire PostgreSQL 16 et deux réplicas physiques externes à K3s. La cible privée de l’application doit désigner uniquement le primaire autorisé. |
| Fichiers | Le SI fournit un volume partagé ReadWriteMany et sa propre politique de réplication, de sauvegarde et de reprise. Tous les pods doivent voir les mêmes données. |

Avant tous travaux, vérifier les API, trois nœuds Ready et trois membres etcd votants, sans membre en apprentissage (learner). Confirmer la présence d’un chef et la stabilité du quorum. Les exemples réseau du ZIP visent uniquement un banc isolé à un nœud.

## 2   Fixer les règles d’exploitation

Répartir les nœuds sur des domaines de panne indépendants. Une règle de placement par nom d’hôte ne protège pas de la perte de l’hyperviseur commun. Le quorum etcd concerne le pilotage de Kubernetes. Il n’élit aucun primaire PostgreSQL. Une interruption du plan de contrôle peut empêcher toute modification du routage même si des pods continuent de répondre.

Exiger des flux privés filtrés et chiffrés, des identités distinctes pour le DBA et les services, des droits limités dans l’espace de noms et une sauvegarde indépendante des trois nœuds. Vérifier la confiance TLS des clients, les politiques réseau et la répartition des certificats avant l’ouverture.

## 3   Suivre le parcours haute disponibilité

Préparer la base et les fichiers page 13. Pour un site neuf, suivre les pages 1 et 2, puis les étapes 1 et 2 de la page 4. Remplacer uniquement le déploiement web par la page 14. Garder un seul jeu de tâches. Contrôler le site page 5 et la reprise pages 15 et 16.

> **Pour un site existant** | Éprouver la migration sur copie avec les mêmes identités et secrets. Préserver les données de l’instance active. Ne pas rejouer base.sql ni l’initialisation. En cas de doute sur le stockage ou le primaire, suspendre les écritures.

---

# Protéger les écritures et les fichiers

**Haute disponibilité • Données**

L’objectif de zéro perte porte ici sur les transactions PostgreSQL dont le client a reçu la confirmation de validation. Définir séparément les objectifs pour les téléversements, la configuration, les messages externes et les sauvegardes.

## 1   Exiger une réplication synchrone effective

Le DBA prépare un primaire et deux réplicas physiques du même système. Configurer `synchronous_standby_names` en mode `ANY 1` avec les deux réplicas éligibles et `synchronous_commit` à `remote_apply`. Conserver les garanties de durabilité sur chaque serveur. Vérifier les réglages effectifs des sessions qui écrivent, y compris les migrations et les tâches.

Sur le primaire, contrôler les réglages et la présence de deux connexions de réplication à jour. Exemple de lecture dans une session psql habilitée.

```sql
SHOW synchronous_commit;
SHOW synchronous_standby_names;
SELECT state, sync_state, replay_lsn
FROM pg_stat_replication ORDER BY replay_lsn DESC NULLS LAST;
```

Pour les opérations couvertes, le primaire attend le rejeu par au moins un réplica éligible avant de confirmer la validation au client. Les deux réplicas ne sont pas forcément au même niveau. Si les deux deviennent indisponibles, les validations synchrones peuvent rester bloquées. Ne pas annuler l’attente pour débloquer le client. Diagnostiquer la réplication et traiter toute validation interrompue comme incertaine. Basculer en asynchrone changerait l’objectif de perte acceptable.

## 2   Relier TEMPO à un seul primaire

Utiliser un nom PostgreSQL privé et une cible unique. Vérifier la chaîne de certificats du serveur et sa correspondance avec le nom utilisé. S’il faut une autorité privée, prévoir son montage et le réglage de confiance pour chaque consommateur, y compris les Jobs et CronJobs. Exclure les clés privées et mots de passe des manifestes. Le contrôle HTTPS page 10 concerne le frontal.

**Exemple pour une autorité privée.** Le nom `pg-tempo` figure dans le certificat. La ConfigMap immuable `tempo-pg-ca` fournit le certificat public `ca.crt`. Monter le volume `pg-ca` en lecture seule sur `/etc/tempo-pg` dans les deux Jobs, le web et les dix CronJobs. Paramètres des deux URL si elles n’en ont pas encore, à adapter dans le coffre.

```text
?sslmode=verify-full&sslrootcert=%2Fetc%2Ftempo-pg%2Fca.crt
```

## 3   Préparer le volume partagé

Dans l’espace prévu, lier au préalable le PVC `tempo-uploads-ha` en mode ReadWriteMany. Vérifier l’accès de l’UID et du GID 1001 à /app/uploads. Pour une migration, suspendre les écritures, copier les fichiers à un point cohérent avec la base, comparer les empreintes et conserver le volume source jusqu’à validation de la reprise.

Tester l’écriture d’un fichier fictif et sa lecture depuis chaque pod puis après perte d’un nœud. Contrôler séparément la résilience du stockage. Un volume partagé accessible depuis plusieurs pods peut dépendre d’un serveur unique.

> **Réponse perdue ou délai expiré** | Une transaction peut déjà avoir été validée. Rechercher l’opération et ses effets durables avant toute nouvelle tentative. Éviter les doublons de demandes et de notifications.

---

# Répartir le web sur trois nœuds

**Haute disponibilité • Déploiement**

Cette variante remplace l’étape 3 de la page 4 et inclut le contrôle web de la page 11. Ne pas appliquer les deux autres variantes en parallèle. Le dossier ha/ est fourni dans le ZIP, séparément du préparateur.

## 1   Reprendre les manifestes du site

Depuis Tempo-prod, définir NS et K page 4. Si le parent n’est pas Services-SI, adapter SI au chemin du ZIP extrait. Exiger trois nœuds prêts et un PVC partagé Bound. Arrêter au premier échec. Utiliser un dossier ha neuf.

```sh
SI=..
kubectl config current-context
kubectl get nodes
kubectl -n "$NS" get pvc tempo-uploads-ha
mkdir ha
mkdir ha/web
cp "$SI/ha/kustomization.yaml" "$SI/ha/budget.yaml" ha/
cp "$K/03-web.yaml" ha/web/
cp "$SI/attente-web.yaml" ha/web/kustomization.yaml
cmp "$K/03-web.yaml" ha/web/03-web.yaml
kubectl kustomize ha
```

## 2   Valider la cible avant d’appliquer

Le rendu doit contenir le Service, le Deployment et le PodDisruptionBudget du web. Il référence le PVC partagé et omet le PVC individuel. Si un PVC existe déjà, vérifier son identité, ses données et sa sauvegarde (page 13). Ne pas utiliser --prune ni supprimer l’ancien volume.

```sh
kubectl -n "$NS" apply --server-side=true --validate=strict \
  --dry-run=server -k ha
```

**Si le SI ajoute un montage**, notamment pour l’autorité PostgreSQL, conserver uploads en tête des volumes et vérifier que l’image, les droits et les sondes sont inchangés. Relire le rendu complet et refaire la validation serveur avant application.

```sh
kubectl -n "$NS" apply --server-side=true --validate=strict -k ha
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m
kubectl -n "$NS" get pods -l app=tempo-web -o wide
kubectl -n "$NS" get pdb tempo-web
sh "$SI/ha/verifier-web-ha.sh" "$NS"
```

## 3   Vérifier le placement puis l’accès

Exiger trois pods prêts sur trois hôtes. La mise à jour progressive tolère un pod indisponible et aucun pod supplémentaire. Le budget impose deux pods disponibles lors des évictions volontaires. Il ne bloque pas une mise à jour du Deployment. Ne rien déployer en mode dégradé.

> **Avant l’ouverture** | Contrôler l’accès HTTPS, les rôles, les sessions et les fichiers après changement de pod. Ne créer qu’un seul jeu de CronJobs après la première installation. En cas de conflit de gestion des champs, arrêter sans forcer.

---

# Changer de primaire en sécurité

**Haute disponibilité • Intervention du DBA**

La bascule est manuelle. Nommer un responsable de décision, horodater le début de l’incident et conserver les preuves hors des machines affectées. En cas de doute, garder les écritures fermées.

## 1   Isoler définitivement l’ancien primaire

Restreindre le trafic, suspendre les tâches et vérifier les opérations en cours. Empêcher l’ancien primaire d’accepter toute écriture, y compris par accès direct ou au redémarrage. Vérifier hors de la machine son arrêt électrique ou un dispositif d’isolement équivalent, appelé fencing. Conserver cette preuve avant toute promotion.

Un serveur injoignable ou retiré de la liste des points de terminaison peut encore écrire. Si son isolement ne peut pas être démontré, ne promouvoir aucun réplica. Contrôler aussi le quorum du plan de contrôle avant de modifier le routage.

## 2   Choisir le réplica sans perdre une confirmation

Comparer les deux réplicas survivants. Vérifier l’identifiant système et la même branche d’historique PostgreSQL. Examiner le journal reçu, son rejeu et l’état du récepteur sur chacun des deux serveurs.

```sql
SELECT pg_is_in_recovery(), pg_is_wal_replay_paused(),
       pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();
SELECT status FROM pg_stat_wal_receiver;
```

Exiger un réplica encore en récupération, dont le rejeu n’est pas suspendu et a rattrapé le journal reçu. Le récepteur peut être déconnecté après l’arrêt du primaire. Sur la même chronologie, retenir le candidat au point de rejeu le plus avancé (LSN). Vérifier que les dernières écritures acquittées sont couvertes. Une valeur élevée seule ne suffit pas.

## 3   Promouvoir, rattacher, puis rouvrir

Après autorisation, promouvoir un seul candidat. Rattacher le second réplica au nouveau primaire. Exiger le retour de la réplication synchrone et confirmer une écriture témoin avant de diriger le Service PostgreSQL vers le nouveau primaire. Avec un EndpointSlice géré par le SI, vérifier qu’il n’existe qu’une cible prête. Vérifier et renouveler les connexions persistantes. Contrôler la santé, la lecture et une écriture applicative avant réouverture.

Maintenir l’ancien primaire isolé. Le reconstruire depuis le nouveau primaire sur un répertoire de données neuf et le vérifier comme réplica. Ne jamais redémarrer l’ancien répertoire en écriture. Examiner les effets des tâches interrompues et les créneaux manqués avant reprise.

> **Si la preuve est incomplète** | Si un réplica manque, si les historiques divergent ou si une confirmation reste introuvable, arrêter la bascule sans perte. Faire décider d’une reprise documentée avec estimation de la perte possible.

---

# Mesurer la perte et le délai de reprise

**Haute disponibilité • Recette et limites**

Avant mise en service, fixer avec le SI l’objectif de perte maximale de données (RPO) et le délai cible de rétablissement (RTO) pour chaque fonction. Un essai technique fournit des mesures sur un scénario défini. Il ne garantit pas la disponibilité d’un site réel.

## 1   Conserver une preuve indépendante

Sur une copie isolée, sans courrier sortant, attribuer un identifiant unique à chaque écriture témoin. Enregistrer hors du primaire les confirmations effectivement reçues par le client. Séparer les refus et les demandes dont la réponse s’est perdue. Après bascule, retrouver chaque écriture confirmée une seule fois et comparer les contenus. Rechercher aussi les effets des demandes sans réponse.

Horodater la panne depuis une source indépendante. Mesurer séparément la première lecture réussie, la première nouvelle écriture confirmée et le retour stable du parcours applicatif. Indiquer l’intervalle entre deux sondes et tout décalage d’horloge. Une sonde de santé seule ne démontre ni l’écriture ni sa conservation.

## 2   Résultats sur données fictives

Essai du 30 décembre 2026 sur trois VM Debian 12 amd64 émulées. Deux coupures successives avec retour à trois nœuds entre les deux. Toutes les écritures confirmées ont été retrouvées. La bascule a été pilotée manuellement.

| Épreuve | Mesure et portée |
| --- | --- |
| Perte d’un nœud | Sans le premier secours, le primaire et l’autre réplica ont continué à écrire. 6 échecs de sonde HTTPS. Nouvelle création confirmée après 21,6 s. |
| Bascule de la base | Après arrêt vérifié du primaire, le secours choisi a été promu et le second rattaché. Sur la série entière, les 908 transactions témoins confirmées ont toutes été retrouvées. |
| Délai de reprise | Après la perte du primaire, première confirmation SQL à 88,5 s et première création web à 107,7 s. 32 échecs de sonde HTTPS. Au retour de l’ancien primaire, un contrôle TLS a refusé une connexion avant envoi. |
| Fichiers et sessions | Session et avatar relus aux cinq étapes. 117 sites confirmés et autant d’audits uniques. 13 demandes incertaines sans création constatée. Les 76 tables concordent sur les trois copies finales. |

## 3   Éprouver le mode dégradé et le retour complet

Tester la perte d’un réplica, puis l’absence de tout réplica synchrone. Contrôler le blocage des validations et leur issue au retour de la réplication. Vérifier la répartition des pods, les tâches, la connexion et les données après reconstruction du troisième nœud. Refaire une restauration sur copie indépendante selon la page 7.

> **Limites** | Les trois VM partagent un hôte Mac et un répertoire QEMU 9p en mode cache=none. Les essais ne couvrent pas la destruction de l’hôte, la perte du stockage, la perte simultanée de deux membres ni la panne complète d’un site. Qualifier ces cas et la charge réelle séparément.
