# TEMPO pour le SI · Conteneurs séparés

**Kit 97819f3 pour Linux amd64. Prenez ce dossier seul.** Il contient l’image TEMPO Linux amd64, l’image facultative PostgreSQL 16, les modèles Compose et Kubernetes, l’outil Rust de préparation et le guide. La VM Debian, le lanceur du serveur dédié et le proxy Caddy ne sont pas requis.

Le parcours haute disponibilité est facultatif. Pour un déploiement sur trois nœuds, lisez la section dédiée et les pages 12 à 16 de la fiche avant de déployer le web.

Pour une base existante, consultez d’abord la page 6 de la [fiche SI](Fiche-SI-conteneurs.pdf). Sauvegardez la base et les fichiers au même point de cohérence. Conservez les paramètres et les secrets du site. Ne rejouez pas la première initialisation.

## 1. Préparer les fichiers sur un poste Linux amd64

Comparez d’abord la somme du ZIP avec la valeur reçue par un canal indépendant. Arrêtez à la moindre différence. Décompressez l’archive de transfert puis placez-vous dans le dossier `Services-SI`. Utilisez un compte ordinaire, un dossier privé accessible en écriture et autorisant l’exécution, les utilitaires GNU et tar avec gzip. Sur un support monté noexec, recopiez tout le dossier Services-SI sur ce volume de travail. Le script ne contacte aucun service distant et ne demande aucun secret.

```sh
sha256sum -c SHA256SUMS
URL=https://tempo.exemple.fr
sh ./preparer-si.sh prod "$URL"
cd Tempo-prod
```

Remplacez l’adresse d’exemple par le nom HTTPS réel. Pour un registre privé, ajoutez en troisième argument l’image TEMPO après son import dans le registre du SI, par exemple `registre.exemple.fr/metier/tempo:97819f3c0002`. Utilisez le digest vérifié pour figer l’image. Si vous devez obtenir l’image du kit avant son import, préparez un premier dossier sans troisième argument. Faites charger et vérifier `Tempo-prod/images/app.tar.gz` par le SI, puis relancez le préparateur depuis un autre répertoire neuf avec la référence définitive. Utilisez uniquement ce second dossier pour le déploiement. Pour la recette, remplacez `prod` par `staging` et entrez dans `Tempo-staging`. Le script refuse un répertoire existant. Une URL sans HTTPS est refusée.

Le dossier produit contient `site/` et le kit d’origine intact dans `Tempo-services/`. **Transférez tout le dossier généré avec ses liens symboliques** si vous le déplacez. Les liens `tempo`, `images`, `images.json` et `RECETTE.md` permettent de suivre la fiche depuis ce dossier. Le préparateur ajoute le contrôle des tâches au dossier `site/kubernetes/taches/` en production. La variable `URL` doit être rétablie si vous changez de terminal. Ne placez aucune valeur privée dans ce dossier. Conservez la fiche et le manifeste de transfert.

## 2. Raccorder le SI

Reprenez la [fiche SI](Fiche-SI-conteneurs.pdf) page 2 à « Préparer PostgreSQL et le coffre ». Le site et les deux jeux de manifestes ont déjà été générés. Comme dans le guide intégré, le parcours A utilise Kubernetes et le parcours B utilise Docker Compose. Choisissez un seul parcours. La configuration ne contient aucune valeur secrète.

| Composant | Responsabilité |
| --- | --- |
| PostgreSQL 16 géré par le SI | Base UTF-8, deux rôles et deux accès séparés, sauvegardes. Ne chargez pas l’image PostgreSQL et ne joignez pas le fichier postgres.yaml dans ce cas. |
| Migration puis initialisation | Deux exécutions ponctuelles avec des droits distincts. L’initialisation est réservée à une base neuve. |
| Web | Image TEMPO, port 3000 interne, volume persistant pour les téléversements et frontal HTTPS du SI. |
| Tâches | Un seul ordonnanceur par environnement. Dix tâches applicatives en production, neuf actives initialement. Aucune en DEV et STAGING. |
| Sauvegarde et restauration | À organiser par le SI pour PostgreSQL et les fichiers persistants. Tester sur une copie avant la mise en service. |

