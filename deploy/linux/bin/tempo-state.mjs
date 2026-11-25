#!/usr/bin/env node
// Validateur, initialiseur et lecteur de l'état d'instance Tempo
// (<STATE_DIR>/instance.json).
//
// Deux couches volontairement séparées :
//   - « identity » : ce qui définit l'instance et ne change JAMAIS après
//     installation (préfixes de volumes, réseau, adresses, organisation). Le
//     changer ferait pointer les commandes vers une autre instance.
//   - « release » : ce qui change à chaque mise à jour (version, commit, image
//     locale construite, empreinte de cette image). Ces champs sont mutables par
//     « release-set », de façon atomique et validée.
//
// L'image applicative est construite LOCALEMENT : son identité est une
// étiquette locale + l'empreinte de contenu renvoyée par Docker, pas une
// référence de registre. Exiger un digest de registre pour une image jamais
// poussée était une erreur de ce validateur.
//
// Toute écriture est atomique : un fichier temporaire est validé AVANT d'être
// renommé. Une initialisation qui échoue ne laisse aucun état empoisonné qui
// ferait échouer toutes les relances.
//
// Usage :
//   tempo-state.mjs init <sortie> <identifiant> CHAMP=VALEUR…
//   tempo-state.mjs validate <fichier>
//   tempo-state.mjs get <fichier> <champ>            (release.<champ> accepté)
//   tempo-state.mjs set <fichier> status <valeur>
//   tempo-state.mjs release-set <fichier> release.<champ> <valeur>
//   tempo-state.mjs new-instance-id

import { readFileSync, writeFileSync, renameSync, statSync, unlinkSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const DIGEST_REF = /^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/;
const LOCAL_IMAGE = /^tempo:[a-z0-9][a-z0-9._:-]{0,79}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const NAME = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const HOSTNAME = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,252}[a-zA-Z0-9])?$/;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const INSTANCE_ID = /^[a-z0-9]{16,64}$/;
const STATUS_VALUES = ['installant', 'installe', 'a-verifier', 'pret', 'mise-a-jour'];
const ADMIN_SETUP_VALUES = ['installer', 'first-run'];
// Identité de l'administrateur créé par l'installateur : absente en « first-run ».
const ADMIN_IDENTITY_FIELDS = ['adminEmail', 'adminFirstName', 'adminLastName'];

const is = (re) => (v) => typeof v === 'string' && re.test(v);
const int = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;

// Prénom et nom d'installation : lettres latines accentuées, espace, trait
// d'union et apostrophe ASCII, de 1 à 60 caractères, commençant et finissant par
// une lettre. Ni chiffre, ni ponctuation, ni caractère de contrôle — la classe ne
// les contient pas. Le premier et le dernier caractère obligatoirement lettrés
// ferment deux trous : une valeur réduite à du blanc (elle n'identifie personne)
// et une valeur commençant par « - », que « tempo-bootstrap.sh » passerait à son
// analyseur d'options comme un drapeau au lieu d'une valeur.
// Les lettres seules. L'intervalle « À-ÿ » n'est pas un intervalle de lettres :
// il contient aussi « × » (U+00D7) et « ÷ » (U+00F7), deux signes qui ne sont
// pas des lettres et n'identifient personne. Le contrat annoncé — lettres
// accentuées, espace, trait d'union, apostrophe — les exclut, la règle les
// exclut aussi. Les bornes sont écrites en points de code échappés : aucun
// caractère source ne peut être réinterprété par l'encodage du fichier, et la
// collation d'aucune locale n'intervient (cf. l'ancienne copie Bash).
const LETTERS = 'A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u00FF';
const PERSON_NAME = new RegExp(`^[${LETTERS}](?:[${LETTERS}' -]{0,58}[${LETTERS}])?$`);
const isPersonName = (v) => typeof v === 'string' && PERSON_NAME.test(v);

