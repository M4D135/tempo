# Documentation Tempo

La documentation affichée dans **Administration → Documentation** provient des
blocs typés de `docs/centre/`, chargés par `rust/web/help.rs` et rendus
par les vues Maud de ce module. Les fichiers Markdown de ce dossier restent
des ressources pour les mainteneurs et des archives ; ils ne sont ni lus comme
source du centre de documentation ni copiés sous `public/`, dont chaque fichier
est servi sans connexion (un test refuse tout Markdown à cet endroit).

## Documentation intégrée

| Source dans `docs/centre/` | Contenu |
|---|---|
| `readme.json` | Présentation et organisation de la documentation. |
| `guide-utilisateurs.json` | Connexion, brouillons, suggestions de dates et relais, calendrier, notifications. |
| `guide-administration.json` | Rôles, équipes, pilotage à quatorze jours, suivi des emails, modules, SSO et audit. |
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
4. Vérifier les tests existants de documentation et le rendu de la page. Une
   modification des sources typées est intégrée au prochain build ; aucune copie
   n’est nécessaire, et aucun Markdown ne doit être placé sous `public/`.