### Docker Compose

Depuis `Tempo-prod`, avec PostgreSQL géré par le SI, les commandes de la page 3 commencent ainsi.

```sh
export COMPOSE_PROJECT_NAME=tempo-prod
export COMPOSE_FILE=site/compose.yaml
```

Avec PostgreSQL fourni, choisissez à la place `COMPOSE_FILE=site/compose.yaml:site/postgres.yaml`. Conservez ce choix pour les arrêts, mises à jour et redémarrages. Pour dev et staging, utilisez le nom du projet correspondant. Les deux modes utilisent les sondes natives du kit. Ne reprenez aucune ancienne surcharge.

Le web et le planificateur attendent une connexion à PostgreSQL au démarrage en cas d’erreur transitoire reconnue. Les tâches ponctuelles, la migration et l’initialisation ne sont pas rejouées. À chaque nouvelle session, rétablissez les variables Compose. Avant toute recréation de conteneur, réinjectez ses paramètres et accès depuis le coffre. Vérifiez le web sur `/api/health`. Le seul statut 200 de `/api/ready` confirme la réponse du processus sans tester la base. N’activez pas le profil horloge avant la fin de la première installation.

### Kubernetes

Conservez Compose hors du cluster. Le registre interne ou le préchargement local des images, le stockage, l’espace de noms, les Secrets et la terminaison TLS relèvent du SI. Consultez la [note sur IPv6](Kubernetes-IPv6.md) si nécessaire. La [note K3s](K3s-reseau-isole.md) et les exemples réseau s’adressent uniquement à un banc jetable sans passerelle.

La page 4 de la fiche décrit les étapes séparées pour la configuration, les migrations et l’initialisation sur base neuve. Attendez la réussite de chaque Job avant de poursuivre. Si vous avez choisi le web standard à un réplica, déployez-le avec `kubectl -n "$NS" apply -f site/kubernetes/03-web.yaml`. Ne lancez jamais `apply -f` sur le dossier complet.

**Option K3s pour un seul réplica web.** Conservez le web natif par défaut. Si le besoin a été confirmé sur une copie de votre site, la [page 11 de la fiche SI](Fiche-SI-conteneurs.pdf) décrit une variante de la seule étape web. Le fichier `attente-web.yaml` est dans le ZIP, en dehors du kit intégré et du DVD. Le préparateur ne le copie pas et ne l’active pas. Dans un sous-dossier `site/kubernetes/web/` neuf, placez ce fichier sous le nom `kustomization.yaml` à côté d’une copie exacte de votre `03-web.yaml`. Vérifiez le rendu puis appliquez uniquement ce dossier avec Kustomize. Ne cumulez pas cette commande avec l’application directe de 03-web.yaml. L’option des trois tâches reste indépendante.

Sur le premier redémarrage du banc isolé, le conteneur web a démarré avant la base et a dû repartir deux fois. Une indisponibilité de connexion a été observée, sans preuve suffisante pour attribuer les deux sorties à une cause précise. DNS, réseau de services et état de PostgreSQL doivent être contrôlés sur le site.

Avec le complément, le premier démarrage du nouveau conteneur a réussi au premier contrôle. Après un redémarrage complet de la VM de test, le précontrôle a signalé une indisponibilité, puis a réussi au deuxième essai. Le compteur web est passé de 0 à 1, sans relance supplémentaire. Trois sondes de démarrage TCP ont échoué pendant cette attente, sur un seuil de 36. La sonde HTTPS a ensuite répondu 200. Le résultat porte sur un nœud isolé et un redémarrage complet avec ce complément. Avant de le reprendre, testez la configuration de votre site et contrôlez aussi les événements, les droits, la connexion et les fichiers.

