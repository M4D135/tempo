/** Vrai PostgreSQL, vrai pg_dump/pg_restore, rôles distincts et fichiers privés.
 * Seul l'adaptateur service est une fixture ; aucun systemd réel n'est invoqué. */
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { hashPassword } from '@/server/auth-password';
import { runEnvironmentResetMaintenance, runResetCommand, type ResetCoreBridge, type ResetMaintenanceConfig } from '../../scripts/lib/environment-reset-maintenance';
const plumbing = vi.hoisted(()=>({client: undefined as unknown as PrismaClient}));
vi.mock('@/server/db',()=>({db:new Proxy({}, {get:(_target,key)=>{const value=Reflect.get(plumbing.client,key);return typeof value==='function'?value.bind(plumbing.client):value;}})}));
import { inspectEnvironmentReset, prepareEnvironmentReset, readEnvironmentResetOperation, validateEnvironmentResetExecution, executeEnvironmentReset, completeEnvironmentReset } from '@/server/services/environment-reset';
const quote=(s:string)=>`"${s.replaceAll('"','""')}"`;
const original={...process.env};
let admin:pg.Client, base:URL, passwordHash:string;
const cleanup:Array<()=>Promise<void>>=[];
beforeAll(async()=>{
  base=new URL(process.env.TEMPO_RESET_TEST_OPERATOR_URL ?? process.env.DATABASE_URL ?? '');
  if (!['127.0.0.1','localhost','[::1]'].includes(base.hostname) || !new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Fixture reset exige PostgreSQL loopback et source _test.');
  base.pathname='/postgres';admin=new pg.Client({connectionString:base.toString()});await admin.connect();
  const role=await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user');
  if (!role.rows[0]?.rolsuper) throw new Error('TEMPO_RESET_TEST_OPERATOR_URL superuser requis pour les tests critiques ; aucun skip.');
  passwordHash=await hashPassword('Synthetic-reset-password-42!');
},30000);
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();for(const key of Object.keys(process.env))if(!(key in original))delete process.env[key];Object.assign(process.env,original);});
afterAll(async()=>{await admin?.end();});
async function fixture(){
  const key=randomUUID().replaceAll('-',''), database=`tempo_reset_cli_${key}_test`, role=`reset_runtime_${key}`, pw=randomBytes(24).toString('hex');
  await admin.query(`CREATE ROLE ${quote(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${pw}'`);
  await admin.query(`CREATE DATABASE ${quote(database)} OWNER ${quote(role)}`);
  await admin.query(`REVOKE CONNECT,TEMPORARY ON DATABASE ${quote(database)} FROM PUBLIC`);
  await admin.query(`GRANT CONNECT,TEMPORARY ON DATABASE ${quote(database)} TO ${quote(role)}`);
  const runtime=new URL(base);runtime.pathname=`/${database}`;runtime.username=role;runtime.password=pw;
  const operator=new URL(base);operator.pathname=runtime.pathname;
  await runResetCommand('pnpm',['exec','prisma','migrate','deploy'],{...process.env,DATABASE_URL:runtime.toString(),TEMPO_ENV:'dev'});
  const client=new PrismaClient({adapter:new SerializedPrismaPg({connectionString:runtime.toString()})});plumbing.client=client;
  const shared=await realpath(await mkdtemp(path.join(os.tmpdir(),'tempo-reset-')));await mkdir(path.join(shared,'uploads-dev'),{mode:0o700});await writeFile(path.join(shared,'uploads-dev','private.txt'),'private original content',{mode:0o600});
  // eslint-disable-next-line prefer-const -- cleanup is registered before client creation
  let op:PrismaClient|undefined;const otherClients:pg.Client[]=[];
  cleanup.push(async()=>{for(const c of otherClients)await c.end();await client.$disconnect();await op?.$disconnect();await admin.query(`ALTER DATABASE ${quote(database)} CONNECTION LIMIT -1`);const active=await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1',[database]);if(active.rows[0].n)throw new Error('Fixture encore connectée, suppression refusée.');await admin.query(`DROP DATABASE ${quote(database)}`);await admin.query(`DROP ROLE ${quote(role)}`);await rm(shared,{recursive:true});});
  Object.assign(process.env,{DATABASE_URL:runtime.toString(),TEMPO_ENV:'dev',TEMPO_IDENTITY_AUTHORITY:'local',TEMPO_RESET_ENABLED:'1',TEMPO_RESET_RELEASE:'b'.repeat(40)});
  const org=await client.organization.create({data:{name:'Reset fixture',slug:`reset-${key}`}});
  const actor=await client.user.create({data:{organizationId:org.id,email:`admin-${key}@example.test`,firstName:'Admin',lastName:'Conservé',isSuperAdmin:true,status:'ACTIVE',role:'ADMIN',passwordHash}});
  await client.user.create({data:{organizationId:org.id,email:`person-${key}@example.test`,firstName:'Other',lastName:'Removed'}});
  const inspection=await inspectEnvironmentReset({actor});const prepared=await prepareEnvironmentReset({actor,password:'Synthetic-reset-password-42!',confirmation:inspection.firstConfirmation,expectedPlanDigest:inspection.planDigest});
  op=new PrismaClient({adapter:new SerializedPrismaPg({connectionString:operator.toString(),application_name:`tempo-reset-core-${prepared.requestId}`})});
  const bridge:ResetCoreBridge={validate:(v)=>validateEnvironmentResetExecution(v,op!),execute:(v)=>executeEnvironmentReset(v,op!),read:(id)=>readEnvironmentResetOperation(id,op!),complete:(v)=>completeEnvironmentReset(v,op!)};
  const service={active:true,stops:0,starts:0};
  const config:ResetMaintenanceConfig={assertSource:async()=>{},environment:'dev',runtimeUrl:runtime.toString(),operatorUrl:operator.toString(),sharedDirectory:shared,pgBin:process.env.TEMPO_RESET_TEST_PGBIN ?? (process.platform==='darwin'?'/opt/homebrew/opt/libpq/bin':'/usr/lib/postgresql/16/bin'),artifactVerifier:path.resolve('deploy/vps/backup_artifacts.py'),services:{assertJobsStopped:async()=>{},isActive:async()=>service.active,stop:async()=>{service.active=false;service.stops++;await client.$disconnect();},start:async()=>{service.active=true;service.starts++;}}};
  const input={requestId:prepared.requestId,nonce:prepared.nonce,confirmation:`REINITIALISER dev:${database}`};
  return {config,input,bridge,service,shared,op,client,actor,database,otherClients,runtime,operation:path.join(shared,'reset-backups',prepared.requestId)};
}
describe('maintenance opérateur réelle',()=>{
  it('restaure exactement dump et uploads avant purge, conserve admin puis reprend sans fermer un service déjà livré',async()=>{
    const f=await fixture();process.env.PGHOSTADDR='192.0.2.199';process.env.PGSERVICE='adversarial-no-service';process.env.PGOPTIONS='-c transaction_read_only=on';
    const proof=await runEnvironmentResetMaintenance(f.config,f.input,f.bridge);expect(proof?.restoreReceiptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await f.op.user.count()).toBe(1);expect(await f.op.user.findUnique({where:{id:f.actor.id}})).toMatchObject({email:f.actor.email,passwordHash,isSuperAdmin:true,status:'ACTIVE'});
    expect(await readdir(path.join(f.shared,'uploads-dev'))).toEqual([]);expect(await readFile(path.join(f.operation,'uploads-dev.quarantine/private.txt'),'utf8')).toBe('private original content');
    const receipt=JSON.parse(await readFile(path.join(f.operation,'restore-receipt.json'),'utf8'));expect(receipt.restored).toBe(true);expect(receipt.maintenancePermissions).toEqual([{name:'tempo_consume_reset',runtime:false,public:false},{name:'tempo_reset_operator',runtime:false,public:false}]);expect(receipt.database.tables.find((t:{name:string})=>t.name==='User').rows).toBe(2);
    expect((await admin.query('SELECT count(*)::int AS n FROM pg_database WHERE datname=$1',[receipt.restoreDatabase])).rows[0].n).toBe(0);
    expect(f.service).toEqual({active:true,stops:1,starts:1});await writeFile(path.join(f.shared,'uploads-dev/new.txt'),'after delivery');
    await runEnvironmentResetMaintenance(f.config,{...f.input,nonce:''},f.bridge,true);expect(f.service).toEqual({active:true,stops:1,starts:1});expect(await readFile(path.join(f.shared,'uploads-dev/new.txt'),'utf8')).toBe('after delivery');
  },120000);
  it('refuse le mauvais code avant fermeture ou sauvegarde',async()=>{const f=await fixture();await expect(runEnvironmentResetMaintenance(f.config,{...f.input,nonce:'x'.repeat(43)},f.bridge)).rejects.toThrow();expect(f.service.stops).toBe(0);expect(await f.op.user.count()).toBe(2);},60000);
  it('un échec réel pg_restore conserve données et permet la réouverture précommit explicite',async()=>{
    const f=await fixture();const bin=path.join(f.shared,'broken-bin');await mkdir(bin);await symlink(path.join(f.config.pgBin,'pg_dump'),path.join(bin,'pg_dump'));await writeFile(path.join(bin,'pg_restore'),'#!/bin/sh\nexit 71\n',{mode:0o700});f.config.pgBin=bin;
    await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge)).rejects.toThrow('pg_restore');expect(await f.op.user.count()).toBe(2);expect(f.service.active).toBe(false);
    await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge,true)).rejects.toThrow('commit');
    await runEnvironmentResetMaintenance(f.config,{...f.input,nonce:''},f.bridge,false,true);expect(f.service.active).toBe(true);expect(await f.op.user.count()).toBe(2);
  },120000);
  it('reprend après commit sans rejouer purge et refuse un artefact altéré',async()=>{
    const f=await fixture();let completeCalls=0;const failing={...f.bridge,complete:async()=>{completeCalls++;throw new Error('synthetic failure');}};
    await expect(runEnvironmentResetMaintenance(f.config,f.input,failing)).rejects.toThrow();expect(await f.op.user.count()).toBe(1);expect(f.service.active).toBe(false);expect(completeCalls).toBe(1);
    const dump=path.join(f.operation,'database.dump'), contents=await readFile(dump);await writeFile(dump,'corrupt');await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge,true)).rejects.toThrow('sauvegarde');expect(f.service.active).toBe(false);await writeFile(dump,contents);
    // Fenêtre de crash rename(quarantaine) réussi, mkdir(uploads) non exécuté.
    await rm(path.join(f.shared,'uploads-dev'),{recursive:true});
    await runEnvironmentResetMaintenance(f.config,{...f.input,nonce:''},{...f.bridge,execute:async()=>{throw new Error('must never execute twice');}},true);expect(f.service.active).toBe(true);expect((await f.bridge.read(f.input.requestId)).status).toBe('completed');
  },120000);
  it('refuse liens uploads avant purge puis garde la cible fermée',async()=>{const f=await fixture();await symlink('/etc/hosts',path.join(f.shared,'uploads-dev/leak'));await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge)).rejects.toThrow('symbolique');expect(await f.op.user.count()).toBe(2);expect(f.service.active).toBe(false);},60000);
  it('barrière réelle : termine le writer cible, refuse une reconnexion runtime et laisse les autres bases accessibles',async()=>{
    const f=await fixture(), writer=new pg.Client({connectionString:f.runtime.toString()});let terminated=false;writer.on('error',()=>{terminated=true;});await writer.connect();f.otherClients.push(writer);
    const bridge={...f.bridge,execute:async(value:Parameters<ResetCoreBridge['execute']>[0])=>{
      expect(terminated).toBe(true);const blocked=new pg.Client({connectionString:f.runtime.toString()});await expect(blocked.connect()).rejects.toMatchObject({code:'53300'});await blocked.end();
      expect((await admin.query('SELECT 1 AS alive')).rows[0].alive).toBe(1);return f.bridge.execute(value);
    }};
    await runEnvironmentResetMaintenance(f.config,f.input,bridge);expect(f.service.active).toBe(true);
  },120000);
  it('perte du verrou ferme le chemin avant backup/purge et interdit le redémarrage',async()=>{
    const f=await fixture(), stop=f.config.services.stop;
    f.config.services.stop=async()=>{await stop();const processes=execFileSync('ps',['-axo','pid,ppid,command'],{encoding:'utf8'}).split('\n');const row=processes.find(line=>{const fields=line.trim().split(/\s+/);return Number(fields[1])===process.pid && line.includes('fcntl.flock') && line.includes(f.shared);});if(!row)throw new Error('Fixture verrou introuvable');const pid=Number(row.trim().split(/\s+/)[0]);process.kill(pid,'SIGTERM');for(let n=0;n<100;n++){await new Promise(resolve=>setTimeout(resolve,10));try{process.kill(pid,0);}catch{break;}}};
    await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge)).rejects.toThrow('Verrou');expect(await f.op.user.count()).toBe(2);expect(f.service.active).toBe(false);expect(f.service.starts).toBe(0);
  },60000);
  it('une dérive de release sous verrou interdit tout arrêt',async()=>{const f=await fixture();let checks=0;f.config.assertSource=async()=>{checks++;if(checks===2)throw new Error('release drift');};await expect(runEnvironmentResetMaintenance(f.config,f.input,f.bridge)).rejects.toThrow();expect(checks).toBe(2);expect(f.service.stops).toBe(0);expect(await f.op.user.count()).toBe(2);},60000);

  it('refuse une sauvegarde altérée après restauration et avant commit',async()=>{
    const f=await fixture();let checks=0;f.config.assertSource=async()=>{checks++;if(checks===3)await writeFile(path.join(f.operation,'database.dump'),'tampered-before-commit');};
    await expect(runEnvironmentResetMaintenance(f.config,f.input,{...f.bridge,execute:async()=>{throw new Error('execute must not be reached');}})).rejects.toThrow('sauvegarde');expect(await f.op.user.count()).toBe(2);expect((await f.bridge.read(f.input.requestId)).status).toBe('prepared');expect(f.service.active).toBe(false);
  },120000);

});
