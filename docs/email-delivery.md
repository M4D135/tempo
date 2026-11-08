# Livraison des emails et rappels

Tempo conserve d’abord l’événement email dans `EmailOutbox`, dans la même
transaction PostgreSQL que la demande ou la notification interne. Une transaction
annulée ne produit aucun email. Le worker séparé compose et envoie les messages
après le commit ; un problème SMTP ne fait pas échouer une décision métier déjà
validée. Les détails et commentaires RH restent dans l’application.

## Consulter le suivi

La page **Administration → Livraison des notifications** (`/admin/notifications`)
exige la permission `user.manage`. Elle montre uniquement les compteurs et les
10 derniers codes de livraison de l’organisation connectée, sans adresse email,
corps de message, motif privé ou jeton signé.

| Statut affiché | État | Signification |
|---|---|---|
| À envoyer | `PENDING` | Événement en attente ou reprise prévue. |
| En cours | `PROCESSING` | Un worker détient temporairement la livraison. |
| Remis au serveur email | `SENT` | Le serveur SMTP a accepté le destinataire. La réception en boîte et la lecture ne sont pas garanties. |
| Non envoyés | `SKIPPED` | SMTP absent, préférence désactivée, destinataire devenu inéligible ou événement dépassé. État terminal. |
| Expirés | `EXPIRED` | La fenêtre de livraison de 24 heures est dépassée. |
| En échec | `FAILED` | Les six tentatives ont été consommées. |

« Configuré » signifie que les paramètres nécessaires sont présents et que le
port est valide. Cela ne constitue pas un test de connexion ni de réception.

## File, reprises et conservation

La clé `(organizationId, userId, sourceKey)` empêche de créer deux événements
identiques. Un claim PostgreSQL atomique avec `SKIP LOCKED` attribue chaque ligne
à un worker. La lease dure 5 minutes ; une tentative SMTP a un délai absolu de
60 secondes, avec des délais de connexion et de socket plus courts. Une lease
abandonnée peut être reprise et un ancien worker ne peut pas écraser l’état de
son successeur.

Chaque passage traite au plus 25 tentatives. La livraison est tentée au plus
six fois au total, avec un espacement exponentiel commençant à une minute ; la cadence du
timer peut retarder la tentative suivante. Le worker conserve uniquement un code
technique, jamais la réponse SMTP complète susceptible de contenir des données
personnelles.

La livraison repose sur des tentatives **au moins une fois**, dans ces bornes.
Un crash entre l’acceptation SMTP et son enregistrement en base peut produire un
doublon. Le `Message-ID` reste stable lors des reprises, sans garantie
« exactement une fois ». Les états `SKIPPED`, `EXPIRED` et `FAILED` ne sont pas
relancés automatiquement.

Un événement expire 24 heures après sa création. Les lignes terminées sont
purgées par le worker 30 jours après leur achèvement. La file ne stocke ni
adresse destinataire, ni texte email, ni lien signé : elle conserve les
identifiants, le type d’événement, le chemin applicatif et les métadonnées de
livraison. Les adresses, préférences et liens sont résolus à l’envoi.

Avant livraison, Tempo revalide l’organisation, le compte actif, les préférences
et la pertinence de l’événement : version de demande, pré-validateur ou manager
courant, destinataire J1, existence de l’événement collectif et appartenance à
l’équipe à la date concernée. Les jetons de confirmation sont générés à cet
instant et expirent après trois jours.

Sans configuration SMTP complète, les nouveaux événements deviennent directement
`SKIPPED` avec le code `smtp_not_configured`. Les notifications internes restent
disponibles. Le worker ignore également les événements encore en attente si SMTP
est désactivé : activer SMTP plus tard n’envoie aucun lot historique.

## Rappels

Les pré-validations, annulations et raccourcissements encore en attente sont
relancés à partir de J2 puis de J5. Le délai repart à la demande d'annulation
ou de raccourcissement ; il ne reprend pas la date de la demande d'absence initiale.
L'escalade J5 vise les personnes autorisées à décider toute demande dans
l'organisation, avec leurs droits revalidés avant l'envoi.
Après une interruption du job, seul le palier pertinent est rattrapé : une reprise
à J6 produit J5, sans envoyer J2 en plus. Les clés d’idempotence évitent les
doublons aux passages suivants. Seul le pré-validateur de l’étape courante est
relancé. Les rappels J1 respectent aussi `notifyReminders` et ne partent plus
quand le jour de l’absence a commencé ou que le lien hiérarchique a changé.

