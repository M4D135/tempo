// API route pour charger un document à la demande (code-split garanti).
// Même ACL que la page documentation : les datasets internes (audit,
// runbook, topologie VPS) ne doivent pas être publics.
import { handleApi } from '@/server/api';
import { requireAnyPermission } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';
import type { DocDocument } from '@/docs/types';

const DOCUMENT_IMPORTERS: Record<string, () => Promise<DocDocument>> = {
  'readme': () => import('@/docs/documents/readme').then((m) => m.readmeDocument),
  'guide-utilisateurs': () => import('@/docs/documents/guide-utilisateurs').then((m) => m.guideUtilisateursDocument),
  'guide-administration': () => import('@/docs/documents/guide-administration').then((m) => m.guideAdministrationDocument),
  'guide-developpement': () => import('@/docs/documents/guide-developpement').then((m) => m.guideDeveloppementDocument),
  'architecture': () => import('@/docs/documents/architecture').then((m) => m.architectureDocument),
  'business-rules': () => import('@/docs/documents/business-rules').then((m) => m.businessRulesDocument),
  'security': () => import('@/docs/documents/security').then((m) => m.securityDocument),
  'maintenance': () => import('@/docs/documents/maintenance').then((m) => m.maintenanceDocument),
  'deployment': () => import('@/docs/documents/deployment').then((m) => m.deploymentDocument),
};

export const GET = handleApi(async (_req: Request, { params }: { params: Promise<Record<string, string>> }) => {
  await requireAnyPermission(ADMIN_SURFACE_PERMISSIONS);
  const { slug } = await params;
  const importer = DOCUMENT_IMPORTERS[slug];
  if (!importer) {
    return Response.json({ error: 'Document not found' }, { status: 404 });
  }
  const document = await importer();
  return Response.json(document);
});
