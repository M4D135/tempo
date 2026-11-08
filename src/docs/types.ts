// Base typée du centre de documentation. Chaque document est un dataset
// de blocs structurés (jamais de markdown brut) rendu en pages web composées.
// Source vivante du centre de documentation, servie derrière la connexion ;
// aucune copie Markdown sous public/, où tout est servi sans connexion.

export type DocBlock =
  | { kind: 'p'; text: string }
  | { kind: 'list'; ordered?: boolean; items: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'code'; code: string; lang?: string }
  | { kind: 'image'; alt: string; src: string; caption?: string }
  | { kind: 'callout'; tone: 'info' | 'warn' | 'danger'; title?: string; text: string };

export interface DocSection {
  id: string;
  title: string;
  blocks: DocBlock[];
}

export interface DocDocument {
  slug: string;
  label: string;
  audience: string;
  summary: string;
  sections: DocSection[];
}