const IDENTITY_SCHEMA = {
  profile: (v) => v === 'standard' || v === 'disposable-test',
  schemaVersion: (v) => v === 1,
  instanceId: is(INSTANCE_ID),
  createdAt: (v) => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)),
  project: is(NAME),
  containerPrefix: is(NAME),
  network: is(NAME),
  volumePrefix: is(/^[a-z0-9_]{3,64}$/),
  lanHost: (v) => typeof v === 'string' && (IPV4.test(v) || HOSTNAME.test(v)),
  lanBind: (v) => v === '0.0.0.0' || v === 'localhost' || IPV4.test(v),
  httpsPort: int(1, 65535),
  httpPort: int(1, 65535),
  organization: is(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),
  adminEmail: is(EMAIL),
  // Nom de l'administrateur créé à l'installation : conservé pour que la
  // relance réutilise exactement les mêmes valeurs plutôt que des valeurs codées
  // en dur dans le lanceur. Cette règle est LA règle — l'installateur l'appelle
  // via « check-person-name » au lieu d'en recopier une en Bash, où le même
  // motif dépendait de la collation de la locale. En JavaScript, « À-ÿ » est un
  // intervalle de points de code, indépendant de toute locale.
  adminFirstName: isPersonName,
  adminLastName: isPersonName,
  // Où naît le premier compte administrateur de PROD :
  //   « installer » (défaut, champ absent des instances antérieures) — créé par
  //     l'installateur, avec l'identité ci-dessus ;
  //   « first-run » — créé au premier lancement, dans l'assistant de Tempo. Les
  //     trois champs d'identité de l'administrateur sont alors ABSENTS de l'état :
  //     l'installateur ne connaît pas cette personne et n'invente rien.
  adminSetup: (v) => ADMIN_SETUP_VALUES.includes(v),
  devAdminLogin: (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{1,62}$/.test(v) && !v.includes('@'),
  // Contrat du CLIENT d'autorité (src/server/identity/authority.ts :: rawPost) :
  // la valeur configurée est une BASE à laquelle le produit ajoute « /authenticate »
  // ou « /identities/get-status ». Rendre seulement l'origine ferait appeler au
  // client une route qui n'existe pas — le mode partagé échouerait en panne
  // technique alors que toutes les sondes manuelles, elles, passeraient.
  // Le préfixe est donc EXIGÉ ici : une instance déjà enregistrée avec l'ancienne
  // valeur échoue fermement à la lecture de l'état, au lieu d'être réécrite en
  // silence (aucun identifiant, secret ou donnée n'est modifié par cette règle).
  authorityUrl: is(/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?\/api\/internal\/identity$/i),
};

const RELEASE_SCHEMA = {
  version: is(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/),
  sourceSha: is(/^[0-9a-f]{40}$/),
  // Étiquette locale construite sur cette machine.
  image: is(LOCAL_IMAGE),
  // Empreinte de contenu renvoyée par Docker ; null tant que l'image n'a pas
  // été construite sur cette instance.
  imageId: (v) => v === null || (typeof v === 'string' && IMAGE_ID.test(v)),
  // Bases tierces, elles, réellement tirées d'un registre : digest obligatoire.
  postgresImage: is(DIGEST_REF),
  caddyImage: is(DIGEST_REF),
  updatedAt: (v) => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)),
};

export const IDENTITY_FIELDS = Object.keys(IDENTITY_SCHEMA);
export const RELEASE_FIELDS = Object.keys(RELEASE_SCHEMA);
// Champs que l'installateur doit fournir ; le reste est généré ou dérivé.
export const REQUIRED_INPUT = [
  ...IDENTITY_FIELDS.filter((key) => !['profile', 'schemaVersion', 'instanceId', 'createdAt',
    'project', 'containerPrefix', 'network', 'volumePrefix', 'adminSetup'].includes(key)),
  ...RELEASE_FIELDS.filter((key) => !['imageId', 'updatedAt', 'image'].includes(key)),
];
// Champs dérivés de l'identifiant d'instance et du commit : personne ne peut
// les faire dériver de travers, ni l'installateur, ni un test.
export const DERIVED_FIELDS = ['project', 'containerPrefix', 'network', 'volumePrefix', 'image'];

