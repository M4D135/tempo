# Documentation Tempo

La documentation affichée dans **Administration → Documentation** provient des
blocs typés de `docs/centre/`, chargés par `rust/web/help.rs` et rendus
par les vues Maud de ce module. Les fichiers Markdown de ce dossier restent
des guides autonomes et des archives. Le serveur lit les documents intégrés
depuis le binaire. Les captures de l’aide passent par la même vérification
d’accès que les guides. Garder les fichiers Markdown hors de `public/`.

## Choisir son guide

- [Guide utilisateur](guide-utilisateurs.md) pour poser une demande, lire les demi-journées, corriger un pointage et envoyer un message.
- [Guide d’administration](guide-administration.md) pour traiter les demandes de compte, régler les types d’absence et préparer les décisions.
- [Pointage](pointage.md) et [compétences datées](releve-et-competences.md) pour les cas métier détaillés.
- [Maintenance](maintenance.md) pour la vérification d’une mise à jour et les exercices de reprise.
- [VPS partagé](deployment.md), [lanceur Linux](deployment/linux/INSTALLATION.md) et [services séparés](../deploy/services/README.md) pour installer ou mettre à jour le site.

## Documentation intégrée

| Source dans `docs/centre/` | Contenu |
|---|---|
| `readme.json` | Présentation et organisation de la documentation. |
| `guide-utilisateurs.json` | Connexion, demandes, calendrier, pointage, messagerie et profil. |
| `guide-administration.json` | Comptes, droits, équipes, compétences, politiques, soldes et audit. |
| `guide-developpement.json` | Carte du code, règles et recettes de développement. |
| `architecture.json` | Couches, moteur métier, grand livre, ACL et isolation. |
| `business-rules.json` | Calculs, demi-journées, fériés, couverture et confidentialité. |
| `security.json` | Modèle de menaces, contrôles et limites. |
| `maintenance.json` | Exploitation, restauration SQL et uploads, timers et incidents. |
| `deployment.json` | Déploiement, validation du binaire, sauvegardes et retour arrière. |

## Guides complémentaires des mainteneurs

| Document | Contenu |
|---|---|
| [email-delivery.md](email-delivery.md) | Outbox transactionnelle, statuts, configuration et validation SMTP, reprises, conservation et commandes de diagnostic. |
| [backup-offsite.md](backup-offsite.md) | Restauration isolée des uploads et préparation du transfert chiffré hors site, désactivé par défaut. |
| [ameliorations-septembre-2026.md](ameliorations-septembre-2026.md) | Périmètre des améliorations de planning et de fiabilité, capacités disponibles et activations restant distinctes. |

Les spécifications de `specs/`, audits et autres Markdown conservent le contexte
technique ou historique. Leur contenu peut décrire un état antérieur : vérifier
les sources et les fichiers réellement déployés avant une opération.

## Vérifier la branche Rust

- [Compiler et vérifier](guide-developpement.md)
- [Contrats et limites](portage-rust.md)
- [Index des anciens tests et des contrôles Rust](validation-rust.md)

## Mettre à jour

1. Pour un comportement visible dans l’application, modifier le document typé
   concerné dans `docs/centre/`, sans histoire de session ni noms de personnes.
2. Pour une procédure d’exploitation détaillée, mettre à jour le guide mainteneur
   correspondant et les paragraphes intégrés qui en résument le comportement.
3. Garder les captures dans `public/screenshots/`, avec un bloc image légendé.
4. Vérifier la concordance du titre, du résumé et de l’identifiant avec
   `sommaire.json`. Conserver les identifiants de section pour les liens existants.
5. Recompiler et contrôler le rendu des documents et les refus d’accès selon
   le [guide de développement](guide-developpement.md).