## Activer et valider SMTP

1. Utiliser les paramètres du fournisseur déjà choisi, dans
   `~/apps/tempo/shared/env.prod`, protégé en `0600`. Les noms attendus sont
   `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_SECURE` et `MAIL_FROM`.
   `SMTP_SECURE` suit le mode TLS indiqué par ce fournisseur. Ne pas placer de
   secret dans Git, une commande visible, un ticket ou un journal. Le service
   web et les tâches lisent ce fichier par `EnvironmentFile=` : une valeur est
   prise littéralement jusqu'à la fin de la ligne (`$`, `&`, espaces compris),
   sans guillemets à ajouter.
2. Préserver `APP_BASE_URL` et le secret existant `MAIL_ACTION_SECRET` installé
   par le déploiement. Ne pas régénérer cette clé lors d’une activation SMTP.
3. Après configuration, redémarrer `tempo.service` pour que le processus
   applicatif relise son environnement. Le worker relit `env.prod` à chaque
   passage. Vérifier les services et le suivi admin.
4. Effectuer un test réel explicitement autorisé, avec un compte destinataire
   contrôlé et un événement créé après activation par le parcours normal de
   Tempo. Vérifier le statut `SENT`, la réception effective et l’ouverture du lien
   dans le bon environnement. Ne déclarer l’email **activé et validé** qu’après
   ces vérifications ; les tests automatisés utilisent un transport simulé.

La présence du code, du timer ou de l’indicateur « configuré » ne prouve pas que
cette activation a eu lieu. Aucun identifiant SMTP n’est fourni par ce runbook.

## Commandes d’exploitation

Le déploiement installe `tempo-email-outbox.service` et
`tempo-email-outbox.timer`. Le timer se déclenche toutes les 5 minutes avec un
décalage aléatoire de 15 secondes maximum et rattrape une échéance manquée
(`Persistent=true`). Le service dépend de PostgreSQL et s’arrête au plus tard
après 25 minutes. Une unité déjà active n’est pas démarrée une seconde fois.

```bash
# Lecture seule : état du timer et dernier résultat du worker.
systemctl --user list-timers tempo-email-outbox.timer --all --no-pager
systemctl --user show tempo-email-outbox.service \
  -p ActiveState -p Result -p ExecMainStatus -p ExecMainExitTimestamp

# Lecture seule : compteurs et codes techniques de chaque organisation.
# Ne pas activer shell tracing (set -x) ni afficher le fichier d’environnement.
(
  cd "$HOME/apps/tempo/repo-jobs"
  DOTENV_CONFIG_PATH="$HOME/apps/tempo/shared/env.prod" pnpm exec tsx scripts/email-outbox-status.ts
)

# Action : un seul passage borné ; peut envoyer jusqu’à 25 emails si SMTP est configuré.
systemctl --user start tempo-email-outbox.service
```

Le script `deploy/vps/email-outbox.sh` utilise les dépendances du checkout et
refuse de s’exécuter si celui-ci est modifié ou ne correspond pas au commit de la
release active. Le CLI `scripts/run-email-outbox.ts` exécute le même passage
borné ; sur le VPS, préférer l’unité systemd et son environnement PROD explicite.
Un code de sortie non nul signale des reprises, des échecs terminaux ou un
problème du worker. Le prochain passage du timer traite les tentatives dues.

## Migrations et environnements isolés

`20260905184147_email_outbox` crée la file. Cette migration, déjà appliquée à la
base locale de validation, a aussi matérialisé un écart de schéma sur la clé
étrangère d’`AuditEvent`. Elle reste intacte. La migration additive suivante,
`20260905185903_preserve_audit_organization_restrict`, rétablit explicitement
`ON DELETE RESTRICT`, également déclaré dans le schéma Prisma. L’état final
préserve donc le comportement antérieur des événements d’audit. Appliquer toute
la suite de migrations, sans en réécrire une déjà appliquée.

Le seed DEV purge `EmailOutbox` avant les utilisateurs. Les parcours synthétiques
qu’il crée ensuite peuvent produire leurs propres événements de test.
`refresh-dev-from-prod.sh` supprime la file issue de PROD dans la base temporaire,
avec les sessions et abonnements calendrier, avant la permutation et le
redémarrage DEV. Aucun email en attente de PROD ne doit être publié dans DEV.
Le timer livré cible uniquement PROD ; les tests et environnements isolés ne
doivent pas drainer une copie de la file de production.