function fail(message) {
  process.stderr.write(`état d'instance refusé : ${message}\n`);
  process.exit(1);
}

function checkObject(label, object, schema) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) fail(`« ${label} » absent ou mal typé`);
  const missing = Object.keys(schema).filter((key) => !(key in object));
  if (missing.length) fail(`${label} : champs manquants (${missing.join(', ')})`);
  const unknown = Object.keys(object).filter((key) => !(key in schema));
  if (unknown.length) fail(`${label} : champs inconnus (${unknown.join(', ')})`);
  for (const [key, value] of Object.entries(object)) {
    if (!schema[key](value)) fail(`${label} : champ « ${key} » de valeur invalide (${JSON.stringify(value)})`);
  }
}

function validateObject(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) fail('structure inattendue');
  const unknown = Object.keys(state).filter((key) => !['status', ...IDENTITY_FIELDS, 'release'].includes(key));
  if (unknown.length) fail(`champs inconnus (${unknown.join(', ')})`);
  const { release, ...identity } = state;
  identity.profile ??= 'standard';
  const identitySchema = { ...IDENTITY_SCHEMA, status: (v) => STATUS_VALUES.includes(v) };
  // « adminSetup » est facultatif : les instances installées avant ce champ n'en
  // portent pas et restent valides telles quelles.
  if (!('adminSetup' in identity)) delete identitySchema.adminSetup;
  if (identity.adminSetup === 'first-run') {
    const present = ADMIN_IDENTITY_FIELDS.filter((key) => key in identity);
    if (present.length) fail(`première installation dans le navigateur : champs d'administrateur inattendus (${present.join(', ')})`);
    for (const key of ADMIN_IDENTITY_FIELDS) delete identitySchema[key];
  }
  checkObject('identité', identity, identitySchema);
  checkObject('release', release, RELEASE_SCHEMA);
  if (identity.profile === 'disposable-test' && (state.lanHost !== 'tempo.test' || state.lanBind !== '127.0.0.1' || state.httpsPort !== 443 || state.httpPort !== 80 || state.authorityUrl !== 'http://127.0.0.1:3010/api/internal/identity')) fail('profil jetable : hôte tempo.test, loopback, ports internes et autorité locale exigés');
  if (state.httpsPort === state.httpPort) fail('les ports HTTP et HTTPS doivent être distincts');
  // Le préfixe de volume doit dériver de l'identifiant d'instance : deux
  // instances ne peuvent pas partager des données.
  if (state.volumePrefix !== `tempo_${state.instanceId}` || state.project !== `tempo-${state.instanceId}` || state.network !== `tempo-${state.instanceId}` || state.containerPrefix !== `tempo-${state.instanceId}`) {
    fail('le préfixe de volume ne dérive pas de l’identifiant d’instance');
  }
}

function readState(file) {
  if (!existsSync(file)) fail(`fichier absent : ${file}`);
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    fail(`fichier illisible : ${file}`);
  }
  if (raw.length > 65_536) fail('fichier trop volumineux');
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    fail('JSON invalide');
  }
  validateObject(state);
  const mode = statSync(file).mode & 0o777;
  if ((mode & 0o077) !== 0) fail(`permissions trop ouvertes : ${(mode & 0o777).toString(8)} (attendu 0600)`);
  return state;
}

