/** Exception explicite pour un serveur de développement HTTP sur loopback.
 * Ne dépend jamais du Host, des en-têtes proxy ni d’une saisie du navigateur. */
export function isLocalHttpDevelopment(): boolean {
  if (process.env.TEMPO_ENV !== 'dev' || !process.env.APP_BASE_URL) return false;
  try {
    const url = new URL(process.env.APP_BASE_URL);
    return url.protocol === 'http:' && !url.username && !url.password
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function secureAuthCookie(): boolean {
  return process.env.NODE_ENV === 'production' && !isLocalHttpDevelopment();
}