**Précision sur le guide d’administration intégré au kit.** Les pages 4 et 7 de ce guide décrivent les manifestes nus. Avec ce dossier de transfert, utilisez plutôt les pages 5 et 9 de la [fiche SI](Fiche-SI-conteneurs.pdf) pour les tâches de production. Une fois le premier compte créé et le site validé, comparez les deux fichiers `04-taches.yaml` puis inspectez `kubectl kustomize site/kubernetes/taches`. Le rendu doit contenir dix CronJobs, dont neuf actifs et la recharge suspendue. La commande `kubectl -n "$NS" apply -k site/kubernetes/taches` conserve le contrôle de connexion préalable pour les trois tâches à cinq minutes. Appliquer le fichier `04-taches.yaml` directement annulerait cette protection. Les tâches ne sont jamais relancées par ce contrôle.

### Variante à trois nœuds K3s

Ce parcours est facultatif. Pour un site neuf, suivez les pages 12 à 16 de la [fiche SI](Fiche-SI-conteneurs.pdf) avant d’appliquer le web. Le répertoire `ha/` du ZIP contient les deux fichiers Kustomize à associer au manifeste web du site et au précontrôle `attente-web.yaml`. Le préparateur ne les active pas. Si vous ajoutez le montage de l’autorité PostgreSQL, faites-le dans le manifeste du site avant sa copie. Conservez le volume uploads en première position. Utilisez cette variante à la place du manifeste web standard et de la variante à un seul réplica. Les trois variantes Kubernetes partagent les mêmes étapes de migration, d’initialisation et de contrôle des tâches.

Le SI fournit trois nœuds Linux amd64 disponibles, un frontal redondant, un volume `tempo-uploads-ha` lié en mode ReadWriteMany et un service PostgreSQL privé pointant vers un seul primaire. Préparez et validez les certificats, les politiques réseau et les droits des deux rôles de base avant les opérations. Le ZIP n’installe ni le cluster, ni une base répliquée, ni un mécanisme d’isolement de l’ancien primaire. Les exemples de réseau K3s isolé sont réservés au banc jetable à un nœud sans passerelle.

Avant travaux, vérifiez les API des trois serveurs, la présence d’un chef etcd, trois membres votants, aucun membre en apprentissage et trois nœuds `Ready`. Sur le banc vierge, pendant les imports d’images, une élection a été perdue et un serveur K3s s’est arrêté avec le code 0 après l’arrêt d’etcd. Une politique de reprise sur erreur seule ne couvre pas ce cas. L’équipe a retenu `Restart=always` et `RestartSec=10` dans la section `[Service]` des trois unités systemd, avec `StartLimitIntervalSec=1800` et `StartLimitBurst=5` dans `[Unit]`. Ces réglages propres au banc ne sont pas inclus dans le ZIP. Faites valider la politique de reprise par le SI, surveillez les arrêts et diagnostiquez la cause avant toute nouvelle tentative si la limite est atteinte.

Une reprise sans perte d’écriture confirmée exige une réplication synchrone effective, l’isolement vérifié de l’ancien primaire et le choix d’un réplica à jour. La promotion du banc est manuelle. Si une réponse est manquante, contrôlez les effets en base avant tout nouvel envoi. Mesurez séparément le délai de rétablissement des écritures, du web et des fichiers. Les résultats du banc ne constituent ni un engagement de délai ni une garantie de résilience du stockage partagé.


#### Contrôler le retour des trois réplicas

Depuis le dossier extrait Services-SI, après déploiement ou retour du nœud, vérifiez le contexte courant puis exécutez le [contrôle de convergence](ha/verifier-web-ha.sh) avec un compte habilité en lecture. Définissez NS pour votre espace de noms.

```sh
kubectl config current-context
sh ha/verifier-web-ha.sh "$NS"
```

Le contrôle utilise sh, awk et kubectl. Il lit le Deployment, le budget de disponibilité, le PVC et le Service, puis liste les pods et les EndpointSlices de l’espace choisi. Il vérifie que les trois pods sont prêts sur trois nœuds, que leurs identifiants correspondent aux cibles prêtes du Service et que le volume attendu est lié en ReadWriteMany. Il ne consulte aucun Secret et ne modifie aucun objet.

