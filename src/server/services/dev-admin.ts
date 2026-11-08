// Compte admin local de développement.
//
// Exception strictement réservée à TEMPO_ENV=dev : un compte dédié, identifiant
// littéral lu hors source (TEMPO_DEV_ADMIN_LOGIN, défaut « admin »), mot de passe
// lu UNIQUEMENT de TEMPO_DEV_ADMIN_PASSWORD. Il permet de garder la main sur DEV
// quand l'autorité d'identité commune est injoignable ou en cours de transition.
//
// Bornes appliquées ici, pas dans l'UI :
//   - environnement dev obligatoire (aucun admin local de secours en PROD) ;
//   - acteur super-administrateur ACTIF revérifié en base, même organisation ;
//   - provisionnement borné à l'organisation de l'acteur, collision inter-tenant
//     refusée, jamais de détournement d'un compte existant ;
//   - aucun secret par défaut, aucun mot de passe généré ni journalisé ;
//   - aucune élévation automatique d'un compte ordinaire.

import { hashPassword } from '@/server/auth-password';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { devAdminLogin, isIdentityHost } from '@/server/identity/config';
import { isLoginHandle } from '@/server/domain/login-identifier';
import { DomainError } from './errors';
import { audit } from './audit';
import { withSerializable } from './transactions';

export const DEV_ADMIN_SOURCE = 'dev-local';

export interface DevAdminProvisioningResult {
  ok: true;
  message: string;
  created: boolean;
}

export async function provisionDevLocalAdmin(actor: {
  id: string;
  organizationId: string;
}): Promise<DevAdminProvisioningResult> {
  if (currentRuntimeEnvironment() !== 'dev' || isIdentityHost()) {
    throw new DomainError(
      'dev_admin_environment',
      'Le compte admin local est réservé à l’environnement de développement.',
      403,
    );
  }
  const login = devAdminLogin();
  if (login.length < 2 || !isLoginHandle(login)) {
    throw new DomainError('dev_admin_login', 'Identifiant du compte admin local invalide : il doit être court et ne pas contenir d’arobase.', 422);
  }
  const password = (process.env.TEMPO_DEV_ADMIN_PASSWORD ?? '').trim();
  if (!password) {
    throw new DomainError(
      'dev_admin_secret',
      'Aucun mot de passe n’est configuré pour le compte admin local. Demandez à l’exploitant de le fournir hors dépôt, puis relancez l’opération.',
      503,
    );
  }
  if (password.length < 12) {
    throw new DomainError('dev_admin_secret', 'Le mot de passe du compte admin local est trop court (12 caractères minimum).', 422);
  }

  const configuredOrg = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
  if (!configuredOrg) {
    throw new DomainError('dev_admin_organization', 'L’organisation du compte admin local doit être configurée par l’exploitant.', 503);
  }
  // Le calcul coûteux précède la transaction ; aucune décision d’autorisation
  // prise avant ce calcul ne peut autoriser l’écriture qui suit.
  const passwordHash = await hashPassword(password);
  return withSerializable<DevAdminProvisioningResult>(async (tx) => {
    // Même ordre pour l’acteur et la cible, y compris lorsque l’admin effectue
    // lui-même sa rotation. Toute révocation concurrente attend ce verrou ou
    // nous fait rejouer la lecture complète sous SERIALIZABLE.
    await tx.$queryRaw`
      SELECT id FROM "User"
      WHERE "organizationId" = ${actor.organizationId}
        AND (id = ${actor.id} OR email = ${login})
      ORDER BY id FOR UPDATE
    `;
    const actorRow = await tx.user.findFirst({
      where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
      select: { isSuperAdmin: true },
    });
    if (!actorRow?.isSuperAdmin) {
      throw new DomainError('forbidden', 'Seul un super-administrateur actif de cette organisation peut provisionner ce compte.', 403);
    }
    const organization = await tx.organization.findFirst({
      where: { id: actor.organizationId, OR: [{ id: configuredOrg }, { slug: configuredOrg }] },
      select: { id: true },
    });
    if (!organization) {
      throw new DomainError('dev_admin_organization', 'Le compte admin local doit appartenir à l’organisation DEV configurée par l’exploitant.', 403);
    }
    // Le login est globalement unique : cette lecture ne sert qu’à refuser une
    // collision. Aucune cible d’un autre tenant ne peut être modifiée.
    const existing = await tx.user.findUnique({
      where: { email: login },
      select: { id: true, organizationId: true, identitySource: true, identitySubjectId: true, isSuperAdmin: true, deletedAt: true },
    });
    if (existing && (existing.organizationId !== organization.id
      || existing.identitySource !== DEV_ADMIN_SOURCE || existing.identitySubjectId !== null
      || !existing.isSuperAdmin || existing.deletedAt !== null)) {
      throw new DomainError(
        'dev_admin_collision',
        'Cet identifiant appartient à un autre compte ou à un ancien admin local qui n’est plus éligible. Demandez à l’exploitant de vérifier le compte.',
        409,
      );
    }
    let targetId: string;
    if (existing) {
      await tx.user.update({
        where: { id: existing.id, organizationId: organization.id },
        data: { passwordHash, status: 'ACTIVE', mustChangePassword: false },
      });
      // Une rotation invalide aussi les sessions créées avec l’ancien secret.
      await tx.session.deleteMany({ where: { userId: existing.id } });
      targetId = existing.id;
    } else {
      const target = await tx.user.create({
        data: {
          organizationId: organization.id,
          email: login,
          firstName: 'Admin',
          lastName: 'local',
          displayName: 'Admin local (développement)',
          role: 'ADMIN',
          status: 'ACTIVE',
          passwordHash,
          mustChangePassword: false,
          isSuperAdmin: true,
          identitySubjectId: null,
          identitySource: DEV_ADMIN_SOURCE,
        },
        select: { id: true },
      });
      targetId = target.id;
    }
    await audit({
      organizationId: organization.id,
      actorId: actor.id,
      action: 'identity.dev_admin_provisioned',
      subjectType: 'user',
      subjectId: targetId,
      data: { created: !existing },
    }, tx);
    return {
      ok: true,
      created: !existing,
      message: existing
        ? 'Compte admin local mis à jour avec le secret configuré.'
        : `Compte admin local « ${login} » créé. Il se connecte avec son propre mot de passe, même en mode partagé.`,
    };
  });
}

/** Le compte admin local peut-il gérer son propre mot de passe en local alors que
 *  le mode partagé est actif ? Oui : il n'est pas adossé au magasin commun. */
export function isDevLocalAdminAccount(user: { identitySource: string } | null): boolean {
  return user?.identitySource === DEV_ADMIN_SOURCE && currentRuntimeEnvironment() === 'dev';
}
