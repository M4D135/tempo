// Import d'utilisateurs par CSV : analyse à blanc (pur, testable) puis
// application transactionnelle bornée à l'organisation de l'acteur.
//
// Surface dédiée à l'import d'utilisateurs (P1-2) — distincte de l'ancienne
// surface Excel 4 types (retirée, verrouillée par import-surface-retired.test).
//
// Séparation stricte :
//   - parseUserImportRows : PUR, aucune I/O. Validation de format (email, nom,
//     doublons dans le fichier). Testable seul.
//   - applyUserImport : I/O (Prisma). Résout équipes/managers/existants, crée
//     en transaction, retourne les mots de passe provisoires.
//
// Conventions : dates civiles non concernées ici ; l'isolation multi-tenant
// passe par actor.organizationId sur TOUTE lecture et écriture.

import { randomBytes } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import type { SessionUser } from '@/server/auth';
import { hashPassword } from '@/server/auth';
import { randomDefaultAvatar } from '@/server/default-avatar';
import { primaryRoleFor, replaceSystemRoleAssignments } from '@/server/acl/system-roles';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { audit } from './audit';
import { DomainError } from './errors';
import { HOST_MUTATION_MESSAGE, identityCanMutate } from './identity-admin';
import { identityMode } from '@/server/identity/config';
import { createSubject } from '@/server/identity/store';

type Tx = Prisma.TransactionClient;

export const USER_IMPORT_MAX_ROWS = 5_000;

export type ImportRole = 'EMPLOYEE' | 'MANAGER' | 'ADMIN' | 'AUDITOR';

