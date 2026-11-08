import type { DocDocument } from '../types';

export const readmeDocument: DocDocument = {
  slug: 'readme',
  label: 'Présentation',
  audience: 'Tous',
  summary: 'Ce qu’est Tempo, à qui s’adressent les documents, comment les tenir à jour.',
  sections: [
    {
      id: 'produit',
      title: 'Qu’est-ce que Tempo ?',
      blocks: [
        { kind: 'p', text: 'Tempo est une application de gestion des congés et des présences, auto-hébergée et multi-équipe. Elle répond à trois questions au quotidien : qui est là, qui revient quand, et comment poser une absence sans friction — pour la personne comme pour le manager.' },
        {
          kind: 'list',
          items: [
            '**Décomptes exacts** : granularité demi-journée, jours fériés du site, rythmes de travail, franchissement d’année — un grand livre immuable plutôt qu’un solde qui « bouge tout seul ».',
            '**Visibilité maîtrisée** : calendriers partagés, types d’absence confidentiels, motifs privés facultatifs.',
            '**Pilotage** : couverture d’équipe, fenêtres à risque, validations hiérarchiques, exports CSV et ICS.',
            '**Discrétion configurable** : modules optionnels (messagerie, messages du jour, vacances scolaires), célébrations et décorations désactivables.',
          ],
        },
        { kind: 'p', text: 'L’application expose une interface web unique ; les administrateurs règlent tout depuis le menu Administration, sans redéploiement.' },
      ],
    },
    {
      id: 'organisation',
      title: 'Organisation de la documentation',
      blocks: [
        { kind: 'p', text: 'Neuf documents, un par préoccupation. Chacun se lit seul ; l’ensemble se suit dans l’ordre pour une prise en main complète.' },
        {
          kind: 'table',
          headers: ['Document', 'Public', 'Contenu'],
          rows: [
            ['Présentation', 'Tous', 'Le produit en une page et le plan de la documentation.'],
            ['Guide utilisateurs', 'Tous', 'Connexion, poser un congé, calendrier, profil — sans prérequis technique.'],
            ['Guide d’administration', 'Administrateurs, managers', 'Rôles et permissions, équipes, modules, SSO, audit.'],
            ['Guide de développement', 'Développeurs', 'Reprendre le code : carte, règles d’or, recettes, pièges.'],
            ['Architecture technique', 'Développeurs', 'Couches, moteur métier, grand livre, ACL, multi-tenant.'],
            ['Règles métier', 'Développeurs, RH', 'Calculs, grand livre, politiques, workflow, couverture, confidentialité.'],
            ['Sécurité', 'Développeurs, RSSI', 'Modèle de menaces, contrôles en place, limites assumées.'],
            ['Runbook de maintenance', 'Exploitation', 'Installer, déployer, sauvegarder, diagnostiquer, revenir en arrière.'],
            ['Déploiement VPS', 'Exploitation', 'Topologie de l’hébergement, vhost partagé, contrat des trois bases.'],
          ],
        },
        { kind: 'callout', tone: 'info', title: 'Où la trouver', text: 'Administration → Documentation. Le document affiché se choisit dans la colonne de gauche ; l’impression produit un document propre, sans l’interface.' },
      ],
    },
    {
      id: 'conventions',
      title: 'Tenir la documentation à jour',
      blocks: [
        { kind: 'list', ordered: true, items: [
          'Le contenu vit dans les datasets `src/docs/documents/` — un fichier par document, structuré en blocs typés (paragraphes, listes, tableaux, code, images, encadrés).',
          'Une évolution de la mise en page touche `src/docs/` (rendu), jamais les documents eux-mêmes.',
          'Les captures d’écran vivent dans `public/screenshots/` et s’intègrent en blocs image avec une légende.',
          'La documentation décrit le produit, pas son historique : ni dates, ni noms de personnes, ni références à des sessions de travail. Elle reste vraie tant que le produit ne change pas.',
          'Toute évolution du produit qui change un comportement décrit ici met à jour le document concerné dans le même changement.',
        ] },
      ],
    },
  ],
};
