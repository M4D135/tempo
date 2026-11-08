import { identityRoute } from '@/server/identity/routes';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return identityRoute('change-password', request);
}