export interface UserImportIssue {
  row: number; // numéro de ligne fichier (1 = en-tête, 2 = première donnée)
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface UserImportCandidate {
  row: number;
  email: string;
  firstName: string;
  lastName: string;
  teamName: string | null;
  managerEmail: string | null;
  role: ImportRole;
}

export interface ParsedUserImport {
  totalRows: number;
  issues: UserImportIssue[];
  candidates: UserImportCandidate[];
}

export interface UserImportPreview extends ParsedUserImport {
  filename: string;
  fileHash: string;
  alreadyApplied: boolean;
  /** Lignes valides qui seront créées (après résolution DB en lecture seule). */
  toCreate: number;
  /** Emails qui existent déjà (ignorés). */
  existing: number;
  /** Équipes inconnues rencontrées (sans rattachement). */
  unknownTeams: number;
  summary: string;
}

export interface UserImportApplyResult {
  applied: boolean;
  alreadyApplied: boolean;
  created: number;
  skippedExisting: number;
  secrets: Array<{ email: string; password: string }>;
  summary: string;
}

// ── Lecture CSV (pur) ───────────────────────────────────────────────────────

/** Parse CSV simple avec guillemets. Séparateur ; ou , auto-détecté sur la 1re ligne. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.slice(0, src.indexOf('\n') + 1 || src.length);
  const sep = (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else cell += c;
    } else if (c === '"') inQuotes = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

export function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
}

/** Trouve l'index d'une colonne parmi des variantes usuelles. */
export function findColumn(headers: string[], variants: string[]): number {
  const normalized = headers.map(normalizeHeader);
  for (const v of variants) {
    const idx = normalized.indexOf(v);
    if (idx !== -1) return idx;
  }
  return -1;
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function roleFromRaw(raw: string): ImportRole {
  const v = normalizeHeader(raw);
  if (v === 'manager' || v === 'responsable') return 'MANAGER';
  if (v === 'admin' || v === 'administrateur' || v === 'administration') return 'ADMIN';
  if (v === 'auditeur' || v === 'auditor') return 'AUDITOR';
  return 'EMPLOYEE';
}

/**
 * Analyse à blanc du CSV d'utilisateurs (PUR).
 *
 * Colonnes requises : email, prénom, nom. Optionnelles : équipe, manager, rôle.
 * Détecte : fichier vide, trop de lignes, colonnes manquantes, emails invalides,
 * doublons dans le fichier, noms manquants. Ne connaît pas les données existantes
 * (équipes, utilisateurs) — c'est applyUserImport / l'aperçu qui les résolvent.
 */
export function parseUserImportRows(text: string): ParsedUserImport {
  const report: ParsedUserImport = { totalRows: 0, issues: [], candidates: [] };
  const rows = parseCsv(text);
  if (rows.length === 0) {
    report.issues.push({ row: 0, severity: 'error', code: 'empty', message: 'Fichier vide ou illisible.' });
    return report;
  }
  const headers = rows[0];
  const body = rows.slice(1);
  report.totalRows = body.length;
  if (body.length > USER_IMPORT_MAX_ROWS) {
    report.issues.push({ row: 0, severity: 'error', code: 'too_big', message: `Trop de lignes (maximum ${USER_IMPORT_MAX_ROWS}).` });
    return report;
  }

  const cEmail = findColumn(headers, ['email', 'mail', 'courriel', 'adresseemail']);
  const cFirst = findColumn(headers, ['prenom', 'firstname', 'first']);
  const cLast = findColumn(headers, ['nom', 'lastname', 'name', 'nomdefamille']);
  const cTeam = findColumn(headers, ['equipe', 'team', 'service']);
  const cManager = findColumn(headers, ['manager', 'responsable', 'manageremail']);
  const cRole = findColumn(headers, ['role', 'profil']);

  if (cEmail === -1 || cFirst === -1 || cLast === -1) {
    report.issues.push({ row: 1, severity: 'error', code: 'missing_column', message: 'Colonnes requises : email, prénom, nom.' });
    return report;
  }

  const seen = new Set<string>();
  body.forEach((cells, i) => {
    const row = i + 2;
    const email = (cells[cEmail] ?? '').trim().toLowerCase();
    const firstName = (cells[cFirst] ?? '').trim();
    const lastName = (cells[cLast] ?? '').trim();
    if (!email && !firstName && !lastName) return; // ligne vide
    if (!EMAIL_RE.test(email)) {
      report.issues.push({ row, severity: 'error', code: 'invalid_email', message: `Email invalide : « ${email || '(vide)'} ».` });
      return;
    }
    if (seen.has(email)) {
      report.issues.push({ row, severity: 'error', code: 'duplicate', message: `Doublon dans le fichier : ${email}.` });
      return;
    }
    seen.add(email);
    if (!firstName || !lastName) {
      report.issues.push({ row, severity: 'error', code: 'missing_name', message: 'Prénom et nom requis.' });
      return;
    }
    report.candidates.push({
      row, email, firstName, lastName,
      teamName: cTeam !== -1 ? (cells[cTeam] ?? '').trim() || null : null,
      managerEmail: cManager !== -1 ? (cells[cManager] ?? '').trim().toLowerCase() || null : null,
      role: cRole !== -1 ? roleFromRaw(cells[cRole] ?? '') : 'EMPLOYEE',
    });
  });

  return report;
}

// ── Aperçu (I/O lecture seule) ──────────────────────────────────────────────

/**
 * Construit l'aperçu d'un import : sur la base du parsing pur, résout en lecture
 * seule les utilisateurs existants (emails ignorés) et les équipes inconnues.
 * Rien n'est écrit.
 */
export async function previewUserImport(
  parsed: ParsedUserImport,
  filename: string,
  fileHash: string,
  actor: SessionUser,
): Promise<UserImportPreview> {
  const organizationId = actor.organizationId;
  const [existingUsers, teams, previous] = await Promise.all([
    db.user.findMany({ where: { organizationId }, select: { email: true } }),
    db.team.findMany({ where: { organizationId }, select: { name: true } }),
    db.importJob.findFirst({
      where: { organizationId, fileHash, status: 'APPLIED' },
      select: { id: true },
    }),
  ]);
  const existingEmails = new Set(existingUsers.map((u) => u.email));
  const teamNames = new Set(teams.map((t) => normalizeHeader(t.name)));

  let existing = 0;
  let unknownTeams = 0;
  for (const c of parsed.candidates) {
    if (existingEmails.has(c.email)) existing++;
    if (c.teamName && !teamNames.has(normalizeHeader(c.teamName))) unknownTeams++;
  }

  const toCreate = parsed.candidates.length - existing;
  const alreadyApplied = !!previous;
  const hasErrors = parsed.issues.some((i) => i.severity === 'error');
  const summary = alreadyApplied
    ? 'Ce fichier a déjà été importé — l’appliquer de nouveau serait sans effet.'
    : hasErrors
      ? `Analyse : ${parsed.candidates.length} ligne(s) valide(s), ${existing} déjà présent(s), ${parsed.issues.length} problème(s). Corrigez les erreurs avant d’appliquer.`
      : `Prêt à créer ${toCreate} compte(s)${existing > 0 ? `, ${existing} déjà présent(s)` : ''}${unknownTeams > 0 ? `, ${unknownTeams} équipe(s) inconnue(s)` : ''}.`;

  return {
    ...parsed,
    filename,
    fileHash,
    alreadyApplied,
    toCreate,
    existing,
    unknownTeams,
    summary,
  };
}

// ── Application (I/O) ───────────────────────────────────────────────────────

/**
 * Crée les utilisateurs valides dans une transaction sérialisable, bornée à
 * l'organisation de l'acteur. Deux passes : création, puis rattachement des
 * managers (référencés par email, dans le fichier ou existants).
 *
 * Retourne les mots de passe provisoires (à afficher une seule fois à l'admin).
 */
export async function applyUserImport(
  parsed: ParsedUserImport,
  filename: string,
  fileHash: string,
  actor: SessionUser,
  tx: Tx,
): Promise<UserImportApplyResult> {
  // Défense en profondeur : ce service attribue réellement les rôles système.
  // Une action ou un futur appelant qui oublierait role.manage ne doit jamais
  // pouvoir transformer user.manage en accès administrateur complet.
  const permissions = await getFreshEffectivePermissions(actor.id);
  if (!permissions?.has('user.manage') || !permissions.has('role.manage')) {
    throw new DomainError('forbidden', 'Permissions utilisateur et rôles requises pour cet import.', 403);
  }
  const organizationId = actor.organizationId;
  const result: UserImportApplyResult = {
    applied: false, alreadyApplied: false, created: 0, skippedExisting: 0, secrets: [], summary: '',
  };

  const existingUsers = await tx.user.findMany({
    where: { organizationId },
    select: { email: true, id: true },
  });
  const userByEmail = new Map(existingUsers.map((u) => [u.email, u.id]));
  const teams = await tx.team.findMany({
    where: { organizationId },
    select: { id: true, name: true },
  });
  const teamByName = new Map(teams.map((t) => [normalizeHeader(t.name), t.id]));

  // Idempotence : un fichier déjà appliqué (même hash) ne doit rien réécrire.
  const previous = await tx.importJob.findFirst({
    where: { organizationId, fileHash, status: 'APPLIED' },
    select: { id: true },
  });
  if (previous) {
    result.alreadyApplied = true;
    result.summary = 'Ce fichier a déjà été importé — aucune modification effectuée.';
    return result;
  }

  const toCreate = parsed.candidates.filter((c) => !userByEmail.has(c.email));
  const skipped = parsed.candidates.length - toCreate.length;
  result.skippedExisting = skipped;

  // Identité commune : un import crée des identités. Seul l'hôte du magasin le
  // peut ; dans un environnement client, refuser vaut mieux qu'afficher des mots
  // de passe provisoires qui ne permettraient jamais de se connecter.
  if (toCreate.length > 0 && identityMode() === 'shared' && !identityCanMutate()) {
    throw new DomainError('identity_host_only', HOST_MUTATION_MESSAGE, 403);
  }

  if (toCreate.length === 0) {
    result.summary = skipped > 0
      ? `Aucun compte à créer : ${skipped} email(s) déjà présent(s).`
      : 'Aucun compte valide à créer.';
    return result;
  }

  const createdIds = new Map<string, string>();
  let skippedIdentity = 0;
  for (const c of toCreate) {
    const password = randomBytes(9).toString('base64url');
    const avatar = randomDefaultAvatar();
    const primaryRole = primaryRoleFor([c.role]);
    // Le sujet est créé dans la MÊME transaction : un échec de l'import annule
    // aussi les identités (aucun orphelin), et une adresse déjà prise dans
    // l'environnement principal est ignorée plutôt que détournée.
    let subjectId: string | null = null;
    if (identityMode() === 'shared' && identityCanMutate()) {
      const subject = await createSubject({ email: c.email, password }, tx);
      if (subject.kind === 'conflict') {
        skippedIdentity += 1;
        continue;
      }
      subjectId = subject.subject.id;
    }
    const created = await tx.user.create({
      data: {
        organizationId,
        email: c.email,
        firstName: c.firstName,
        lastName: c.lastName,
        displayName: `${c.firstName} ${c.lastName}`,
        role: primaryRole,
        passwordHash: await hashPassword(password),
        mustChangePassword: true,
        ...avatar,
        primaryTeamId: c.teamName ? teamByName.get(normalizeHeader(c.teamName)) ?? null : null,
        identitySubjectId: subjectId,
        identitySource: subjectId ? 'shared' : 'local',
      },
    });
    createdIds.set(c.email, created.id);
    result.secrets.push({ email: c.email, password });
    await replaceSystemRoleAssignments(tx, { organizationId, userId: created.id, roles: [c.role] });
  }
  result.created = toCreate.length - skippedIdentity;
  result.skippedExisting = skipped + skippedIdentity;
  // Deuxième passe : managers (référencés par email, dans le fichier ou existants).
  for (const c of toCreate) {
    if (!c.managerEmail) continue;
    const selfId = createdIds.get(c.email);
    if (!selfId) continue;
    const managerId = createdIds.get(c.managerEmail) ?? userByEmail.get(c.managerEmail) ?? null;
    if (!managerId) continue; // manager introuvable : sans rattachement
    if (managerId === selfId) continue;
    await tx.user.update({ where: { id: selfId }, data: { managerId } });
  }

  const invalidRows = parsed.issues.filter((i) => i.severity === 'error').length;
  const warningRows = parsed.issues.filter((i) => i.severity === 'warning').length;
  const job = await tx.importJob.create({
    data: {
      organizationId,
      type: 'users',
      filename: filename.slice(0, 200),
      fileHash,
      status: 'APPLIED',
      totalRows: parsed.totalRows,
      validRows: parsed.candidates.length,
      warningRows,
      invalidRows,
      createdById: actor.id,
      completedAt: new Date(),
    },
  });
  if (parsed.issues.length > 0) {
    await tx.importRowIssue.createMany({
      data: parsed.issues.slice(0, 500).map((i) => ({
        importJobId: job.id, rowNumber: i.row, severity: i.severity, code: i.code, message: i.message,
      })),
    });
  }

  await audit({
    organizationId, actorId: actor.id,
    action: 'user.import_apply', subjectType: 'import_job', subjectId: job.id,
    data: { filename: filename.slice(0, 200), fileHash, created: result.created, skippedExisting: result.skippedExisting },
  }, tx);

  result.applied = true;
  result.summary = `${result.created} compte(s) créé(s)${result.skippedExisting > 0 ? `, ${result.skippedExisting} déjà présent(s)` : ''}${skippedIdentity > 0 ? `, ${skippedIdentity} identité(s) déjà prise(s) dans l’environnement principal` : ''}.`;
  return result;
}
