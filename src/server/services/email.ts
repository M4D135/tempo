// Transport SMTP appelé uniquement par le worker, après commit de l'outbox.
import nodemailer from 'nodemailer';

export const SMTP_DELIVERY_TIMEOUT_MS = 60_000;

function readConfig() {
  const host = process.env.SMTP_HOST?.trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  const from = process.env.MAIL_FROM?.trim();
  if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, secure: process.env.SMTP_SECURE === 'true', auth: { user, pass }, from };
}

export function smtpConfigured(): boolean {
  return readConfig() !== null;
}

export interface MailInput {
  to: string;
  subject: string;
  text: string;
  /** Stable pour un événement ; n'offre pas de garantie exactly-once SMTP. */
  messageId: string;
}

/** Attend l'acceptation SMTP ; l'appelant gère la reprise et les codes sûrs. */
export async function sendMail(input: MailInput): Promise<void> {
  const config = readConfig();
  if (!config) throw new Error('smtp_not_configured');
  const transport = nodemailer.createTransport({
    ...config,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 45_000,
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Borne absolue, y compris si le serveur SMTP envoie des octets au compte-gouttes.
    // Une tentative ne doit pas survivre à la lease du worker.
    const result = await Promise.race([
      transport.sendMail({
        ...input,
        from: config.from,
        headers: { 'Auto-Submitted': 'auto-generated' },
      }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('smtp_delivery_timeout')), SMTP_DELIVERY_TIMEOUT_MS);
      }),
    ]);
    if (!result.accepted?.length) throw new Error('smtp_recipient_not_accepted');
  } finally {
    if (timeout) clearTimeout(timeout);
    transport.close();
  }
}
