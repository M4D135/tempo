// Outil d'exploitation seulement : aucun endpoint ni appel depuis une action UI.
// L'opérateur de confiance exporte sur l'HÔTE, transporte le fichier et vérifie
// le SHA fourni par cet hôte. DEV ne peut ni fabriquer ni modifier l'export hôte.
// Les IDs et createdAt conservés par la copie sont la preuve de provenance ;
// une correspondance absente ou discordante interdit toute liaison. Aucun email.
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { devIdentityMappingSchema, type DevIdentityMapping } from '@/server/domain/dev-identity-mapping';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { getIdentityAuthority } from '@/server/identity/authority';
import { devAdminLogin, identityConfigSummary } from '@/server/identity/config';
import { verifyPassword } from '@/server/auth-password';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS, type Permission } from '@/server/acl/permissions';
import { audit } from './audit';
import { DomainError } from './errors';
import { withSerializable } from './transactions';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const GLOBAL_PRIVILEGES: readonly Permission[] = [
  ...ADMIN_SURFACE_PERMISSIONS, 'request.approve.any', 'request.cancel.any',
  'request.view.all', 'calendar.event.manage.all',
];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const fail = (code: string, message: string): never => { throw new DomainError(code, message, 409); };

/** Lecture seule cohérente de l'hôte. Pas de migration, pas d'empreinte exportée. */
export async function exportDevIdentityMapping(input: {
  actorId: string; organizationId: string; userIds: string[];
}, client: PrismaClient = db): Promise<{ contents: string; sha256: string }> {
  const authority = getIdentityAuthority();
  if (!authority.host || authority.mode !== 'shared' || currentRuntimeEnvironment() !== 'prod') {
    fail('identity_export_host', 'L’export est réservé au processus de l’environnement principal partagé.');
  }
  if (!input.userIds.length || input.userIds.length > 1000 || new Set(input.userIds).size !== input.userIds.length) {
    fail('identity_export_selection', 'Sélection explicite de 1 à 1 000 identifiants uniques requise.');
  }
  return client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const actor = await tx.user.findFirst({ where: {
      id: input.actorId, organizationId: input.organizationId, status: 'ACTIVE', deletedAt: null, isSuperAdmin: true,
    }, select: { id: true } });
    if (!actor) fail('forbidden', 'Super-administrateur actif de l’organisation requis pour exporter.');
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { id: true, slug: true } });
    const rows = await tx.user.findMany({ where: { id: { in: input.userIds }, organizationId: organization.id },
      select: { id: true, createdAt: true, status: true, deletedAt: true, identitySubjectId: true, identitySource: true },
      orderBy: { id: 'asc' },
    });
    if (rows.length !== input.userIds.length) fail('identity_export_origin', 'Un compte sélectionné est absent de cette organisation.');
    const users: DevIdentityMapping['users'] = [];
    for (const row of rows) {
      if (row.status !== 'ACTIVE' || row.deletedAt || row.identitySource !== 'shared' || !row.identitySubjectId) {
        fail('identity_export_inactive', 'Un compte sélectionné n’a pas d’identité partagée active.');
      }
      const subject = await tx.identitySubject.findUnique({ where: { id: row.identitySubjectId! },
        select: { id: true, status: true, version: true },
      });
      if (!subject || subject.status !== 'ACTIVE') fail('identity_export_inactive', 'Une identité sélectionnée est inactive.');
      users.push({ userId: row.id, userCreatedAt: row.createdAt.toISOString(), subjectId: subject!.id, subjectVersion: subject!.version });
    }
    const manifest = devIdentityMappingSchema.parse({ format: 'tempo-dev-identity-mapping-v1',
      exportedAt: new Date().toISOString(), organizationId: organization.id, organizationSlug: organization.slug, users,
    });
    const contents = JSON.stringify(manifest, null, 2) + '\n';
    return { contents, sha256: digest(contents) };
  }, { isolationLevel: 'RepeatableRead', timeout: 30_000 });
}

