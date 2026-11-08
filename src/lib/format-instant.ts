// Constat U5 : un instant s'affiche toujours dans le fuseau de la personne.
// Sans fuseau explicite, le serveur et le navigateur formataient chacun dans
// le leur : heure fausse et erreur d'hydratation. Un formateur par fuseau et
// par style, réutilisé.

const formatters = new Map<string, Intl.DateTimeFormat>();
const STYLES = {
  short: { dateStyle: 'short', timeStyle: 'short' },
  long: { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;

export function formatInstant(value: Date | string | number, timeZone: string, style: keyof typeof STYLES = 'short'): string {
  const key = `${timeZone}|${style}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('fr-FR', { ...STYLES[style], timeZone });
    formatters.set(key, formatter);
  }
  return formatter.format(new Date(value));
}
