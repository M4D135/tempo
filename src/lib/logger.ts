import pino from 'pino';

// Logs structurés JSON. Jamais de secret, de motif privé ni de pièce jointe.
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  base: { app: 'tempo' },
  redact: {
    paths: ['password', '*.password', 'passwordHash', '*.passwordHash', 'privateReason', '*.privateReason', 'authorization', 'cookie'],
    censor: '[masqué]',
  },
});