export type DevIdentityMigrationPreview = {
  manifestSha256: string;
  previewSha256: string;
  ready: string[];
  alreadyLinked: string[];
  conflicts: { userId: string; reason: string }[];
  applied: number;
};

/** L'empreinte attendue DOIT provenir du reçu de l'hôte, par canal opérateur
 * authentifié. La calculer sur le fichier reçu ne prouve pas son origine. */
export async function migrateExistingDevIdentities(input: {
  actorId: string; organizationId: string; contents: string; expectedHostSha256: string;
  apply?: boolean; expectedPreviewSha256?: string;
}): Promise<DevIdentityMigrationPreview> {
  const authority = getIdentityAuthority();
  if (currentRuntimeEnvironment() !== 'dev' || authority.mode !== 'shared' || authority.host) {
    fail('identity_migration_environment', 'La liaison de copie est réservée au client DEV partagé.');
  }
  if (Buffer.byteLength(input.contents) > 1_048_576 || !/^[a-f0-9]{64}$/.test(input.expectedHostSha256)) {
    fail('identity_mapping_invalid', 'Export ou empreinte de l’hôte invalide.');
  }
  const manifestSha256 = digest(input.contents);
  if (!timingSafeEqual(Buffer.from(manifestSha256, 'hex'), Buffer.from(input.expectedHostSha256, 'hex'))) {
    fail('identity_mapping_digest', 'L’export diffère de l’empreinte obtenue auprès de l’hôte.');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(input.contents); } catch { fail('identity_mapping_invalid', 'Export illisible.'); }
  const validation = devIdentityMappingSchema.safeParse(parsed);
  if (!validation.success) fail('identity_mapping_invalid', 'Format de correspondance invalide.');
  const manifest = validation.data!;
  const age = Date.now() - Date.parse(manifest.exportedAt);
  if (age < 0 || age > MAX_AGE_MS) fail('identity_mapping_expired', 'Export expiré : le renouveler depuis l’hôte.');
  if (manifest.organizationId !== input.organizationId) fail('identity_mapping_tenant', 'L’export concerne une autre organisation.');
  return withSerializable(async (tx) => {
    // Ordre commun et stable, acteur compris ; une mutation concurrente du compte
    // ou de ses ACL rend la prévisualisation périmée ou la transaction rejouable.
    const ids = [...new Set([input.actorId, ...manifest.users.map((row) => row.userId)])].sort();
    for (const id of ids) await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id = $1 AND "organizationId" = $2 FOR UPDATE', id, input.organizationId);
    const actor = await tx.user.findFirst({ where: { id: input.actorId, organizationId: input.organizationId,
      status: 'ACTIVE', deletedAt: null, isSuperAdmin: true, identitySource: 'dev-local', email: devAdminLogin(),
      identitySubjectId: null, passwordHash: { not: null },
    }, select: { id: true } });
    if (!actor) fail('forbidden', 'Le compte admin DEV dédié et actif de cette organisation est requis.');
    const organization = await tx.organization.findUniqueOrThrow({ where: { id: input.organizationId }, select: { slug: true } });
    const configuredOrg = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
    if (configuredOrg !== input.organizationId && configuredOrg !== organization.slug) {
      fail('identity_migration_tenant_config', 'L’organisation ne correspond pas à la configuration du compte admin DEV.');
    }
    if (organization.slug !== manifest.organizationSlug) fail('identity_mapping_tenant', 'La provenance de l’organisation ne correspond pas à l’hôte.');
    const ready: string[] = [], alreadyLinked: string[] = [];
    const conflicts: DevIdentityMigrationPreview['conflicts'] = [];
    const fingerprint: unknown[] = [];
    for (const entry of manifest.users) {
      const user = await tx.user.findFirst({ where: { id: entry.userId, organizationId: input.organizationId },
        select: { id: true, createdAt: true, updatedAt: true, role: true, status: true, deletedAt: true,
          identitySource: true, identitySubjectId: true, isSuperAdmin: true },
      });
      const conflict = (reason: string) => conflicts.push({ userId: entry.userId, reason });
      if (!user || user.createdAt.toISOString() !== entry.userCreatedAt) { conflict('provenance_absente'); continue; }
      if (user.status !== 'ACTIVE' || user.deletedAt) { conflict('compte_inactif'); continue; }
      const permissions = await getFreshEffectivePermissions(user.id, tx);
      if (!permissions || user.isSuperAdmin || user.role === 'ADMIN' || GLOBAL_PRIVILEGES.some((p) => permissions.has(p))) {
        conflict('compte_privilegie'); continue;
      }
      if (user.identitySource === 'dev-local' || (user.identitySubjectId && user.identitySubjectId !== entry.subjectId)) {
        conflict('deja_rattache_autrement'); continue;
      }
      const holder = await tx.user.findUnique({ where: { identitySubjectId: entry.subjectId }, select: { id: true } });
      if (holder && holder.id !== user.id) { conflict('identite_deja_utilisee'); continue; }
      const state = await authority.state(entry.subjectId);
      if (!state || state.status !== 'ACTIVE' || state.version !== entry.subjectVersion) { conflict('identite_perimee'); continue; }
      fingerprint.push({ user, permissions: [...permissions].sort(), subjectVersion: state.version });
      if (user.identitySource === 'shared' && user.identitySubjectId === entry.subjectId) alreadyLinked.push(user.id);
      else ready.push(user.id);
    }
    const previewSha256 = digest(JSON.stringify({ manifestSha256, actorId: actor!.id, fingerprint, conflicts }));
    if (input.apply) {
      if (conflicts.length) fail('identity_mapping_conflicts', 'Des conflits subsistent : aucune liaison appliquée.');
      if (input.expectedPreviewSha256 !== previewSha256) fail('identity_mapping_stale', 'L’aperçu a changé : le relire avant toute application.');
      for (const entry of manifest.users.filter((row) => ready.includes(row.userId))) {
        await tx.user.update({ where: { id: entry.userId, organizationId: input.organizationId },
          data: { identitySubjectId: entry.subjectId, identitySource: 'shared', passwordHash: null, mustChangePassword: false },
        });
        await tx.session.deleteMany({ where: { userId: entry.userId } });
        await audit({ organizationId: input.organizationId, actorId: actor!.id, action: 'identity.dev_copy_bound',
          subjectType: 'user', subjectId: entry.userId, data: { manifestSha256 },
        }, tx);
      }
    }
    return { manifestSha256, previewSha256, ready, alreadyLinked, conflicts, applied: input.apply ? ready.length : 0 };
  }, { timeout: 60_000 });
}

