// Registre central du centre de documentation — summaries statiques (légers)
// + chargement dynamique des documents complets (lourds).

import type { DocDocument } from './types';

// Summaries légers pour la sidebar (pas de sections/bloc lourds)
export const DOCUMENT_SUMMARIES = [
  { slug: 'readme', label: 'Présentation', summary: 'Ce qu’est Tempo, à qui s’adressent les documents, comment les tenir à jour.' },
  { slug: 'guide-utilisateurs', label: 'Guide utilisateurs', summary: 'Connexion, poser un congé, lire le calendrier, messagerie, profil, décors.' },
  { slug: 'guide-administration', label: 'Guide d’administration', summary: 'Rôles et surcharges, équipes et cessions, modules, LED, SSO, audit.' },
  { slug: 'guide-developpement', label: 'Guide de développement', summary: 'Reprendre le projet : carte du code, règles d’or, recettes, pièges.' },
  { slug: 'architecture', label: 'Architecture technique', summary: 'Couches, moteur métier, grand livre, ACL, multi-tenant.' },
  { slug: 'business-rules', label: 'Règles métier', summary: 'Calculs, demi-journées, fériés, couverture, confidentialité.' },
  { slug: 'security', label: 'Sécurité', summary: 'Modèle de menaces, contrôles en place, limites assumées.' },
  { slug: 'maintenance', label: 'Runbook de maintenance', summary: 'Installation, déploiement, sauvegardes, timers, diagnostic, incidents.' },
  { slug: 'deployment', label: 'Déploiement VPS', summary: 'Topologie, vhost partagé, bascule prod/dev, sauvegarde, rollback.' },
] as const;

export type DocSlug = (typeof DOCUMENT_SUMMARIES)[number]['slug'];

const DOCUMENT_IMPORTERS: Record<DocSlug, () => Promise<DocDocument>> = {
  'readme': () => import('./documents/readme').then((m) => m.readmeDocument),
  'guide-utilisateurs': () => import('./documents/guide-utilisateurs').then((m) => m.guideUtilisateursDocument),
  'guide-administration': () => import('./documents/guide-administration').then((m) => m.guideAdministrationDocument),
  'guide-developpement': () => import('./documents/guide-developpement').then((m) => m.guideDeveloppementDocument),
  'architecture': () => import('./documents/architecture').then((m) => m.architectureDocument),
  'business-rules': () => import('./documents/business-rules').then((m) => m.businessRulesDocument),
  'security': () => import('./documents/security').then((m) => m.securityDocument),
  'maintenance': () => import('./documents/maintenance').then((m) => m.maintenanceDocument),
  'deployment': () => import('./documents/deployment').then((m) => m.deploymentDocument),
};

export function getDocumentSummaries(): Array<{ slug: string; label: string; summary: string }> {
  return DOCUMENT_SUMMARIES.map((d) => ({ slug: d.slug, label: d.label, summary: d.summary }));
}

export async function getDocument(slug: string): Promise<DocDocument> {
  const key = slug as DocSlug;
  const importer = DOCUMENT_IMPORTERS[key];
  if (!importer) {
    return DOCUMENT_IMPORTERS.readme();
  }
  return importer();
}
