import { Readable } from 'node:stream';
import { mkdtemp, realpath, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetCliArguments, resetPrivateInput, assertResetSource, assertResetUploads } from '../../scripts/reset-environment';
import { parseResetConnection } from '../../scripts/lib/environment-reset-maintenance';
describe('entrée opérateur de reset',()=>{
  const request='12345678-abcd-abcd-abcd-123456789012';
  it('exige une action et une cible explicites, ne prend aucun secret en arguments',()=>{
    expect(resetCliArguments(['inspect','--environment','dev','--request',request])).toEqual({mode:'inspect',environment:'dev',requestId:request});
    for(const args of [[],['execute','--environment','dev','--request',request,'--nonce','secret'],['execute','--environment','prod','--environment','dev'],['execute','--environment','other','--request',request]])expect(()=>resetCliArguments(args)).toThrow();
  });
  it('lit le nonce uniquement dans un JSON privé borné sans champs supplémentaires',async()=>{
    const input={nonce:'a'.repeat(43),confirmation:'REINITIALISER dev:tempo_dev'};
    expect(await resetPrivateInput(Readable.from([JSON.stringify(input)]))).toEqual(input);
    for(const value of ['not-json',JSON.stringify({...input,password:'bad'}),JSON.stringify({...input,nonce:'a'}),' '.repeat(2050)])await expect(resetPrivateInput(Readable.from([value]))).rejects.toThrow();
  });
  it('refuse réseau distant, options URI et identifiants absents',()=>{
    for(const value of ['postgresql://a:b@remote.invalid/tempo_dev','postgresql://a:b@127.0.0.1/tempo_dev?host=remote.invalid','postgresql://a@127.0.0.1/tempo_dev'])expect(()=>parseResetConnection(value)).toThrow();
    expect(parseResetConnection('postgresql://fixture:synthetic@127.0.0.1:54330/tempo_safe_test').port).toBe('54330');
  });
  it('vérifie réellement HEAD propre, release/config et uploads canoniques',async()=>{
    const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'tempo-reset-source-'))), repo=path.join(root,'repo');
    try {
      await mkdir(repo);execFileSync('git',['init','-q',repo]);execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','Fixture']);
      const sha=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim(), release=path.join(root,'source-commit');await writeFile(release,sha+'\n');
      await expect(assertResetSource(repo,release,sha)).resolves.toBeUndefined();
      await expect(assertResetSource(repo,release,'f'.repeat(40))).rejects.toThrow('divergentes');
      await writeFile(release,'f'.repeat(40));await expect(assertResetSource(repo,release,'f'.repeat(40))).rejects.toThrow('différente');await writeFile(release,sha);
      await writeFile(path.join(repo,'unreviewed.txt'),'drift');await expect(assertResetSource(repo,release,sha)).rejects.toThrow('sale');
      const uploads=path.join(root,'uploads-dev');await mkdir(uploads);await expect(assertResetUploads(uploads,root,'dev')).resolves.toBeUndefined();
      await expect(assertResetUploads(undefined,root,'dev')).rejects.toThrow('uploads');await expect(assertResetUploads(path.join(root,'other'),root,'dev')).rejects.toThrow('uploads');
      await rm(uploads,{recursive:true});await expect(assertResetUploads(uploads,root,'dev',true)).resolves.toBeUndefined();await expect(assertResetUploads(uploads,root,'dev')).rejects.toThrow();await symlink(repo,uploads);await expect(assertResetUploads(uploads,root,'dev')).rejects.toThrow('uploads');
    }finally{await rm(root,{recursive:true});}
  });

});