/** Retire uniquement les anciens moyens de connexion de DEV. Les comptes non
 * rattachés restent fermés ; aucune donnée métier ni ligne User n'est supprimée. */
export async function prepareDevIdentityCredentials(input: {
  actorId: string; organizationId: string; contents: string; expectedHostSha256: string;
}): Promise<{ receipt: string; retiredHashes: number; revokedSessions: number }> {
  const preview = await migrateExistingDevIdentities(input);
  if (preview.conflicts.length || preview.ready.length) {
    fail('identity_preparation_unfinished', 'Terminez les liaisons sélectionnées avant de retirer les anciennes connexions.');
  }
  let target: URL;
  try { target = new URL(process.env.DATABASE_URL ?? ''); } catch { fail('identity_preparation_target', 'Cible DEV invalide.'); }
  const host = target!.hostname.replace(/^\[|\]$/g, '');
  const database = decodeURIComponent(target!.pathname.replace(/^\//, ''));
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)
    || !(database === 'tempo_dev' || /^tempo_[a-zA-Z0-9_]+_test$/.test(database))) {
    fail('identity_preparation_target', 'Préparation limitée à tempo_dev ou à une base Tempo de test en boucle locale.');
  }
  const counts = await withSerializable(async (tx) => {
    await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE "organizationId" = $1 ORDER BY id FOR UPDATE', input.organizationId);
    const actor = await tx.user.findFirst({ where: { id: input.actorId, organizationId: input.organizationId,
      status: 'ACTIVE', deletedAt: null, isSuperAdmin: true, identitySource: 'dev-local', email: devAdminLogin(),
      identitySubjectId: null, passwordHash: { not: null },
    }, select: { id: true } });
    if (!actor) fail('forbidden', 'Le compte admin DEV dédié et actif est requis.');
    if (await tx.identitySubject.count()) {
      fail('identity_preparation_store', 'Le magasin DEV contient des identités : examiner leur provenance avant toute préparation.');
    }
    const [actual] = await tx.$queryRawUnsafe<Array<{ name: string }>>('SELECT current_database() AS name');
    if (actual.name !== database) fail('identity_preparation_target', 'La connexion ne correspond pas à la cible DEV annoncée.');
    const ordinary = { organizationId: input.organizationId, identitySource: { not: 'dev-local' } };
    const retiredHashes = await tx.user.count({ where: { ...ordinary, passwordHash: { not: null } } });
    await tx.user.updateMany({ where: ordinary, data: { passwordHash: null, mustChangePassword: false } });
    const revoked = await tx.session.deleteMany({ where: { user: ordinary } });
    await audit({ organizationId: input.organizationId, actorId: actor!.id, action: 'identity.dev_credentials_prepared',
      subjectType: 'organization', subjectId: input.organizationId,
      data: { manifestSha256: preview.manifestSha256, retiredHashes, revokedSessions: revoked.count },
    }, tx);
    return { retiredHashes, revokedSessions: revoked.count };
  }, { timeout: 60_000 });
  // Le reçu décrit cette opération précise, jamais une anonymisation. La garde
  // de déploiement doit toujours relire l'état SQL courant de TOUTE la base.
  return { ...counts, receipt: [
    'preparation=identity-preserving-data-v1', 'completed=1', `database=${database}`,
    `host=${target!.hostname}`, `port=${target!.port || '5432'}`, `organization=${input.organizationId}`,
    `digest=${preview.manifestSha256}`, `at=${new Date().toISOString()}`, '',
  ].join('\n') };
}

