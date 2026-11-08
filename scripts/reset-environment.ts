/** Commande opérateur ponctuelle. Aucun appel depuis une route ou un timer. */
import { readFile, lstat, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
import { parse } from 'dotenv';
import { PrismaClient } from '../src/generated/prisma/client';
import { SerializedPrismaPg } from '../src/server/prisma-pg';
import { DomainError } from '../src/server/services/errors';
import { readEnvironmentResetOperation, validateEnvironmentResetExecution, executeEnvironmentReset, completeEnvironmentReset } from '../src/server/services/environment-reset';
import { runEnvironmentResetMaintenance, parseResetConnection, runResetCommand, ResetMaintenanceError, type ResetEnvironment, type ResetServices } from './lib/environment-reset-maintenance';

export function resetCliArguments(argv: string[]) {
  const [mode, ...rest] = argv;
  if (!['inspect', 'execute', 'resume', 'reopen'].includes(mode ?? '') || rest.length !== 4) throw new ResetMaintenanceError('Usage : reset-environment.sh inspect|execute|resume|reopen --environment dev|staging|prod --request ID');
  const options = new Map<string,string>();
  for (let i=0; i<rest.length; i+=2) { if (!['--environment','--request'].includes(rest[i]) || options.has(rest[i])) throw new ResetMaintenanceError('Arguments invalides.'); options.set(rest[i],rest[i+1]); }
  const environment = options.get('--environment')!, requestId = options.get('--request')!;
  if (!['dev','staging','prod'].includes(environment) || !/^[A-Za-z0-9_-]{16,128}$/.test(requestId)) throw new ResetMaintenanceError('Cible ou demande invalide.');
  return { mode, environment: environment as ResetEnvironment, requestId };
}
export async function assertResetSource(repository: string, releaseFile: string, configuredRelease: string) {
  const release=(await readFile(releaseFile,'utf8')).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(release) || release!==configuredRelease || await realpath(repository)!==repository) throw new ResetMaintenanceError('Release active/configuration divergentes.');
  const head=(await execute('git',['-C',repository,'rev-parse','--verify','HEAD^{commit}'])).stdout.trim();
  const dirty=(await execute('git',['-C',repository,'status','--porcelain=v1'])).stdout.trim();
  if (head!==release || dirty) throw new ResetMaintenanceError('Source opérateur sale ou différente de la release active.');
}
export async function assertResetUploads(configured: string | undefined, shared: string, environment: ResetEnvironment, resume = false) {
  const expected=path.join(shared,`uploads-${environment}`);
  if (configured!==expected) throw new ResetMaintenanceError('Le dossier uploads configuré ne correspond pas à la cible canonique.');
  if (resume) { try { await lstat(expected); } catch(error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error; } }
  if (await realpath(expected)!==expected || !(await lstat(expected)).isDirectory()) throw new ResetMaintenanceError('Le dossier uploads configuré ne correspond pas à la cible canonique.');
}
async function privateText(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()) || info.size > 65536 || await realpath(file) !== file) throw new ResetMaintenanceError('Fichier opérateur privé régulier requis.');
  return readFile(file,'utf8');
}
export async function resetPrivateInput(stdin: NodeJS.ReadableStream = process.stdin) {
  if (stdin === process.stdin && process.stdin.isTTY) throw new ResetMaintenanceError('Fournir un objet JSON privé par entrée standard sans écho ; voir la procédure.');
  let contents = '';
  for await (const chunk of stdin) { contents += chunk.toString(); if (Buffer.byteLength(contents)>2048) throw new ResetMaintenanceError('Entrée privée trop longue.'); }
  let input: unknown; try { input = JSON.parse(contents); } catch { throw new ResetMaintenanceError('Entrée privée JSON invalide.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ResetMaintenanceError('Entrée privée invalide.');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'confirmation,nonce' || typeof value.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.nonce) || typeof value.confirmation !== 'string' || value.confirmation.length>300) throw new ResetMaintenanceError('Code ou confirmation invalide.');
  return { nonce: value.nonce, confirmation: value.confirmation };
}
function systemdServices(environment: ResetEnvironment, timers: string[]): ResetServices {
  const unit = environment === 'prod' ? 'tempo.service' : `tempo-${environment}.service`;
  return {
    async assertJobsStopped() { for (const timer of timers) {
      if (await runResetCommand('systemctl',['--user','is-active','--quiet',timer],process.env,[0,3,4]) === 0
        || await runResetCommand('systemctl',['--user','is-enabled','--quiet',timer],process.env,[0,1,3,4]) === 0
        || await runResetCommand('systemctl',['--user','is-active','--quiet',timer.replace(/\.timer$/,'.service')],process.env,[0,3,4]) === 0) throw new ResetMaintenanceError('Un timer ou job Tempo est armé/actif ; maintenance refusée.');
    } },
    async isActive() { return await runResetCommand('systemctl',['--user','is-active','--quiet',unit],process.env,[0,3,4]) === 0; },
    async stop() { await runResetCommand('systemctl',['--user','stop',unit]); },
    async start() { await runResetCommand('systemctl',['--user','start',unit]); },
  };
}
export async function runResetEnvironmentCli(argv: string[]) {
  const { mode, environment, requestId } = resetCliArguments(argv);
  // Chemins de l'installation existante, sans option permettant de viser un
  // autre service/répertoire. Les tests appellent la bibliothèque avec fixtures.
  const app = '/home/ddd/apps/tempo', sharedDirectory = `${app}/shared`;
  const configFile=`${sharedDirectory}/env.${environment}`, configText=await privateText(configFile);
  const config = parse(configText);
  if (config.TEMPO_ENV !== environment || !config.DATABASE_URL) throw new ResetMaintenanceError('Configuration cible incohérente.');
  for (const key of Object.keys(process.env)) if (key.startsWith('TEMPO_')) delete process.env[key];
  for (const [key,value] of Object.entries(config)) process.env[key]=value;
  await assertResetUploads(config.UPLOADS_DIR,sharedDirectory,environment,mode==='resume');
  const repository=`${app}/repo-jobs`;
  const assertSource=async()=>{if(await privateText(configFile)!==configText) throw new ResetMaintenanceError('Configuration cible modifiée pendant la maintenance.');await assertResetSource(repository,`${app}/current/source-commit`,config.TEMPO_RESET_RELEASE ?? '');};
  await assertSource();
  const runtime = parseResetConnection(config.DATABASE_URL), operator = new URL(runtime);
  operator.username = 'tempo_su'; operator.password = (await privateText(`${sharedDirectory}/postgres/superuser.pw`)).trim();
  if (!operator.password || runtime.username === operator.username) throw new ResetMaintenanceError('Opérateur distinct invalide.');
  const client = new PrismaClient({adapter:new SerializedPrismaPg({connectionString:operator.toString(),application_name:`tempo-reset-core-${requestId}`})});
  try {
    if (mode === 'inspect') {
      const op = await readEnvironmentResetOperation(requestId,client);
      console.log(JSON.stringify({requestId,status:op.status,target:op.target,expiresAt:op.expiresAt,release:op.release})); return;
    }
    const input = mode === 'execute' ? await resetPrivateInput() : {nonce:'',confirmation:''};
    const timerDirectory = path.join(repository,'deploy/vps');
    const timers = (await readdir(timerDirectory)).filter((name) => /^tempo.*\.timer$/.test(name));
    if (!timers.length) throw new ResetMaintenanceError('Inventaire des timers absent.');
    const proof = await runEnvironmentResetMaintenance({environment,runtimeUrl:runtime.toString(),operatorUrl:operator.toString(),sharedDirectory,pgBin:'/usr/lib/postgresql/16/bin',artifactVerifier:path.join(repository,'deploy/vps/backup_artifacts.py'),assertSource,services:systemdServices(environment,timers)}, {requestId,...input}, {
      validate:(value)=>validateEnvironmentResetExecution(value,client), execute:(value)=>executeEnvironmentReset(value,client), read:(id)=>readEnvironmentResetOperation(id,client), complete:(value)=>completeEnvironmentReset(value,client),
    }, mode==='resume',mode==='reopen');
    console.log(JSON.stringify({requestId,result:mode==='reopen'?'reopened':'completed',restoreReceiptSha256:proof?.restoreReceiptSha256 ?? null}));
  } finally { await client.$disconnect(); }
}
if (process.argv[1]?.endsWith('/reset-environment.ts')) runResetEnvironmentCli(process.argv.slice(2)).catch((error: unknown)=>{
  console.error(error instanceof ResetMaintenanceError || error instanceof DomainError ? error.message : 'Commande refusée ou interrompue. Examiner le journal privé et garder fermée une cible incertaine.'); process.exitCode=1;
});
