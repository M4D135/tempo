// Liste des documents pour la sidebar (légère, statique) — ACL admin,
// cohérente avec la page documentation.
import { handleApi } from '@/server/api';
import { requireAnyPermission } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';
import { DOCUMENT_SUMMARIES } from '@/docs/registry';

export const GET = handleApi(async () => {
  await requireAnyPermission(ADMIN_SURFACE_PERMISSIONS);
  return Response.json(DOCUMENT_SUMMARIES);
});
