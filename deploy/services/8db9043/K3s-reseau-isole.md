# K3s sur une VM de recette sans passerelle

**Pour un SI équipé de Kubernetes, passez directement au déploiement des manifestes TEMPO.** Le redémarrage du nœud, son réseau et son DNS relèvent de la plateforme. Ne copiez aucun fichier de cet exemple sur un cluster existant.

## Ce qui a changé sur le banc jetable

La VM Debian 12 amd64 possède une interface privée et aucune route par défaut. Une adresse ajoutée à la main avec `ip` disparaît au redémarrage. Sur cette machine, le noyau doit pouvoir choisir une route vers les IP des services avant la traduction de destination. La configuration persistante de systemd-networkd fixe l’adresse source et la route du réseau des services. Le précontrôle attend cette configuration avant que systemd lance K3s. Il refuse toute passerelle sur ce banc.

Le nœud unique utilise `enp0s1`, l’adresse `10.0.2.15/24`, les pods `10.42.0.0/16` et les services `10.43.0.0/16`. La configuration du serveur K3s doit correspondre à ces paramètres pour le nœud, l’adresse annoncée, l’interface de Flannel et les deux plages. Le réseau privé est isolé en dehors de la VM. Ces adresses sont propres au test. Ne réutilisez pas une plage qui recouvre un réseau du site.

| Fichier inerte dans `exemple-k3s` | Rôle sur cette VM |
| --- | --- |
| `05-tempo-grappe.network.example` | Profil réseau local dans `/etc/systemd/network/` pour une interface contrôlée par systemd-networkd. |
| `tempo-grappe.conf.example` | Liste des modules dans `/etc/modules-load.d/`. |
| `tempo-grappe-ready.example` | Garde exécutable à placer sous `/usr/local/sbin/tempo-grappe-ready`, propriété de root, sans écriture publique. |
| `20-reprise.conf.example` | Extrait des directives de démarrage de l’unité K3s, à rapprocher de l’unité distribuée avant toute adaptation. |

Ces extraits ne constituent ni un installateur de K3s ni un remplacement de son unité. Le banc dispose déjà du binaire K3s, de ses images hors ligne, du stockage, de la résolution interne et des images TEMPO et PostgreSQL. Il utilise un nœud, sans mesure de haute disponibilité. Les sondes du web restent actives. Aucune modification du délai des tâches n’est nécessaire pour effectuer le diagnostic.

## Contrôle après redémarrage

Depuis la console privée du banc, vérifiez l’adresse, la route, l’absence de passerelle et le retour du plan de contrôle. Les commandes ci-dessous sont en lecture seule. Définissez `NS` pour l’espace de noms de test.

```sh
ip -br -4 addr show dev enp0s1
ip -4 route get 10.43.0.1
ip -4 route list default
ip -6 route list default
systemctl show k3s -p ActiveState -p Result -p NRestarts
k3s kubectl get nodes
k3s kubectl -n "$NS" get deployment,svc,pvc,cronjob,job
k3s kubectl -n "$NS" rollout status deployment/tempo-web --timeout=180s
```

Le précontrôle ne garantit pas que Kubernetes a déjà enregistré l’adresse du nœud. Lors d’une première création lente, le processus du proxy a quitté après avoir obtenu cette adresse tardivement. Le [gestionnaire de nœud de kube-proxy](https://raw.githubusercontent.com/kubernetes/kubernetes/master/pkg/proxy/nodemanager/nodemanager.go) décrit ce cas. L’unité attend dix secondes après un échec et borne les démarrages à trois par demi-heure. Si le compteur augmente encore, examinez les événements du nœud, sa capacité, le DNS interne et les routes avant de relancer. Ne remplacez pas ce diagnostic par une boucle de redémarrage.

Vérifiez aussi la réponse du service interne, la conservation de la session et des fichiers, puis les résultats des Jobs dans la base. Un nœud `Ready` ou un objet CronJob ne prouve pas que le traitement est passé. Ne rejouez aucune tâche métier unitaire à l’aveugle. Pour revenir en arrière sur une VM de recette, restaurez son instantané antérieur ou ses fichiers réseau et son unité sauvegardés depuis la console de l’hyperviseur.