/** DEV créé indépendamment : aucune correspondance d’identité n’est supposée.
 * Retrait explicite des anciennes connexions seulement ; ce reçu distinct ne
 * prouve ni une copie de PROD, ni une anonymisation, ni une liaison d’utilisateur. */
export async function prepareIndependentDevCredentials(input: {
  actorId: string; organizationId: string; confirmation: string;
}): Promise<{ receipt: string; retiredHashes: number; revokedSessions: number }> {
  const authority = getIdentityAuthority(), config = identityConfigSummary();
  if (currentRuntimeEnvironment() !== 'dev' || authority.mode !== 'shared' || authority.host
    || !config.authorityConfigured || !config.clientTokenConfigured || config.hostTokenConfigured) {
    fail('identity_preparation_environment', 'Préparation indépendante réservée au client DEV avec son jeton de lecture seul.');
  }
  let target: URL;
  try { target = new URL(process.env.DATABASE_URL ?? ''); } catch { fail('identity_preparation_target', 'Cible DEV invalide.'); }
  const host = target!.hostname.replace(/^\[|\]$/g, '');
  const database = target!.pathname.slice(1), port = Number(target!.port || 5432);
  if (!['postgres:', 'postgresql:'].includes(target!.protocol) || target!.search || target!.hash
    || !['127.0.0.1', 'localhost', '::1'].includes(host)
    || !(database === 'tempo_dev' || /^tempo_[a-zA-Z0-9_]+_test$/.test(database))
    || !/^[A-Za-z0-9_-]{1,200}$/.test(input.organizationId)) {
    fail('identity_preparation_target', 'Préparation limitée à tempo_dev ou à une base Tempo de test en boucle locale, sans option URI.');
  }
  if (input.confirmation !== `RETIRER CONNEXIONS DEV dev:${database}:${input.organizationId}`) {
    fail('identity_preparation_confirmation', 'La confirmation doit nommer exactement la base DEV et son organisation.');
  }
  const orgConfig = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
  const password = (process.env.TEMPO_DEV_ADMIN_PASSWORD ?? '').trim();
  const adminWhere = { id: input.actorId, organizationId: input.organizationId, status: 'ACTIVE' as const,
    deletedAt: null, isSuperAdmin: true, identitySource: 'dev-local', email: devAdminLogin(), identitySubjectId: null };
  const proved = await db.user.findFirst({ where: adminWhere, select: { passwordHash: true } });
  if (!orgConfig || !password.trim() || !proved?.passwordHash || !(await verifyPassword(password, proved.passwordHash))) {
    fail('forbidden', 'Le compte admin DEV dédié actif doit correspondre au secret et au tenant configurés.');
  }
  // Sonde de lecture réelle, sans authentifier ni modifier un compte de l’hôte.
  if (await authority.state(`independent-preparation-${randomUUID()}`) !== null) {
    fail('identity_preparation_authority', 'La sonde de l’autorité doit confirmer un sujet inconnu.');
  }
  const at = new Date().toISOString(), operationId = randomUUID();
  const result = await withSerializable(async (tx) => {
    await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE "organizationId"=$1 ORDER BY id FOR UPDATE', input.organizationId);
    const admin = await tx.user.findFirst({ where: { ...adminWhere, passwordHash: proved!.passwordHash }, select: { id: true } });
    const organization = await tx.organization.findFirst({ where: { id: input.organizationId, OR: [{ id: orgConfig }, { slug: orgConfig }] }, select: { id: true } });
    if (!admin || !organization) fail('forbidden', 'Le compte admin DEV dédié ou son organisation a changé.');
    if (await tx.user.count({ where: { organizationId: input.organizationId, identitySource: 'dev-local', id: { not: input.actorId } } })) {
      fail('identity_preparation_admin', 'Un autre compte local dédié existe dans ce tenant ; examiner sa provenance.');
    }
    if (await tx.identitySubject.count()) fail('identity_preparation_store', 'Le magasin DEV doit être vide avant cette préparation.');
    const [actual] = await tx.$queryRaw<Array<{ name: string; address: string; port: number }>>`SELECT current_database() AS name, host(inet_server_addr()) AS address, inet_server_port() AS port`;
    if (!actual || actual.name !== database || actual.port !== port || !['127.0.0.1','::1'].includes(actual.address)) {
      fail('identity_preparation_target', 'La connexion SQL ne correspond pas à la cible DEV annoncée.');
    }
    const ordinary = { organizationId: input.organizationId, id: { not: input.actorId }, identitySource: { not: 'dev-local' } };
    const users = await tx.user.findMany({ where: ordinary, select: { id: true }, orderBy: { id: 'asc' } });
    const retiredHashes = await tx.user.count({ where: { ...ordinary, passwordHash: { not: null } } });
    await tx.user.updateMany({ where: ordinary, data: { passwordHash: null, mustChangePassword: false } });
    const revoked = await tx.session.deleteMany({ where: { user: ordinary } });
    const evidence = { preparation: 'identity-independent-credentials-v1', operationId, at,
      database, host: target!.hostname, port, actorId: input.actorId, organizationId: input.organizationId,
      affectedUserIds: users.map((u) => u.id), retiredHashes, revokedSessions: revoked.count };
    const preparationDigest = digest(JSON.stringify(evidence));
    await audit({ organizationId: input.organizationId, actorId: admin!.id, action: 'identity.dev_independent_credentials_prepared',
      subjectType: 'organization', subjectId: input.organizationId, data: { ...evidence, preparationDigest } }, tx);
    return { retiredHashes, revokedSessions: revoked.count, preparationDigest };
  }, { timeout: 60_000 });
  return { retiredHashes: result.retiredHashes, revokedSessions: result.revokedSessions, receipt: [
    'preparation=identity-independent-credentials-v1', 'completed=1', `database=${database}`,
    `host=${target!.hostname}`, `port=${port}`, `organization=${input.organizationId}`,
    `digest=${result.preparationDigest}`, `at=${at}`, '',
  ].join('\n') };
}
