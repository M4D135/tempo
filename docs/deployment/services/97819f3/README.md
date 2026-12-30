# TEMPO pour les services informatiques · Linux amd64

**Édition HA32 du 30 décembre 2026 pour le binaire Rust `97819f3`.** Le pack prend en charge Docker Compose et Kubernetes. La variante K3s à trois nœuds est facultative. Le SI fournit les hôtes, le stockage partagé, le service PostgreSQL et les entrées HTTPS.

- [Fiche SI de 16 pages](Services-SI/Fiche-SI-conteneurs.pdf) et [version texte](Services-SI/Fiche-SI-conteneurs.md)
- [Préparation du kit, migration et contrôle des frontaux](Services-SI/LIRE-EN-PREMIER.md)
- [Profil Kustomize](Services-SI/ha/kustomization.yaml), [budget de disponibilité](Services-SI/ha/budget.yaml) et [contrôle de convergence en lecture seule](Services-SI/ha/verifier-web-ha.sh)

## Récupérer et vérifier le kit complet

Ce répertoire Git contient les guides, les contrôles, les modèles et les empreintes. L’archive interne de 248 263 645 octets, qui embarque les images, est distribuée dans le ZIP complet. Demander à l’équipe d’exploitation le fichier `TEMPO-SI-Conteneurs-amd64.zip` de cette édition et le transférer sur le poste Linux. La [somme du ZIP](TEMPO-SI-Conteneurs-amd64.zip.sha256) issue du dépôt sert de référence indépendante.

Placer le ZIP et sa somme dans un dossier vide. Exécuter ces commandes depuis ce dossier.

```sh
set -eu
sha256sum -c TEMPO-SI-Conteneurs-amd64.zip.sha256
unzip -q TEMPO-SI-Conteneurs-amd64.zip
cd Services-SI
sha256sum -c SHA256SUMS
```

Lire ensuite le mémo du dossier extrait. Pour un site existant, conserver les volumes et les paramètres privés, contrôler les sauvegardes et suivre la page 6 avant tout changement. Ne pas rejouer l’initialisation. Le profil K3s des pages 12 à 16 remplace uniquement l’étape de déploiement web standard.

## Portée de la recette

Trois VM Debian 12 amd64 sur un même hôte ont subi deux coupures successives. Après le retour d’un réplica, le primaire a été arrêté, un réplica promu manuellement et l’ancien primaire reconstruit en secours. Les trois copies finales contenaient les 117 sites confirmés et leurs 117 événements de création, ainsi que les 908 transactions témoins confirmées. Les 242 écritures confirmées du plan de contrôle ont été retrouvées.

| Incident | Première confirmation SQL | Première création web confirmée |
|---|---:|---:|
| Perte d’un réplica | 1,6 s | 21,6 s |
| Perte du primaire | 88,5 s | 107,7 s |

Les délais sont propres au banc. Sur 543 sondes HTTPS, 38 ont échoué. Une vérification TLS a refusé une connexion lors du retour d’un frontal. La cause reste à établir. Pour réadmettre un frontal, contrôler le nom, le certificat et la réponse applicative sur sa propre adresse.

Les tests ne couvrent pas la destruction de l’hôte, la perte du stockage, une partition réseau ou deux nœuds indisponibles simultanément. Éprouver la bascule, l’isolement de l’ancien primaire et la restauration sur l’infrastructure du SI avant mise en service. Le contrôle de convergence indique l’état des pods et du Service. Il ne prouve pas la durabilité de la base ni celle des fichiers.