// Écriture atomique : le contenu est validé puis écrit dans un fichier
// temporaire, relu, revalidé, seulement alors renommé en place.
function atomicWrite(file, state, { mustNotExist = false } = {}) {
  if (mustNotExist && existsSync(file)) fail(`état d'instance déjà présent : ${file}`);
  validateObject(state);
  const directory = file.slice(0, file.lastIndexOf('/') || 0) || '.';
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    const mode = statSync(tmp).mode & 0o777;
    if ((mode & 0o077) !== 0) fail(`permissions trop ouvertes sur l'écriture temporaire : ${(mode & 0o777).toString(8)}`);
    const reread = JSON.parse(readFileSync(tmp, 'utf8'));
    validateObject(reread);
    renameSync(tmp, file);
  } catch (error) {
    if (existsSync(tmp)) unlinkSync(tmp);
    fail(`écriture interrompue, aucun état partiel laissé : ${error instanceof Error ? error.message : String(error)}`);
  }
  void directory;
}

function newInstanceId() {
  return randomBytes(9).toString('hex');
}

function nowStamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Initialisation : LA SEULE implémentation qui crée un état. L'installateur et
// les tests l'appellent tous les deux avec les mêmes arguments ; ils ne peuvent
// donc plus diverger. Les noms de projet, réseau, volumes et l'étiquette d'image
// sont DÉRIVÉS de l'identifiant d'instance et du commit.
function initialize(outputFile, instanceIdArg, assignments) {
  if (!INSTANCE_ID.test(instanceIdArg ?? '')) fail(`identifiant d'instance invalide : ${instanceIdArg}`);
  const input = {};
  for (const assignment of assignments) {
    const separator = assignment.indexOf('=');
    if (separator < 1) fail(`paramètre mal formé (attendu CHAMP=VALEUR) : ${assignment}`);
    const key = assignment.slice(0, separator);
    const value = assignment.slice(separator + 1);
    if (!REQUIRED_INPUT.includes(key) && key !== 'profile' && key !== 'adminSetup') fail(`paramètre d'installation inconnu : ${key}`);
    if (key in input) fail(`paramètre d'installation dupliqué : ${key}`);
    input[key] = ['httpsPort', 'httpPort'].includes(key) ? Number(value) : value;
  }
  const adminSetup = input.adminSetup ?? 'installer';
  if (!ADMIN_SETUP_VALUES.includes(adminSetup)) fail(`mode de création de l'administrateur inconnu : ${adminSetup}`);
  const firstRun = adminSetup === 'first-run';
  if (firstRun) {
    const unexpected = ADMIN_IDENTITY_FIELDS.filter((key) => key in input);
    if (unexpected.length) fail(`première installation dans le navigateur : paramètres d'administrateur inattendus (${unexpected.join(', ')})`);
  }
  const required = firstRun ? REQUIRED_INPUT.filter((key) => !ADMIN_IDENTITY_FIELDS.includes(key)) : REQUIRED_INPUT;
  const missing = required.filter((key) => !(key in input));
  if (missing.length) fail(`paramètres d'installation manquants (${missing.join(', ')})`);

  const state = {
    profile: input.profile ?? 'standard',
    schemaVersion: 1,
    instanceId: instanceIdArg,
    createdAt: nowStamp(),
    project: `tempo-${instanceIdArg}`,
    containerPrefix: `tempo-${instanceIdArg}`,
    network: `tempo-${instanceIdArg}`,
    volumePrefix: `tempo_${instanceIdArg}`,
    lanHost: input.lanHost,
    lanBind: input.lanBind,
    httpsPort: input.httpsPort,
    httpPort: input.httpPort,
    organization: input.organization,
    ...(firstRun
      ? { adminSetup }
      : { adminEmail: input.adminEmail, adminFirstName: input.adminFirstName, adminLastName: input.adminLastName }),
    devAdminLogin: input.devAdminLogin,
    authorityUrl: input.authorityUrl,
    status: 'installant',
    release: {
      version: input.version,
      sourceSha: input.sourceSha,
      image: `tempo:${instanceIdArg}-${input.sourceSha.slice(0, 12)}`,
      imageId: null,
      postgresImage: input.postgresImage,
      caddyImage: input.caddyImage,
      updatedAt: nowStamp(),
    },
  };
  atomicWrite(outputFile, state, { mustNotExist: true });
  process.stdout.write(`${instanceIdArg}\n`);
}

