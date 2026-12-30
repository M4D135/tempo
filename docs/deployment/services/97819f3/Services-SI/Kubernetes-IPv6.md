# TEMPO · Kubernetes sur un réseau de pods IPv6

Le kit cible Linux amd64. Sur un cluster où les pods et les sondes utilisent IPv4, conservez la valeur initiale `0.0.0.0`. Sur un réseau de pods exclusivement IPv6, faites écouter le serveur sur `[::]`. L’adresse d’écoute est interne au pod. Elle ne modifie ni le nom HTTPS public ni la politique d’accès au service.

## Avant la première installation

1. Vérifiez le contexte Kubernetes, l’espace de noms et la famille des adresses de pods. Le réseau de la machine hôte peut être différent.
2. Exécutez la configuration du kit comme indiqué dans le guide d’administration. Dans le fichier généré `kubernetes/00-config.yaml`, donnez à `data.HOSTNAME_TEMPO` de la ConfigMap `tempo-config` la chaîne `"[::]"`, crochets inclus. Gardez le port interne 3000.
3. Vérifiez que PostgreSQL et la résolution de noms sont joignables depuis ce réseau. Appliquez les manifestes selon la séquence du guide. Répétez la personnalisation après chaque génération, ou conservez-la dans vos surcharges versionnées.
4. Attendez la disponibilité du déploiement et contrôlez le service depuis un pod du même espace. Vérifiez le stockage après redémarrage, la première connexion et les tâches. L’entrée HTTPS reste à configurer sur le domaine du site.

## Diagnostic sur une instance existante

Une réponse locale sur 127.0.0.1 et un refus de connexion à l’adresse IPv6 du pod signalent une écoute IPv4 seule. Vérifiez d’abord le contexte et définissez `NS` sur l’espace TEMPO ciblé. Une modification de l’adresse relance le déploiement et peut interrompre le service. Opérez dans une fenêtre de maintenance après sauvegarde.

```sh
kubectl config current-context
kubectl -n "${NS:?}" get pods -o wide
kubectl -n "$NS" set env deployment/tempo-web 'HOSTNAME_TEMPO=[::]'
kubectl -n "$NS" rollout status deployment/tempo-web
kubectl -n "$NS" get service tempo-web
```

La variable explicite du déploiement prime sur la ConfigMap. Si vous avez ajouté cette surcharge pour le diagnostic, inscrivez le choix définitif dans la configuration gérée par le site avant de la retirer. Pour revenir à la valeur de la ConfigMap, utilisez `kubectl -n "$NS" set env deployment/tempo-web HOSTNAME_TEMPO-` et contrôlez de nouveau la disponibilité.
