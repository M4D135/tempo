// Module serveur — chiffrement au repos du secret client SSO (constat S7).
//
// AES-256-GCM avec la clé SSO_SECRET_KEY (32 octets en base64), générée une
// fois par deploy/vps/install.sh comme MAIL_ACTION_SECRET et injectée dans les
// trois environnements. Un secret enregistré avant ce chiffrement (en clair)
// reste lisible ; il est chiffré au prochain enregistrement des réglages.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';

function sealingKey(): Buffer | null {
  const raw = process.env.SSO_SECRET_KEY?.trim();
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

function localDevelopment(): boolean {
  const environment = process.env.TEMPO_ENV?.trim().toLowerCase();
  return environment === 'dev' || (!environment && process.env.NODE_ENV !== 'production');
}

export class SsoSecretKeyError extends Error {}

/** Chiffre le secret. Sans clé valide : en clair en développement local seulement. */
export function sealSsoSecret(secret: string): string {
  if (!secret || secret.startsWith(PREFIX)) return secret;
  const key = sealingKey();
  if (!key) {
    if (localDevelopment()) return secret;
    throw new SsoSecretKeyError('La clé de chiffrement SSO_SECRET_KEY est absente ou invalide. Relancez l’installation avant d’enregistrer un secret SSO.');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${data.toString('base64url')}`;
}

/** Déchiffre ; un secret encore en clair est rendu tel quel ; null si illisible. */
export function openSsoSecret(stored: string): string | null {
  if (!stored.startsWith(PREFIX)) return stored;
  const key = sealingKey();
  if (!key) return null;
  try {
    const [iv, tag, data] = stored.slice(PREFIX.length).split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv ?? '', 'base64url'));
    decipher.setAuthTag(Buffer.from(tag ?? '', 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data ?? '', 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
