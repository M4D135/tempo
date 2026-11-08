import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ create: vi.fn(), send: vi.fn(), close: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: mock.create } }));
import { sendMail, smtpConfigured, SMTP_DELIVERY_TIMEOUT_MS } from '@/server/services/email';

const mail = { to: 'synthetic@example.invalid', subject: 'Test', text: 'Sans donnée réelle', messageId: '<test@tempo.local>' };
describe('adaptateur SMTP attendu et borné (transport simulé)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const [key, value] of Object.entries({ SMTP_HOST: 'smtp.example.invalid', SMTP_PORT: '587',
      SMTP_USER: 'synthetic', SMTP_PASS: 'synthetic', MAIL_FROM: 'synthetic@example.invalid' })) vi.stubEnv(key, value);
    mock.create.mockReturnValue({ sendMail: mock.send, close: mock.close });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('attend réellement la réponse du transport et conserve Message-ID', async () => {
    let accept!: (value: { accepted: string[] }) => void;
    mock.send.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
    let settled = false;
    const pending = sendMail(mail).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mock.close).not.toHaveBeenCalled();
    accept({ accepted: [mail.to] });
    await pending;
    expect(mock.send).toHaveBeenCalledWith(expect.objectContaining({ messageId: mail.messageId }));
    expect(mock.create).toHaveBeenCalledWith(expect.objectContaining({ connectionTimeout: 10_000, socketTimeout: 45_000 }));
    expect(mock.close).toHaveBeenCalledOnce();
  });
  it('remonte l’échec au worker pour reprise, tout en fermant le transport', async () => {
    mock.send.mockRejectedValue(new Error('synthetic delivery failure'));
    await expect(sendMail(mail)).rejects.toThrow('synthetic delivery failure');
    expect(mock.close).toHaveBeenCalledOnce();
  });
  it('ne considère pas une réponse sans destinataire accepté comme une réussite', async () => {
    mock.send.mockResolvedValue({ accepted: [], rejected: [mail.to] });
    await expect(sendMail(mail)).rejects.toThrow('smtp_recipient_not_accepted');
  });
  it('interrompt une livraison bloquée avant l’expiration de la lease', async () => {
    vi.useFakeTimers();
    mock.send.mockReturnValue(new Promise(() => {}));
    const pending = expect(sendMail(mail)).rejects.toThrow('smtp_delivery_timeout');
    await vi.advanceTimersByTimeAsync(SMTP_DELIVERY_TIMEOUT_MS);
    await pending;
    expect(mock.close).toHaveBeenCalledOnce();
  });
  it('n’ouvre aucun transport si SMTP est absent ou invalide', async () => {
    vi.stubEnv('SMTP_HOST', '');
    expect(smtpConfigured()).toBe(false);
    await expect(sendMail(mail)).rejects.toThrow('smtp_not_configured');
    expect(mock.create).not.toHaveBeenCalled();
    vi.stubEnv('SMTP_HOST', 'smtp.example.invalid');
    vi.stubEnv('SMTP_PORT', 'NaN');
    expect(smtpConfigured()).toBe(false);
  });
});
