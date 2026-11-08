import type { Metadata } from 'next';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';
import DocumentationPageClient from './page-client';
import { requirePageAnyPermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Documentation' };

export default async function DocumentationPage({
  searchParams,
}: {
  searchParams: Promise<{ doc?: string | string[] }>;
}) {
  await requirePageAnyPermission(ADMIN_SURFACE_PERMISSIONS);
  const params = await searchParams;
  const initialDoc = typeof params.doc === 'string' ? params.doc : 'readme';
  return <DocumentationPageClient initialDoc={initialDoc} />;
}