import { DatabaseTargetError } from './database-target';

const valueOptions = new Set(['--config', '--schema', '--telemetry-information', '--name', '-n', '--url']);
const localHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const connectionOptions = new Set(['schema', 'connection_limit', 'connect_timeout', 'pool_timeout', 'sslmode', 'pgbouncer', 'statement_cache_size', 'socket_timeout']);

function refused(reason: string): never {
  throw new DatabaseTargetError(`Prisma destructif refusé : ${reason}`);
}

/** Garde de la configuration du dépôt, avant connexion. Les valeurs d'options
 * ne sont jamais confondues avec une commande ou un drapeau d'aide. */
export function assertPrismaCommandTarget(args: readonly string[], env: Readonly<Record<string, string | undefined>>) {
  const positionals: string[] = [];
  let options = true; let help = false; let override = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (options && token === '--') { options = false; continue; }
    if (options && token.startsWith('-')) {
      const option = token.split('=', 1)[0];
      if (['--help', '-h', '--version', '-v'].includes(token)) help = true;
      if (option === '--url') override = true;
      if (valueOptions.has(option) && !token.includes('=')) index++;
      continue;
    }
    if (positionals.length < 2) positionals.push(token);
    else if (positionals[0] === 'migrate') {
      // migrate reset/dev cessent d'interpréter les options au premier
      // argument positionnel supplémentaire ; db push continue, lui, à lire
      // --url. Un faux --help tardif ne doit donc pas désactiver la garde.
      options = false;
    }
  }
  const command = positionals.join(' ');
  if (!['migrate reset', 'migrate dev', 'db push'].includes(command) || help) return;
  if (override) refused('retirez --url et définissez la cible dans DATABASE_URL.');
  if (env.TEMPO_ENV?.trim().toLowerCase() !== 'dev') refused('définissez explicitement TEMPO_ENV=dev pour travailler sur une base locale *_test.');
  if (!env.DATABASE_URL) refused('définissez DATABASE_URL vers une base locale *_test.');

  let parsed: URL; let databaseName: string;
  try {
    parsed = new URL(env.DATABASE_URL);
    databaseName = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    refused('DATABASE_URL doit être une URL PostgreSQL valide vers une base locale *_test.');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!['postgresql:', 'postgres:'].includes(parsed.protocol) || !localHosts.has(hostname) || !/^[a-z][a-z0-9_]*_test$/.test(databaseName)) {
    refused('choisissez une base PostgreSQL locale nommée *_test ; tempo, tempo_dev, staging et production sont protégés.');
  }
  if ([...parsed.searchParams.keys()].some((key) => !connectionOptions.has(key))) {
    refused('retirez les paramètres de connexion non autorisés ; l’hôte et la base doivent figurer uniquement dans DATABASE_URL.');
  }
  return { command, hostname, databaseName };
}