Un code nul indique que le profil web a retrouvé ses trois réplicas au moment des lectures. Tout code non nul impose un diagnostic avant maintenance. Avec un seul nœud hors service et deux pods sains, un refus est attendu. Les lectures successives peuvent aussi coïncider avec une mise à jour. Vérifiez séparément le quorum, les connexions réelles à PostgreSQL, la conservation des fichiers et un parcours HTTPS authentifié. Interrompez la maintenance si l’un de ces contrôles échoue.

#### Réadmettre un frontal après son redémarrage

Une connexion a été refusée avant envoi lors du retour d’un frontal sur le banc. Le client a rejeté le certificat. La cause exacte reste à établir. La sonde TCP du banc vérifiait seulement que le port était ouvert. Exigez sur le répartiteur un contrôle HTTPS avec le nom du service, l’autorité approuvée et une réponse applicative conforme. Gardez hors du trafic chaque cible qui échoue. Conservez la vérification TLS.

Pour une cible qui termine TLS sur le port 443, définissez dans un terminal du SI l’origine URL, le chemin absolu AC du certificat public de confiance, l’adresse IP_CIBLE du frontal isolé et ENV_TEMPO parmi prod, staging ou dev. N’utilisez pas l’adresse partagée du répartiteur pour éprouver une cible individuelle. Exemple de réception manuelle depuis Services-SI, à répéter pour chaque adresse approuvée.

```sh
(
  set -eu
  for passage in 1 2 3
  do
    python3 ./verifier-https.py "$URL" "$AC" "$ENV_TEMPO" --resolve "$IP_CIBLE"
    if [ "$passage" != 3 ]; then sleep 5; fi
  done
)
```

Attendez trois séries complètes de neuf succès et un code de sortie nul, puis vérifiez le parcours authentifié. En cas d’échec, contrôlez la chaîne, le nom présenté, l’heure et le chargement du certificat par le frontal. Ce contrôle manuel ne modifie aucune règle du répartiteur. Si le frontal interne utilise un autre port, configurez le contrôle de santé du SI sur le port et le nom réels.


#### Ce que la recette a montré

La fiche, page 16, donne les délais mesurés. Une fois les deux coupures et les deux retours terminés, on a retrouvé les 117 créations confirmées avec un seul événement d’audit chacune, les 908 écritures témoins confirmées dans PostgreSQL et les 242 mises à jour confirmées dans le plan de contrôle. Les dix tâches planifiées ont été traitées séparément des coupures. Les essais ne prouvent pas l’exécution unique d’une tâche interrompue.

La restauration de la capacité totale a pris davantage de temps que la première réponse correcte du web. Des erreurs HTTPS, des pertes d’élection et des délais dépassés ont été observés. Conservez des ressources réservées au plan de contrôle, surveillez les délais d’accès à etcd et rejouez la recette à charge nominale sur les hôtes du SI. Les VM du banc partageaient le même Mac et le même stockage de fichiers. Un volume ReadWriteMany ne garantit à lui seul ni réplication ni reprise après perte du stockage.

### Migration interrompue ou statut indéterminé

Sur le banc, K3s a redémarré sur le nœud du Job pendant une période de réélection. Le conteneur de migration a signalé le motif `Unknown` et une sortie 255. La cause exacte reste indéterminée. PostgreSQL recensait déjà les 73 migrations de cette révision. Un code de sortie décrit l’exécution du processus. Vérifiez séparément les opérations validées en base, le schéma résultant et les droits accordés.

1. Gardez les écritures et les tâches suspendues. N’initialisez pas le site. Notez le contexte, l’espace, l’image et l’heure. Conservez les événements et les traces expurgées hors du pod. Rétablissez le quorum et la stabilité des API. Vérifiez auprès du DBA que le bon primaire est accessible et que l’ancienne opération ne tourne plus.
2. Faites contrôler par le DBA les opérations terminées et inachevées avec la requête de `site/recette.sql` ci-dessous. Le compte applicatif ne doit pas pouvoir lire cette table. Comparez les migrations attendues, leurs empreintes, le schéma, les objets et les permissions à la révision choisie. Le nombre 73 est propre à ce kit.
3. En présence d’une opération inachevée, d’un verrou actif, d’un écart d’empreinte ou d’un doute sur le primaire, arrêtez la procédure. Préservez les sauvegardes. N’éditez pas l’historique des migrations. Faites décider d’une correction ou d’une restauration par le DBA.

