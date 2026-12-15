# Tempo • Recette Linux du pack de services

**15 décembre 2026** · [Livraison des services](https://github.com/M4D135/tempo/releases/tag/services-20261215) · [Guide d’administration](https://github.com/M4D135/tempo/blob/services-20261215/docs/deployment/services/Tempo-guide-administration.pdf)

## Périmètre

Installation neuve avec Docker Compose, PostgreSQL conteneurisé et identité locale. Le profil de production est utilisé avec une organisation et un compte de test. L’invité Linux est isolé du réseau extérieur. Aucun accès à une installation Tempo existante.

| Composant | Version ou référence |
|---|---|
| Système invité | Debian 13 « trixie » amd64, noyau 6.12.121+deb13-cloud-amd64 |
| Virtualisation | QEMU en émulation x86-64, 4 processeurs virtuels, 5,5 Gio de mémoire et disque de 22 Gio |
| Moteur | Docker Engine 29.10.1 et Docker Compose 5.8.0 |
| Application | `tempo-bundle/app:be430f5628a2` |
| Base de données | PostgreSQL 16.15, image fournie dans le pack |
| Archive | `Tempo-services-amd64.tar.gz` |
| SHA-256 de la livraison | `d093d0733e02c264568424a3f0707558eac9f7e7a78f6716ebc04765f9ba3314` |

## Traçabilité

La VM a reçu l’archive initiale avant l’ajout de la page Proxmox. Après vérification de cette archive, le PDF et le mode opératoire ont été actualisés dans la VM. Docker a renvoyé les empreintes des manifestes OCI lors du contrôle des images. Le fichier images.json et les consignes ont donc été précisés pour distinguer ces empreintes de celles des configurations. Les deux ID affichés correspondent à manifest_digest et la plateforme à linux/amd64.

Le poste de fabrication a relu l’archive finale dans son intégralité. La VM a vérifié la totalité des 23 fichiers contre le SHA-256 de chacun après actualisation de la documentation et des métadonnées. Les deux images, les scripts, le SQL et les modèles déployés sont restés identiques.

## Contrôles sous Linux avec Docker Compose

| Étape | Observation |
|---|---|
| Chargement | Les deux imports `docker load` ont réussi sans téléchargement depuis un registre. IDs et architecture vérifiés par `docker image inspect`. |
| Configuration | Génération de `site/` pour une origine HTTPS de test. Validation Compose avec les fichiers `compose.yaml` et `postgres.yaml`. Aucun port hôte publié par les services. |
| Base et droits | Création par `site/base.sql`. L’application peut utiliser le schéma public, sans y créer d’objet ni modifier l’historique Prisma. |
| Migrations | 73 migrations terminées, aucune inachevée. Nouvelle exécution du service de migration réussie sur la base existante. |
| Première installation | L’assistant est armé. La page de connexion redirige vers l’installation. Création d’une organisation et d’un administrateur via le service applicatif dans le conteneur. L’assistant se ferme et le code consommé est refusé. |
| Frontal | Nginx 1.26.3 avec le fichier `site/nginx.conf` et un certificat de test approuvé par le client. `verifier.py` confirme la santé en production sur HTTPS et trois réponses 404 sur les chemins réservés. |
| Persistance | Remplacement des conteneurs PostgreSQL et web avec `--force-recreate`, en gardant les deux volumes. Identifiants de conteneurs différents. Même organisation, même compte, assistant fermé et fichier témoin de nouveau lisible dans `/app/uploads` par l’UID 1001. La santé et les contrôles HTTPS passent à nouveau. |
| Connexion HTTPS | Après remplacement, l’assistant renvoie vers la connexion. Un envoi de l’action de connexion du client avec le compte de recette provoque l’émission du cookie, la création d’une session et la redirection vers l’accueil. Les requêtes HTTP ont été automatisées sans navigateur graphique. |
| Planification | Le profil horloge a exécuté automatiquement `attendance-reminders`, `email-outbox` et `shift-swap-expiry` au créneau de cinq minutes. Après arrêt du planificateur, les sept autres services ont été lancés ponctuellement. Les dix noms du calendrier correspondent exactement aux dix derniers états `SUCCEEDED` dans la base. Aucun envoi SMTP réel. |
| Restauration SQL | Export PostgreSQL au format personnalisé, puis restauration dans une autre base vide du même serveur avec le rôle propriétaire. Les sorties de `site/recette.sql` sont identiques, au nom de la base près. L’exercice comprend les dix résultats des traitements. La restauration intégrale du site reste à faire sur la plateforme cible. |
| Reprise automatique | Après redémarrage du moteur Docker dans la VM, les trois services repartent sans commande Compose. PostgreSQL et le web sont sains. Le planificateur reconnaît dix tâches en Europe/Paris. Le fichier et les compteurs SQL persistent. L’API répond 200. |

## Contrôles complémentaires

Les modèles de production, de développement et de préproduction ont été générés séparément. Les contrôles statiques couvrent la répartition des variables, la cohérence des commandes et l’absence de publication de ports par défaut. Les 31 ressources Kubernetes produites ont passé le contrôle de schéma avec kubeconform. Aucun déploiement sur un cluster Kubernetes n’a été réalisé.

## À confirmer par l’équipe infrastructure

- **Proxmox VE** — La recette valide la pile Linux et Compose sous QEMU. Faire confirmer le système invité et le moteur disponibles. Un hébergement exclusivement en CT LXC nécessite une étude spécifique. Voir la page 10 du guide.
- **Réseau et identité du site** — Vérifier DNS, certificat et chaîne de confiance, routage privé, accès à la base et politiques de filtrage réelles.
- **Données** — Valider les sauvegardes de la base, des téléversements et du coffre, puis restaurer l’ensemble sur une copie isolée. Confirmer la reprise après redémarrage du système invité et après déplacement éventuel de la VM.
- **Exploitation** — Tester le relais SMTP s’il est activé, la supervision, les alertes et le dimensionnement sous charge. L’émulation ne permet pas de déduire les performances de production.

La décision d’ouverture appartient à l’équipe du site après la [fiche de mise en service](https://github.com/M4D135/tempo/blob/services-20261215/deploy/services/RECETTE.md). La reprise des comptes et des données d’une instance existante est hors du périmètre de cet essai.

## État de la suite générale du projet

En complément de la recette Compose, la compilation, le typage et le lint applicatifs sont passés sur le poste de fabrication. La suite générale lancée sous macOS a donné 2 863 tests réussis, 40 ignorés et 5 échecs. Deux dépassements de délai ont disparu à la reprise. Deux tests d’interruption du menu d’installation VM et un test du relais TCP restent sans validation. Ce menu et ce relais sont absents du parcours Compose testé.
