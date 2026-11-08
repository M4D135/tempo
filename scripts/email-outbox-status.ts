import 'dotenv/config';
import { db } from '../src/server/db';
import { getEmailOutboxStatus } from '../src/server/services/email-outbox';

async function main() {
  const organizations = await db.organization.findMany({ select: { id: true } });
  for (const organization of organizations) {
    console.log(JSON.stringify({ organizationId: organization.id, ...await getEmailOutboxStatus(organization.id) }));
  }
}
main().catch(() => {
  console.error('email.outbox.status: database_unavailable');
  process.exitCode = 1;
}).finally(() => db.$disconnect());