```sql
SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS appliquees,
       count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS inachevees
FROM _prisma_migrations;
```

Sur le banc, une fois la stabilité rétablie et les vérifications terminées, l’équipe a conservé le premier Job et soumis un nouveau Job nommé `tempo-migration-reprise` après validation stricte côté serveur. Seul le nom du manifeste validé a changé. La reprise a réussi. Le contrôle avant et après a retrouvé 73 migrations terminées, aucune inachevée, 76 tables et la même empreinte du contrôle sur les trois serveurs.

Ce constat est propre à cette révision et à cet état de la base. Pour reprendre sur votre site, obtenez d’abord l’accord du DBA, une sauvegarde cohérente et la preuve d’arrêt du traitement précédent. Conservez l’original, préparez un nom de Job neuf et reprenez le manifeste de migration de confiance. N’utilisez pas une copie brute d’un objet Kubernetes en cours. Validez le nouveau Job côté serveur, lancez-le une seule fois puis vérifiez son achèvement, ses traces et les contrôles de la base avant toute suite. Retirez les accès de migration temporaires. Ne rejouez pas l’initialisation.

## 3. Vérifier avant ouverture

Vérifiez les droits, la première connexion et les tâches (page 5). Contrôlez un compte et un fichier après redémarrage, puis une restauration dans un environnement distinct (pages 6 et 7). Conservez les résultats dans une copie de `RECETTE.md`. Avant de mettre à jour un site, identifiez les dossiers de la version en service et de la nouvelle version. Conservez le projet, les volumes et les paramètres du site. Évitez les fichiers de surcharge provenant d’une livraison antérieure.

### Contrôle HTTPS avec une autorité de certification privée

Pour une chaîne reconnue par `./tempo services verify`, exigez quatre OK. Avec certaines autorités privées, la commande de cette révision peut afficher quatre échecs de statut 0 même si `SSL_CERT_FILE` est défini. Ce code ne correspond pas à un statut HTTP du serveur. Conservez ce résultat séparément et vérifiez le DNS, le nom du certificat, sa validité et sa chaîne. Le contrôle supplémentaire de la [fiche SI, page 10](Fiche-SI-conteneurs.pdf) permet de qualifier directement le frontal avec l’autorité du SI.

Depuis le dossier `Services-SI` du ZIP vérifié, sur un poste Linux équipé de Python 3.9 ou ultérieur et de curl avec prise en charge TLS, adaptez les valeurs suivantes. Utilisez le certificat **public** PEM obtenu par un canal de confiance, vérifié indépendamment et désigné par un chemin absolu. N’indiquez aucune clé privée. Choisissez `prod`, `staging` ou `dev` selon la cible.

```sh
URL=https://tempo.exemple.fr
AC=/chemin/autorite-publique.pem
python3 ./verifier-https.py "$URL" "$AC" prod
```

Le script utilise `curl --cacert` en accès direct, avec vérification du nom TLS et sans suivre les redirections. Il ignore les réglages utilisateur de curl et de proxy. Sur un banc isolé sans DNS, le seul argument supplémentaire `--resolve` suivi de l’IP du frontal approuvé permet de conserver le nom TLS. Ce script est fourni dans le ZIP, séparément de l’archive intégrée au DVD.

Exigez neuf lignes OK et un statut final nul. La sonde GET `/api/health` doit répondre 200 avec un seul en-tête `x-tempo-environment` conforme et un JSON exact. Les quatre chemins indiqués page 10 doivent répondre 404 en GET et en POST vide. Toutes les réponses doivent inclure un seul en-tête `Strict-Transport-Security` avec une directive `max-age` d’au moins 31 536 000 secondes. Si une vérification échoue, corrigez le frontal ou la chaîne de confiance avant l’ouverture. N’écartez pas une erreur TLS. Contrôlez séparément la connexion et les données de l’instance conformément à la page 5.
