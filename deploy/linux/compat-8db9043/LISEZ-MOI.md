# Disponibilité après redémarrage du serveur dédié

**Pour les installations Linux déjà faites avec le lanceur .sh** sur Debian 12 amd64 et l’état standard `/var/lib/tempo-linux`. Ne pas déployer cette unité sur un cluster ou avec le kit de services séparés. Le DVD amorçable inclut déjà cette logique dans `tempo-demarrage.service`.

La première sonde HTTPS peut répondre avant que les opérations de démarrage et le suivi des adresses aient libéré le verrou d’instance. L’unité attend Docker, le verrou puis les validations TEMPO, y compris les identités et HTTPS. Une seule réponse HTTP ne déclenche pas l’état prêt. Les nouvelles tentatives sont limitées dans le temps. Un échec persistant signale une unité en erreur. Aucune réinstallation, réinitialisation de compte ou opération de restauration n’est lancée.

## Installation sur un hôte déjà équipé

Depuis le dossier du correctif vérifié, assurez-vous que les deux chemins de destination sont libres et que l’instance existe. Exécutez le bloc sous un compte habilité à administrer cet hôte.

```sh
set -eu
sha256sum -c SHA256SUMS
sudo test -x /var/lib/tempo-linux/current-package/tempo
sudo test ! -e /etc/systemd/system/tempo-demarrage.service
sudo test ! -e /etc/systemd/system/tempo-disponible.service
sudo test ! -e /usr/local/sbin/tempo-disponible
sudo install -m 0755 tempo-disponible /usr/local/sbin/
sudo install -m 0644 tempo-disponible.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tempo-disponible.service
sudo systemctl is-active tempo-disponible.service
```

Le résultat attendu est `active (exited)` après le succès des contrôles. Cette unité indique la disponibilité au démarrage. Pour le suivi continu, gardez la supervision de l’instance. Contrôlez les identités, les pièces jointes et les tâches après le prochain redémarrage planifié.

## Retrait

Arrêtez et désactivez uniquement l’unité ajoutée avec `sudo systemctl disable --now tempo-disponible.service`. Après avoir comparé les fichiers installés au présent dossier, retirez les deux fichiers ajoutés et lancez `sudo systemctl daemon-reload`. Conservez le dossier d’état, les volumes et les sauvegardes.