function readField(state, field) {
  if (field.startsWith('release.')) {
    const key = field.slice('release.'.length);
    if (!(key in RELEASE_SCHEMA)) fail(`champ de release inconnu : ${key}`);
    return state.release[key];
  }
  if (field === 'status') return state.status;
  if (field === 'profile') return state.profile ?? 'standard';
  if (field === 'adminSetup') return state.adminSetup ?? 'installer';
  if (!(field in IDENTITY_SCHEMA)) fail(`champ inconnu : ${field}`);
  return state[field];
}

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case 'init': {
    const [outputFile, instanceId, ...assignments] = args;
    if (!outputFile || !instanceId) fail('usage : init <sortie> <identifiant> CHAMP=VALEUR…');
    initialize(outputFile, instanceId, assignments);
    break;
  }
  case 'validate':
    readState(args[0]);
    process.stdout.write("état d'instance valide\n");
    break;
  case 'get': {
    const state = readState(args[0]);
    const value = readField(state, args[1]);
    if (value === undefined) fail(`champ absent : ${args[1]}`);
    process.stdout.write(String(value));
    break;
  }
  case 'set': {
    const [file, key, value] = args;
    const state = readState(file);
    if (key !== 'status') fail("seul le champ « status » se modifie par « set » ; un champ de version passe par « release-set »");
    if (!STATUS_VALUES.includes(value)) fail(`valeur de statut invalide : ${value}`);
    atomicWrite(file, { ...state, status: value });
    break;
  }
  case 'release-set': {
    const [file, field, value] = args;
    if (!field.startsWith('release.')) fail('release-set n’accepte que des champs « release.<champ> »');
    const key = field.slice('release.'.length);
    if (!(key in RELEASE_SCHEMA)) fail(`champ de release inconnu : ${key}`);
    if (key === 'updatedAt') fail('« release.updatedAt » est horodaté automatiquement');
    const state = readState(file);
    let applied = value;
    if (key === 'imageId') applied = value === 'null' ? null : value;
    if (key === 'httpsPort' || key === 'httpPort') applied = Number(value);
    if (!RELEASE_SCHEMA[key](applied)) fail(`valeur invalide pour release.${key} : ${JSON.stringify(value)}`);
    atomicWrite(file, { ...state, release: { ...state.release, [key]: applied, updatedAt: nowStamp() } });
    process.stdout.write(String(applied));
    break;
  }
  case 'release-replace': {
    const [file, replacement] = args;
    const state = readState(file);
    let release;
    try { release = JSON.parse(readFileSync(replacement, 'utf8')); } catch { fail('bloc release illisible ou JSON invalide'); }
    checkObject('release', release, RELEASE_SCHEMA);
    atomicWrite(file, { ...state, release });
    break;
  }
  case 'new-instance-id':
    process.stdout.write(newInstanceId());
    break;
  case 'check-person-name': {
    // Le prénom et le nom d'installation sont validés par la RÈGLE MÊME qui
    // écrira l'état, et par elle seule. L'installateur en avait recopié une en
    // Bash ; cette copie dépendait de la collation de la locale et tombait en
    // erreur de regex (statut 2) sous C.UTF-8 comme sous en_US.UTF-8, y compris
    // sur « Admin », bloquant l'installation avant l'état. Aucune valeur n'est
    // rendue : le message décrit la forme attendue, jamais ce qui a été saisi.
    const value = args[0];
    if (value === undefined) {
      process.stderr.write('usage : check-person-name <valeur>\n');
      process.exit(1);
    }
    if (!IDENTITY_SCHEMA.adminFirstName(value)) {
      process.stderr.write(
        'prénom ou nom refusé : lettres accentuées comprises, espace, trait d’union et apostrophe, de 1 à 60 caractères ; ni chiffre, ni ponctuation, ni caractère de contrôle.\n',
      );
      process.exit(1);
    }
    break;
  }
  default:
    fail(`commande inconnue : ${command ?? '(vide)'}`);
}
