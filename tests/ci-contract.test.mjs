import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm, mkdir, symlink, readFile, readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { assertSteps, isPrereleaseVersion, packageNames, writeBundle, verifyBundles } from '../scripts/ci-contract.mjs';
import * as ciContract from '../scripts/ci-contract.mjs';
import { lookupSharedNativeRequest, summarizeSharedNativeRequest } from '../scripts/shared-probe-diagnostics.mjs';
import { formatOwnerControlFailure, parseOwnerControlFailureOutput } from '../scripts/windows/owner-control-diagnostics.mjs';
const sha = 'a'.repeat(40), run = '123', attempt = '1', version = '0.1.2-rc.1';
const candidate={repository:'owner/repo',version,commit:sha,runId:run,attempt};
async function releaseBackend(root, candidateValue=candidate) {
 const {prepareCandidate,uploadPlatform}=await import('../scripts/ci-publish.mjs');
 const state={main:candidateValue.commit,tag:null,release:null,assets:[],bodies:new Map(),calls:[],notesAvailable:true};
 const api=async(route,options={})=>{
  state.calls.push({route,...options});
  if(options.upload) {
   const name=new URL('https://uploads.github.com'+route).searchParams.get('name');
   assert.ok(!state.assets.some(asset=>asset.name===name),'Duplicate asset upload');
   const asset={id:state.assets.length+101,name,size:options.body.length,digest:'sha256:'+createHash('sha256').update(options.body).digest('hex')};
   state.assets.push(asset);state.bodies.set(asset.id,Buffer.from(options.body));return {...asset};
  }
  if(options.method==='POST') {
   assert.ok(!state.release,'Cannot replace an existing draft');
   state.release={id:77,html_url:'https://github.com/owner/repo/releases/77',...options.body};return {...state.release};
  }
  if(options.method==='PATCH') {state.release={...state.release,...options.body};if(!Object.hasOwn(options.body,'tag_name'))state.release.tag_name='untagged-caa67e6adcadbda752fc';return {...state.release};}
  assert.ok(!options.method || options.method==='GET','Deletion is forbidden');
  if(route.endsWith('/git/ref/heads/main'))return {object:{sha:state.main}};
  if(route.includes('/contents/docs/'))return state.notesAvailable?{type:'file',size:1}:null;
  if(route.includes('/git/ref/tags/'))return state.tag;
  if(route.includes('/releases?'))return state.release?[{...state.release}]:[];
  if(route.endsWith('/releases/77'))return state.release?{...state.release}:null;
  if(route.endsWith('/releases/77/assets?per_page=100'))return state.assets.map(asset=>({...asset}));
  if(options.download)return state.bodies.get(Number(route.split('/').at(-1)));
  throw new Error('Unexpected API read '+route);
 };
 const prepared=async()=>prepareCandidate(api,candidateValue);
 const uploaded=async()=>{await prepared();await Promise.all(['linux','windows'].map(platform=>uploadPlatform(api,candidateValue,77,path.join(root,platform),platform)));};
 return {state,api,prepared,uploaded};
}
const pinnedDesktopProvenance=Object.freeze({
 signatureStatus:'Valid',
 signerSubject:'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
 signerThumbprint:'43b00ffb115e96e14c3a4e7a9e2b2774e985cf08',
 publisher:'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
 packageVersion:'26.1218.6710.0',
 backendVersion:'0.180.0-alpha.5.1',
 packageSha256:'d98ac5f5b85e76103f81706838c31a6efb944c6ae358f1cfad10b2970bbdf912',
 backendSha256:'354298e06c4272b6e5413bfd0554bc8f35e7862bc0dabe432909948964751beb',
});
test('release Desktop provenance pin accepts the exact reviewed Windows tuple',()=>{
 assert.equal(ciContract.assertDesktopProvenancePin(pinnedDesktopProvenance),true);
});
test('release Desktop provenance pin rejects unavailable and incomplete tuples',()=>{
 const unavailable=[undefined,null,'unavailable',{...pinnedDesktopProvenance,backendSha256:undefined}];
 for(const value of unavailable)assert.throws(()=>ciContract.assertDesktopProvenancePin(value),{code:'ERR_DESKTOP_PROVENANCE_UNAVAILABLE'});
});
test('release Desktop provenance pin rejects each changed attested field',()=>{
 for(const field of Object.keys(pinnedDesktopProvenance)) {
  const value={...pinnedDesktopProvenance,[field]:`changed-${field}`};
  assert.throws(()=>ciContract.assertDesktopProvenancePin(value),{code:'ERR_DESKTOP_PROVENANCE_MISMATCH'});
 }
});
test('Windows release bundle blocks absent or mismatched provenance before binding and leaves non-release bundles ungated',async t=>{
 if(process.platform!=='win32') { t.skip('exercise the Windows bundle gate on the actual Windows runner'); return; }
 const root=await mkdtemp(path.join(tmpdir(),'rele-desktop-pin-'));
 const script=fileURLToPath(new URL('../scripts/ci.mjs',import.meta.url));
 const platform='windows';
 const bundleVersion='0.1.1-rc.21';
 const releaseRoot=path.join(root,'release');
 const baseEnv={...process.env,GITHUB_REPOSITORY:'smart-tinker/rele',GITHUB_SHA:sha,GITHUB_RUN_ID:run,GITHUB_RUN_ATTEMPT:attempt,
  GITHUB_REF:'refs/heads/main'};
 const invoke=(provenance,event='workflow_dispatch',release='true',runner='Windows')=>{
  const env={...baseEnv,GITHUB_EVENT_NAME:event};
  if(release===undefined)delete env.RELE_RELEASE;else env.RELE_RELEASE=release;
  if(runner===undefined)delete env.RUNNER_OS;else env.RUNNER_OS=runner;
  if(provenance===undefined)delete env.RELE_DESKTOP_PROVENANCE;else env.RELE_DESKTOP_PROVENANCE=provenance;
  return execFileSync(process.execPath,[script,'bundle'],{cwd:root,env,encoding:'utf8'});
 };
 try {
  await writeFile(path.join(root,'package.json'),JSON.stringify({version:bundleVersion}));
  await mkdir(releaseRoot);
  for(const name of packageNames(platform,bundleVersion)) {
   if(name.endsWith('.sha256')) {
    const target=name.slice(0,-7),data=Buffer.from(target);
    await writeFile(path.join(releaseRoot,name),createHash('sha256').update(data).digest('hex')+'  '+target+'\n');
   } else await writeFile(path.join(releaseRoot,name),Buffer.from(name));
  }
  for(const [value,marker] of [
   [undefined,'ERR_DESKTOP_PROVENANCE_UNAVAILABLE'],
   ['unavailable','ERR_DESKTOP_PROVENANCE_UNAVAILABLE'],
   [JSON.stringify({...pinnedDesktopProvenance,backendSha256:'0'.repeat(64)}),'ERR_DESKTOP_PROVENANCE_MISMATCH'],
  ]) {
   assert.throws(()=>invoke(value),error=>error.status===1&&String(error.stderr).includes(marker));
   assert.deepEqual((await readdir(root)).sort(),['package.json','release'],'A blocked release must fail before creating ci-bundle.');
  }
  const blockedMissingFlags=[];
  for(const [label,release,runner,marker] of [
   ['missing RELE_RELEASE',undefined,'Windows','Windows release bundle requires RELE_RELEASE=true'],
   ['missing RUNNER_OS','true',undefined,'Windows release bundle requires RUNNER_OS=Windows'],
  ]) {
   let error;
   try { invoke(JSON.stringify(pinnedDesktopProvenance),'workflow_dispatch',release,runner); } catch (caught) { error=caught; }
   const noBundle=!(await readdir(root)).includes('ci-bundle');
   if(error?.status===1&&String(error.stderr).includes(marker)&&noBundle)blockedMissingFlags.push(label);
   await rm(path.join(root,'ci-bundle'),{recursive:true,force:true});
  }
  assert.deepEqual(blockedMissingFlags,['missing RELE_RELEASE','missing RUNNER_OS'],'Missing release context must not skip the Windows pin gate.');
  invoke(JSON.stringify(pinnedDesktopProvenance));
  const evidence=JSON.parse(await readFile(path.join(root,'ci-bundle','evidence.json'),'utf8'));
  assert.equal(evidence.platform,platform);
  assert.equal(evidence.version,bundleVersion);
  await rm(path.join(root,'ci-bundle'),{recursive:true,force:true});
  invoke(undefined,'pull_request','false');
  assert.equal((await readdir(path.join(root,'ci-bundle'))).includes('evidence.json'),true,'Non-release bundle behavior must not require a Desktop pin.');
 } finally { await rm(root,{recursive:true,force:true}); }
});
test('stable final version prepares as a non-prerelease draft through the fake API',async()=>{
 const stable={...candidate,version:'0.1.1'},f=await releaseBackend('/unused',stable);
 const result=await f.prepared();
 assert.equal(result.tag_name,'v0.1.1');assert.equal(result.target_commitish,sha);assert.equal(result.draft,true);assert.equal(result.prerelease,false);
 assert.ok(result.body.includes(`https://github.com/owner/repo/blob/${sha}/docs/0.1.1.md`));
 assert.ok(f.state.calls.some(call=>call.route===`/repos/owner/repo/contents/docs/0.1.1.md?ref=${sha}`));
 assert.equal(f.state.calls.filter(call=>call.method==='POST').length,1);
});
test('release package naming accepts only stable finals and immutable RC versions',()=>{
 assert.equal(isPrereleaseVersion('0.1.2-rc.1'),true);assert.equal(isPrereleaseVersion('0.1.1'),false);
 assert.deepEqual(packageNames('linux','0.1.1'),[
  'rele-0.1.1-linux-x64.deb','rele-0.1.1-linux-x64.deb.sha256',
  'rele-0.1.1-linux-x64.tar.gz','rele-0.1.1-linux-x64.tar.gz.sha256',
 ]);
 assert.deepEqual(packageNames('windows','0.1.1'),[
  'rele-0.1.1-windows-x64-setup.exe','rele-0.1.1-windows-x64-setup.exe.sha256',
  'rele-0.1.1-windows-x64.zip','rele-0.1.1-windows-x64.zip.sha256',
 ]);
 for(const invalid of [
  '0.1.1-rc','0.1.1-beta.1','v0.1.1',
  '01.1.1','0.01.1','0.1.01','0.1.1-rc.01',
 ])assert.throws(()=>isPrereleaseVersion(invalid));
});
test('draft body links RC notes to the candidate version and commit',()=>fixture(async root=>{
 const {prepareCandidate}=await import('../scripts/ci-publish.mjs');
 const f=await releaseBackend(root), rc=await prepareCandidate(f.api,{...candidate,version:'0.1.1-rc.20'});
 assert.ok(rc.body.includes(`https://github.com/owner/repo/blob/${sha}/docs/0.1.1-rc.20.md`));
 assert.ok(rc.body.includes(`Rele candidate ${sha}; run ${run}; attempt ${attempt}.`));
}));
test('draft body links RC21 notes to the exact candidate commit',()=>fixture(async root=>{
 const rc21={...candidate,version:'0.1.1-rc.21'},f=await releaseBackend(root,rc21);
 const result=await f.prepared();
 assert.ok(result.body.includes(`https://github.com/owner/repo/blob/${sha}/docs/0.1.1-rc.21.md`));
 assert.ok(f.state.calls.some(call=>call.route===`/repos/owner/repo/contents/docs/0.1.1-rc.21.md?ref=${sha}`));
}));
test('preparation rejects missing versioned release notes before creating a draft',()=>fixture(async root=>{
 for(const version of ['0.1.1-rc.21','0.1.1']) {
  const f=await releaseBackend(root,{...candidate,version});f.state.notesAvailable=false;
  await assert.rejects(f.prepared(),/Versioned release notes are required/u);
  assert.equal(f.state.calls.filter(call=>call.method==='POST').length,0);
 }
}));
test('missing, skipped and failed required steps cannot pass', () => {
 assert.doesNotThrow(() => assertSteps({a:{outcome:'success',conclusion:'success'}}, ['a']));
 for (const outcome of ['skipped','failure','cancelled']) assert.throws(() => assertSteps({a:{outcome,conclusion:'success'}}, ['a']));
 assert.throws(() => assertSteps({}, ['a']));
});
test('required-step failures report every failed outcome', () => {
 assert.throws(() => assertSteps({
  standard_user:{outcome:'failure',conclusion:'failure'},
  browser_install:{outcome:'skipped',conclusion:'skipped'},
 }, ['browser_install','standard_user']), /Required steps did not pass: browser_install=skipped, standard_user=failure/u);
});
async function fixture(fn, fixtureVersion=version) {
 const root=await mkdtemp(path.join(tmpdir(),'rele-ci-'));
 try {
  for(const platform of ['linux','windows']) {
   const release=path.join(root,platform);await mkdir(release);
   const stem=`rele-${fixtureVersion}-${platform}-x64`;
   const exts=platform==='linux'?['.deb','.tar.gz']:['-setup.exe','.zip'];
   for(const ext of exts){const name=stem+ext;const data=Buffer.from(name);await writeFile(path.join(release,name),data);await writeFile(path.join(release,name+'.sha256'),createHash('sha256').update(data).digest('hex')+'  '+name+'\n');}
   await writeBundle(release,platform,fixtureVersion,sha,run,attempt);
  }
  await fn(root);
 } finally {await rm(root,{recursive:true,force:true});}
}
test('publisher accepts only both exact platform bundles from this run',()=>fixture(async root=>{
 const result=await verifyBundles(root,version,sha,run,attempt);assert.equal(result.files.length,8);
 await assert.rejects(verifyBundles(root,version,sha,run,'2'));
 await rm(path.join(root,'windows'),{recursive:true});await assert.rejects(verifyBundles(root,version,sha,run,attempt));
}));
test('tampering, unexpected files, and symlinks fail before publication',()=>fixture(async root=>{
 const file=path.join(root,'linux',`rele-${version}-linux-x64.deb`);
 await writeFile(file,'tampered');await assert.rejects(verifyBundles(root,version,sha,run,attempt));
}));
test('native request diagnostics expose state without IDs or response text',()=>{
 const summary=summarizeSharedNativeRequest({state:'completed',turnId:'synthetic-turn-id',text:'synthetic response body'});
 assert.deepEqual(summary,{state:'completed',turnAssigned:true,queuedSubmissionFound:false,mixed:false,finalAnswerPresent:true});
 assert.doesNotMatch(JSON.stringify(summary),/synthetic-turn-id|synthetic response body/u);
 assert.equal(summarizeSharedNativeRequest({state:'running',queuedSubmissionId:'synthetic-queue-id',text:'NOREPLY'}).state,'running');
 assert.equal(summarizeSharedNativeRequest({state:'running',queuedSubmissionId:'synthetic-queue-id',text:'NOREPLY'}).queuedSubmissionFound,true);
 assert.equal(summarizeSharedNativeRequest({state:'running',queuedSubmissionId:'synthetic-queue-id',text:'NOREPLY'}).finalAnswerPresent,false);
 assert.equal(summarizeSharedNativeRequest({state:'unexpected',failureReason:'private detail'}).state,'unknown');
});
test('native request lookup follows the unique event request and skips ambiguous events',async()=>{
 const requests=[
  {id:'other-request',eventId:'other'},
  {id:'cancel-request',eventId:'cancel'},
  {id:'last-request',eventId:'last'},
 ];
 const calls=[];
 const codex={findRequest:async(...args)=>{
  calls.push(args);
  return {state:'queued',queuedSubmissionId:'private-queue-id',text:'private fixture content'};
 }};
 const summary=await lookupSharedNativeRequest(codex,'fixture-thread',requests,'cancel-request','cancel');
 assert.deepEqual(calls,[['fixture-thread','cancel-request',['cancel-request'],true]]);
 assert.deepEqual(summary,{state:'queued',turnAssigned:false,queuedSubmissionFound:true,mixed:false,finalAnswerPresent:true});
 assert.doesNotMatch(JSON.stringify(summary),/private-queue-id|private fixture content/u);
 const ambiguous=await lookupSharedNativeRequest(codex,'fixture-thread',[
  ...requests,{id:'duplicate-cancel',eventId:'cancel'},
 ],'cancel-request','cancel');
 assert.equal(ambiguous,undefined);
 assert.equal(calls.length,1);
});
test('unlisted file is rejected',()=>fixture(async root=>{
 await writeFile(path.join(root,'linux','extra'),'extra');await assert.rejects(verifyBundles(root,version,sha,run,attempt));
}));
test('symlink cannot substitute a package',()=>fixture(async root=>{
 const file=path.join(root,'linux',`rele-${version}-linux-x64.deb`);await rm(file);
 await symlink(path.join(root,'windows'),file,process.platform==='win32'?'junction':undefined);
 await assert.rejects(verifyBundles(root,version,sha,run,attempt));
}));
test('preparation refuses advanced main, occupied tags and existing drafts before any write',()=>fixture(async root=>{
 for(const mutation of ['main','tag','release']) {
  const f=await releaseBackend(root);
  if(mutation==='main')f.state.main='b'.repeat(40);
  if(mutation==='tag')f.state.tag={object:{type:'commit',sha}};
  if(mutation==='release')f.state.release={tag_name:`v${version}`,draft:true};
  await assert.rejects(f.prepared());assert.ok(f.state.calls.every(call=>!call.method));
 }
}));
test('publisher finalizes a prepared draft without replacing packages or deleting transfers',()=>fixture(async root=>{
 const {downloadCandidate,publishCandidate}=await import('../scripts/ci-publish.mjs');
 const f=await releaseBackend(root);await f.uploaded();
 const incoming=path.join(root,'incoming');await downloadCandidate(f.api,candidate,77,incoming);
 for(const platform of ['linux','windows']) {
  const metadata=f.state.assets.find(asset=>asset.name===`${platform}-evidence.json`);
  assert.deepEqual(await readFile(path.join(incoming,platform,'evidence.json')),f.state.bodies.get(metadata.id),'Remote evidence renaming must preserve the attested bytes');
 }
 const before=f.state.calls.length;
 const result=await publishCandidate(f.api,await verifyBundles(incoming,version,sha,run,attempt),candidate,77);
 assert.equal(result.id,77);assert.equal(result.tag_name,`v${candidate.version}`);assert.equal(result.draft,true);assert.equal(result.prerelease,true);
 assert.match(result.body,/Verification passed/u);
 const writes=f.state.calls.slice(before).filter(call=>call.method);
 assert.deepEqual(writes.map(item=>[item.method,item.upload?new URL('https://uploads.github.com'+item.route).searchParams.get('name'):item.route]),[
  ['POST','verification.json'],['PATCH','/repos/owner/repo/releases/77'],
 ]);
 assert.equal(f.state.assets.length,11);assert.equal(f.state.calls.filter(call=>call.upload).length,11);
 assert.ok(f.state.calls.every(call=>call.method!=='DELETE' && !call.route.includes('/actions/')));
}));
test('stable version uploads and verifies exact platform assets while remaining a draft',()=>fixture(async root=>{
 const stable={...candidate,version:'0.1.1'},f=await releaseBackend(root,stable);
 const {downloadCandidate,publishCandidate,uploadPlatform}=await import('../scripts/ci-publish.mjs');
 const prepared=await f.prepared();assert.equal(prepared.draft,true);assert.equal(prepared.prerelease,false);
 await Promise.all(['linux','windows'].map(platform=>uploadPlatform(f.api,stable,77,path.join(root,platform),platform)));
 const incoming=path.join(root,'incoming');await downloadCandidate(f.api,stable,77,incoming);
 const bundle=await verifyBundles(incoming,stable.version,sha,run,attempt);
 const before=f.state.calls.length,result=await publishCandidate(f.api,bundle,stable,77);
 assert.equal(result.tag_name,'v0.1.1');assert.equal(result.draft,true);assert.equal(result.prerelease,false);assert.match(result.body,/Verification passed/u);
 assert.deepEqual(f.state.assets.map(asset=>asset.name).sort(),[
  ...['linux','windows'].flatMap(platform=>[
   ...packageNames(platform,stable.version),`${platform}-evidence.json`,
  ]),'verification.json',
 ].sort());
 const writes=f.state.calls.slice(before).filter(call=>call.method);
 assert.deepEqual(writes.map(call=>call.method),['POST','PATCH']);
 assert.deepEqual(writes.at(-1).body,{name:'Rele 0.1.1',tag_name:'v0.1.1',draft:true,prerelease:false,
  body:`Rele candidate ${sha}; run ${run}; attempt ${attempt}. Verification passed.\nRelease notes: https://github.com/owner/repo/blob/${sha}/docs/0.1.1.md\nReal Desktop and messenger acceptance is still required.`});
},'0.1.1'));
test('stable source, tag, version, release-kind and asset changes fail before upload or finalization',()=>fixture(async root=>{
 const stable={...candidate,version:'0.1.1'};
 const {publishCandidate,uploadPlatform}=await import('../scripts/ci-publish.mjs');
 for(const mutate of [
  f=>{f.state.main='b'.repeat(40);},
  f=>{f.state.tag={object:{type:'commit',sha}};},
  f=>{f.state.release={tag_name:'v0.1.1',draft:true};},
 ]) {
  const f=await releaseBackend(root,stable);mutate(f);
  await assert.rejects(f.prepared());assert.ok(f.state.calls.every(call=>!call.method));
 }
 const uploadMutations=[
  f=>{f.state.main='b'.repeat(40);},
  f=>{f.state.tag={object:{type:'commit',sha:'b'.repeat(40)}};},
  f=>{f.state.release.tag_name='v0.1.2';},
  f=>{f.state.release.target_commitish='b'.repeat(40);},
  f=>{f.state.release.prerelease=true;},
 ];
 for(const mutate of uploadMutations) {
  const f=await releaseBackend(root,stable);await f.prepared();mutate(f);
  const writes=f.state.calls.filter(call=>call.method).length;
  await assert.rejects(uploadPlatform(f.api,stable,77,path.join(root,'linux'),'linux'));
  assert.equal(f.state.assets.length,0);assert.equal(f.state.calls.filter(call=>call.method).length,writes);
 }
 const f=await releaseBackend(root,stable);await f.uploaded();
 const bundle=await verifyBundles(root,stable.version,sha,run,attempt);
 const finalMutations=[
  [()=>{f.state.main='b'.repeat(40);},()=>{f.state.main=sha;}],
  [()=>{f.state.tag={object:{type:'commit',sha:'b'.repeat(40)}};},()=>{f.state.tag=null;}],
  [()=>{f.state.release.tag_name='v0.1.2';},()=>{f.state.release.tag_name='v0.1.1';}],
  [()=>{f.state.release.target_commitish='b'.repeat(40);},()=>{f.state.release.target_commitish=sha;}],
  [()=>{f.state.release.draft=false;},()=>{f.state.release.draft=true;}],
  [()=>{f.state.release.prerelease=true;},()=>{f.state.release.prerelease=false;}],
  [()=>{f.state.assets[0].digest='sha256:'+'0'.repeat(64);},()=>{f.state.assets[0].digest='sha256:'+createHash('sha256').update(f.state.bodies.get(f.state.assets[0].id)).digest('hex');}],
 ];
 for(const [mutate,restore] of finalMutations) {
  const writes=f.state.calls.filter(call=>call.method).length;mutate(f);
  await assert.rejects(publishCandidate(f.api,bundle,stable,77));
  assert.equal(f.state.calls.filter(call=>call.method).length,writes);restore(f);
 }
},'0.1.1'));
test('draft identity and source/run/attempt changes stop uploads before any asset write',()=>fixture(async root=>{
 const {uploadPlatform}=await import('../scripts/ci-publish.mjs');
 for(const patch of [{id:78},{draft:false},{prerelease:false},{target_commitish:'b'.repeat(40)},{tag_name:'v0.1.2-rc.99'},
  {body:`Rele candidate ${sha}; run 999; attempt ${attempt}. Verification pending.`},
  {body:`Rele candidate ${sha}; run ${run}; attempt 2. Verification pending.`}]) {
  const f=await releaseBackend(root);await f.prepared();Object.assign(f.state.release,patch);
  await assert.rejects(uploadPlatform(f.api,candidate,77,path.join(root,'linux'),'linux'));assert.equal(f.state.assets.length,0);
 }
}));
test('lost preparation ACK leaves its draft without a second creation attempt',()=>fixture(async root=>{
 const {prepareCandidate}=await import('../scripts/ci-publish.mjs');const f=await releaseBackend(root);
 const api=async(route,options={})=>{const result=await f.api(route,options);if(options.method==='POST')throw new Error('ACK lost');return result;};
 await assert.rejects(prepareCandidate(api,candidate),/ACK lost/u);
 assert.ok(f.state.release);await assert.rejects(prepareCandidate(api,candidate),/Release already exists/u);
 assert.equal(f.state.calls.filter(call=>call.method==='POST').length,1);
}));
test('partial or uncertain platform upload stays in its draft and cannot be replayed',()=>fixture(async root=>{
 const {uploadPlatform}=await import('../scripts/ci-publish.mjs');
 for(const failure of ['lost ACK','wrong digest']) {
  const f=await releaseBackend(root);await f.prepared();let uploaded=0;
  const api=async(route,options={})=>{const result=await f.api(route,options);if(options.upload && ++uploaded===2){if(failure==='lost ACK')throw new Error('ACK lost');return {...result,digest:'sha256:'+'0'.repeat(64)};}return result;};
  await assert.rejects(uploadPlatform(api,candidate,77,path.join(root,'linux'),'linux'));
  assert.equal(f.state.assets.length,2);assert.equal(f.state.release.draft,true);assert.match(f.state.release.body,/pending/u);
  const writes=f.state.calls.filter(call=>call.method).length;
  await assert.rejects(uploadPlatform(api,candidate,77,path.join(root,'linux'),'linux'),/reconcile before retry/u);
  assert.equal(f.state.calls.filter(call=>call.method).length,writes);assert.ok(f.state.calls.every(call=>call.method!=='DELETE'));
 }
}));
test('platform upload revalidates its draft and main after every upload ACK',()=>fixture(async root=>{
 const {uploadPlatform}=await import('../scripts/ci-publish.mjs');
 for(const changedAfter of [1,5])for(const mutation of ['draft published','main advanced','run/attempt changed']) {
  const f=await releaseBackend(root);await f.prepared();let uploads=0;
  const api=async(route,options={})=>{
   const result=await f.api(route,options);
   if(options.upload && ++uploads===changedAfter) {
    if(mutation==='draft published')f.state.release.draft=false;
    else if(mutation==='main advanced')f.state.main='b'.repeat(40);
    else f.state.release.body=`Rele candidate ${sha}; run 999; attempt 2. Verification pending.`;
   }
   return result;
  };
  await assert.rejects(uploadPlatform(api,candidate,77,path.join(root,'linux'),'linux'),undefined,`${mutation} after ACK ${changedAfter}`);
  assert.equal(uploads,changedAfter,'No upload may follow a changed target');
  assert.equal(f.state.assets.length,changedAfter);
  assert.equal(f.state.calls.filter(call=>call.method==='PATCH' || call.method==='DELETE').length,0);
 }
}));
test('download rejects missing, extra and tampered draft assets',()=>fixture(async root=>{
 const {downloadCandidate}=await import('../scripts/ci-publish.mjs');
 for(const failure of ['missing','extra','tampered']) {
  const f=await releaseBackend(root);await f.uploaded();
  if(failure==='missing')f.state.assets.pop();
  if(failure==='extra')f.state.assets.push({...f.state.assets[0],id:999,name:'unexpected.exe'});
  if(failure==='tampered')f.state.bodies.set(f.state.assets[0].id,Buffer.from('changed after upload'));
  await assert.rejects(downloadCandidate(f.api,candidate,77,path.join(root,failure)));
  assert.equal(f.state.release.draft,true);assert.match(f.state.release.body,/pending/u);
 }
}));
test('finalizer refuses wrong assets, hashes or build identity before any final write',()=>fixture(async root=>{
 const {publishCandidate}=await import('../scripts/ci-publish.mjs');const bundle=await verifyBundles(root,version,sha,run,attempt);
 for(const failure of ['missing','extra','hash','main','run','attempt']) {
  const f=await releaseBackend(root);await f.uploaded();
  if(failure==='missing')f.state.assets.pop();
  if(failure==='extra')f.state.assets.push({...f.state.assets[0],id:999,name:'unexpected.exe'});
  if(failure==='hash')f.state.assets[0].digest='sha256:'+'0'.repeat(64);
  if(failure==='main')f.state.main='b'.repeat(40);
  const changed=failure==='run'?{...candidate,runId:'999'}:failure==='attempt'?{...candidate,attempt:'2'}:candidate;
  const writes=f.state.calls.filter(call=>call.method).length;
  await assert.rejects(publishCandidate(f.api,bundle,changed,77));
  assert.equal(f.state.calls.filter(call=>call.method).length,writes);
 }
}));
test('uncertain final upload and advanced main leave an unverified draft without replay',()=>fixture(async root=>{
 const {publishCandidate}=await import('../scripts/ci-publish.mjs');const bundle=await verifyBundles(root,version,sha,run,attempt);
 for(const failure of ['lost ACK','main advanced','draft published']) {
  const f=await releaseBackend(root);await f.uploaded();
  const api=async(route,options={})=>{const result=await f.api(route,options);if(options.upload){if(failure==='lost ACK')throw new Error('ACK lost');if(failure==='draft published')f.state.release.draft=false;else f.state.main='b'.repeat(40);}return result;};
  await assert.rejects(publishCandidate(api,bundle,candidate,77));
  assert.equal(f.state.assets.length,11);assert.equal(f.state.release.draft,failure!=='draft published');assert.match(f.state.release.body,/pending/u);
  assert.equal(f.state.calls.filter(call=>call.method==='PATCH').length,0);
  const uploads=f.state.calls.filter(call=>call.upload).length;
  await assert.rejects(publishCandidate(api,bundle,candidate,77));assert.equal(f.state.calls.filter(call=>call.upload).length,uploads);
 }
}));
test('workflow requirement lists tolerate empty conditional groups', async()=>{
 const {spawnSync}=await import('node:child_process');
 for(const required of ['install unit   ','install unit linux ','install unit  windows']) {
  const steps=Object.fromEntries(required.trim().split(/\s+/u).map(id=>[id,{outcome:'success',conclusion:'success'}]));
  const result=spawnSync(process.execPath,['scripts/ci.mjs','steps'],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,STEPS:JSON.stringify(steps),REQUIRED:required},encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
 }
});
test('shared connect failure diagnostics expose only allowlisted class and code', async()=>{
 const {summarizeSharedConnectFailure:summarize}=await import('../scripts/shared-probe-diagnostics.mjs');
 assert.equal(typeof summarize,'function','shared startup failures need a safe diagnostic summary');
 const known=Object.assign(new Error('private startup message'),{name:'SharedCodexError',code:'shared-cli-unavailable',path:'C:\\private'});
 assert.deepEqual(summarize(known),{
  kind:'codex-connect-error',errorClass:'SharedCodexError',errorCode:'shared-cli-unavailable',
 });
 const unknown=Object.assign(new Error('private startup message'),{name:'PrivateType',code:'C:\\private'});
 const safe=summarize(unknown);
 assert.deepEqual(safe,{kind:'codex-connect-error',errorClass:'other',errorCode:'other'});
 assert.doesNotMatch(JSON.stringify(safe),/private|message|path/u);
});
test('package smoke uses a fixed extractor and verifies the bundled runtime by serving', async()=>{
 const source=await readFile(new URL('../scripts/smoke-package.mjs',import.meta.url),'utf8');
 assert.doesNotMatch(source,/function run\(command,/u);
 assert.doesNotMatch(source,/process\.argv\[2\]/u);
 assert.match(source,/const extractor = process\.platform === 'win32' \? 'powershell\.exe' : 'tar';/u);
 assert.match(source,/execFileSync\(extractor,\s*extractionArgs,\s*\{[^}]*shell:\s*false\s*\}/u);
 assert.match(source,/const runtime = path\.join\(extracted, 'runtime', process\.platform === 'win32' \? 'node\.exe' : 'node'\);/u);
 assert.match(source,/execFileSync\(runtime,\s*\['--version'\],\s*\{[^}]*shell:\s*false[^}]*\}\)\.trim\(\)/u);
 assert.match(source,/`v\$\{manifest\.node\}`/u);
 assert.match(source,/child = spawn\(/u);
 assert.match(source,/new URL\('api\/health'/u);
});
test('Windows package smoke passes ZIP paths as arguments to a static PowerShell script', async()=>{
 const source=await readFile(new URL('../scripts/smoke-package.mjs',import.meta.url),'utf8');
 assert.match(source,/process\.platform === 'win32'\s+\? \['-NoProfile', '-NonInteractive', '-File', path\.join\(root, 'scripts', 'extract-package-archive\.ps1'\), archive, temporary\]\s+: \['-xzf', archive, '-C', temporary\]/u);
 assert.doesNotMatch(source,/RELE_SMOKE_/u);
 assert.match(source,/execFileSync\(extractor,\s*extractionArgs,\s*\{[^}]*shell:\s*false\s*\}/u);
 const extractor=await readFile(new URL('../scripts/extract-package-archive.ps1',import.meta.url),'utf8');
 assert.match(extractor,/param\s*\(\s*\[string\]\s*\$Archive,\s*\[string\]\s*\$Destination\s*\)/u);
 assert.match(extractor,/Expand-Archive -LiteralPath \$Archive -DestinationPath \$Destination -ErrorAction Stop/u);
});
test('shared wait timeout reports bounded request correlation without message bodies', async()=>{
 let summarize;
 try { ({summarizeSharedWaitFailure:summarize}=await import('../scripts/shared-probe-diagnostics.mjs')); }
 catch(error) { if(error?.code==='ERR_MODULE_NOT_FOUND') assert.fail('shared timeout diagnostics must be available'); throw error; }
 assert.deepEqual(summarize('waiting_approval',{
  requests:[{id:'request-1',eventId:'approval',status:'uncertain',turnId:'turn-1',queuedSubmissionId:'queue-1',text:'private message'}],
  approvals:[{id:'approval-1',requestId:'request-1',method:'item/commandExecution/requestApproval',status:'pending',turnId:'turn-1',details:'private approval'}],
  observedTurns:[{method:'turn/started',threadId:'thread-1',turnId:'turn-1'}],
  observedProtocolEvents:[
   {kind:'request',method:'item/commandExecution/requestApproval',hasThreadId:true,hasTurnId:true,hasRequestId:true,hasItemId:true,hasApprovalId:false,id:'private-rpc-id',command:'private command'},
   {kind:'notification',method:'serverRequest/resolved',hasThreadId:true,hasTurnId:false,hasRequestId:true,hasItemId:false,hasApprovalId:false,requestId:'private-request-id'},
   {kind:'request',method:'private user text',hasThreadId:true,hasTurnId:true,hasRequestId:true,hasItemId:false,hasApprovalId:false},
  ],
  driverOperations:Array.from({length:50},(_,index)=>`operation-${index}`),
  completionObservations:[{eventId:'after-shell-cancel',status:'running',turnMatches:true,turnId:'private-turn-id'}],
  reconciliationTrace:[{eventId:'after-shell-cancel',phase:'error',status:'uncertain',completionNotification:true,turnProvided:true,elapsedMs:123,errorType:'CodexTransportError',message:'private'}],
  rpcTrace:[{attempt:3,method:'thread/items/list',phase:'error',elapsedMs:123,errorType:'CodexTransportError',params:'private'}],
  serverRequestTrace:[{method:'item/commandExecution/requestApproval',pendingAtEntry:true,activeRequests:2,threadMatches:1,exactMatches:1,
   historyState:'running',historyTurnMatches:true,pendingAtExit:true,statusAfter:'waiting_approval',approvalsAdded:1,errorType:'private error'}],
  reconciliationStageTrace:[{operation:'subscribe',phase:'done',elapsedMs:9},
   {operation:'findCompletionHistory',phase:'start'},
   {operation:'findOwnRequest',phase:'error',elapsedMs:30000,errorType:'CodexTransportError',message:'private'}],
 }),{
  expectedStatus:'waiting_approval',
  requests:[{id:'request-1',eventId:'approval',status:'uncertain',turnId:'turn-1',queuedSubmissionId:'queue-1'}],
  approvals:[{id:'approval-1',requestId:'request-1',method:'item/commandExecution/requestApproval',status:'pending',turnId:'turn-1'}],
  observedTurns:[{method:'turn/started',turnId:'turn-1'}],
  protocolEvents:[
   {kind:'request',method:'item/commandExecution/requestApproval',hasThreadId:true,hasTurnId:true,hasRequestId:true,hasItemId:true,hasApprovalId:false},
   {kind:'notification',method:'serverRequest/resolved',hasThreadId:true,hasTurnId:false,hasRequestId:true,hasItemId:false,hasApprovalId:false},
   {kind:'request',method:'other',hasThreadId:true,hasTurnId:true,hasRequestId:true,hasItemId:false,hasApprovalId:false},
  ],
  completionObservations:[{eventId:'after-shell-cancel',status:'running',turnMatches:true}],
  reconciliationTrace:[{eventId:'after-shell-cancel',phase:'error',status:'uncertain',completionNotification:true,turnProvided:true,elapsedMs:123,errorType:'CodexTransportError'}],
  rpcTrace:[{attempt:3,method:'thread/items/list',phase:'error',elapsedMs:123,errorType:'CodexTransportError'}],
  serverRequestTrace:[{method:'item/commandExecution/requestApproval',pendingAtEntry:true,activeRequests:2,threadMatches:1,exactMatches:1,
   historyState:'running',historyTurnMatches:true,pendingAtExit:true,statusAfter:'waiting_approval',approvalsAdded:1}],
  reconciliationStageTrace:[{operation:'subscribe',phase:'done',elapsedMs:9},
   {operation:'findCompletionHistory',phase:'start'},
   {operation:'findOwnRequest',phase:'error',elapsedMs:30000,errorType:'CodexTransportError'}],
  driverOperations:Array.from({length:40},(_,index)=>`operation-${index+10}`),
 });
 assert.doesNotMatch(JSON.stringify(summarize('waiting_approval',{
  requests:[],approvals:[],observedTurns:[],driverOperations:[],observedProtocolEvents:[
   {kind:'request',method:'item/commandExecution/requestApproval',hasThreadId:true,hasTurnId:true,hasRequestId:true,id:'private-rpc-id',command:'private command'}
  ]
 })),/private-rpc-id|private command/u);
});
test('the aggregate gate accepts only the selected successful verification and skipped alternative', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 const start=workflow.indexOf('\n  gate:\n');
 const end=workflow.indexOf('\n  publish:\n',start);
 const gate=workflow.slice(start,end);
 const command=gate.match(/^\s+run: (.+)$/mu)?.[1];
 assert.ok(command,'aggregate gate must have a one-line shell command');
 const expectation=gate.match(/EXPECTED_RESULTS: \$\{\{ (.+) \}\}/u)?.[1];
 assert.ok(expectation,'select the expected job results from the release input');
 const expectedResults=new Function('inputs',`return (${expectation});`);
 const {spawnSync}=await import('node:child_process');
 for(const release of [false,true]) for(const verifyResult of ['success','failure','cancelled','skipped']) for(const releaseResult of ['success','failure','cancelled','skipped']) {
  const expected=release?'skipped:success':'success:skipped';
  assert.equal(expectedResults({release}),expected);
  const status=`${verifyResult}:${releaseResult}`===expected?0:1;
  const result=spawnSync('bash',['-e','-o','pipefail','-c',command],{
   env:{...process.env,VERIFY_RESULT:verifyResult,RELEASE_RESULT:releaseResult,EXPECTED_RESULTS:expected},encoding:'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status,status,`release=${release}, verify=${verifyResult}, release_verify=${releaseResult}`);
 }
});
test('ordinary events cannot select the write-scoped reusable build job', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 const start=workflow.indexOf('\n  verify:\n'),releaseStart=workflow.indexOf('\n  verify_release:\n'),end=workflow.indexOf('\n  gate:\n');
 assert.ok(start>=0 && releaseStart>start && end>releaseStart,'separate ordinary verification from release verification');
 const jobs=[workflow.slice(start,releaseStart),workflow.slice(releaseStart,end)];
 const select=jobs.map(job=>new Function('github','inputs',`return (${job.match(/^    if: (.+)$/mu)?.[1]});`));
 const build=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const buildCondition=build.match(/^    if: \$\{\{ (.+) \}\}$/mu)?.[1];
 const evaluateBuild=new Function('github','inputs','needs','cancelled',`return (${buildCondition});`);
 const buildAllowed=(github,inputs)=>evaluateBuild(github,inputs,{windows_sweep:{result:'success'}},()=>false);
 const releaseConditions=['Bind packages to this verified commit and run','Attest the exact verified build bytes','Upload verified packages directly to the prepared draft'].map(name=>{
  const start=build.indexOf(`name: ${name}\n`),end=build.indexOf('\n      - ',start+1);
  const step=build.slice(start,end<0?undefined:end);
  const condition=step.match(/^        if: (.+)$/mu)?.[1];
  assert.ok(condition,`${name} must be conditional`);
  return new Function('github','inputs',`return (${condition});`);
 });
 for(const [event,release,ref,isPrivate,want] of [
  ['pull_request',false,'refs/pull/1/merge',false,[true,false]],
  ['push',false,'refs/heads/main',false,[true,false]],
  ['workflow_dispatch',false,'refs/heads/main',false,[true,false]],
  ['workflow_dispatch',false,'refs/heads/topic',false,[true,false]],
  ['workflow_dispatch',true,'refs/heads/main',false,[false,true]],
  ['workflow_dispatch',true,'refs/heads/topic',false,[false,false]],
  ['workflow_dispatch',true,'refs/heads/main',true,[false,false]],
  ['pull_request',false,'refs/pull/1/merge',true,[false,false]],
  ['push',true,'refs/heads/main',false,[false,false]],
 ]) {
  const github={event_name:event,ref,event:{repository:{private:isPrivate},pull_request:{draft:false}}};
  assert.deepEqual(select.map(condition=>Boolean(condition(github,{release}))),want,`${event}, release=${release}, ref=${ref}, private=${isPrivate}`);
  for(const condition of releaseConditions) assert.equal(Boolean(buildAllowed(github,{release}) && condition(github,{release})),want[1],`release side effect on ${event}, release=${release}, ref=${ref}, private=${isPrivate}`);
 }
 const preparation=workflow.slice(workflow.indexOf('\n  prepare_release:\n'),workflow.indexOf('\n  verify:\n'));
 const prepare=new Function('github','inputs',`return (${preparation.match(/^    if: (.+)$/mu)?.[1]});`);
 for(const event of ['pull_request','push','workflow_dispatch']) for(const release of [false,true]) for(const ref of ['refs/heads/main','refs/heads/topic']) for(const isPrivate of [false,true]) {
  const github={event_name:event,ref,event:{repository:{private:isPrivate},pull_request:{draft:false}}};
  assert.equal(Boolean(prepare(github,{release})),event==='workflow_dispatch' && release && ref==='refs/heads/main' && !isPrivate);
 }
 const permissions=job=>Object.fromEntries(job.match(/^    permissions:\n((?:      [\w-]+: \w+\n)+)/mu)[1].trim().split('\n').map(line=>line.trim().split(': ')));
 assert.deepEqual(permissions(jobs[0]),{contents:'read',actions:'read'});
 assert.deepEqual(permissions(jobs[1]),{contents:'write',actions:'read','id-token':'write',attestations:'write'});
 for(const job of jobs) assert.match(job,/uses: \.\/\.github\/workflows\/verify\.yml/u,'run one shared original build job');
 assert.match(jobs[0],/release: false/u);assert.match(jobs[1],/release: true/u);
});
test('publisher verifies every incoming file against the reusable build identity and stops on rejection', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 const publisher=workflow.slice(workflow.indexOf('\n  publish:\n'));
 const command=publisher.match(/name: Verify draft build attestations[\s\S]*?        run: \|\n([\s\S]*?)(?=\n      - name:)/u)?.[1];
 assert.ok(command,'verify attestations before the publisher finalizes a draft');
 const root=await mkdtemp(path.join(tmpdir(),'rele-attest-'));
 try {
  await mkdir(path.join(root,'bin'));
  await writeFile(path.join(root,'bin','gh'),'#!/bin/sh\nprintf \'%s\\n\' "$*" >> calls.txt\nexit "$ATTESTATION_STATUS"\n',{mode:0o755});
  const files=['incoming/linux/evidence.json','incoming/linux/package.deb','incoming/windows/evidence.json','incoming/windows/package.zip'];
  for(const file of files) {await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),'verified bytes');}
  const {spawnSync}=await import('node:child_process');
  const env={...process.env,PATH:path.join(root,'bin')+path.delimiter+process.env.PATH,GITHUB_REPOSITORY:'owner/repo',GITHUB_SHA:sha};
  for(const status of [0,1]) {
   await rm(path.join(root,'calls.txt'),{force:true});
   const result=spawnSync('bash',['-e','-o','pipefail','-c',command],{cwd:root,env:{...env,ATTESTATION_STATUS:String(status)},encoding:'utf8'});
   assert.ifError(result.error);assert.equal(result.status,status,result.stderr);
   const calls=(await readFile(path.join(root,'calls.txt'),'utf8')).trim().split('\n');
   assert.deepEqual(calls,(status===0?files:files.slice(0,1)).map(file=>
    `attestation verify ${file} --repo owner/repo --signer-workflow owner/repo/.github/workflows/verify.yml --source-digest ${sha} --source-ref refs/heads/main --deny-self-hosted-runners`));
  }
 } finally {await rm(root,{recursive:true,force:true});}
});
test('one required CI gate waits for every OS matrix job', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
 const start=workflow.indexOf('\n  gate:\n');
 assert.notEqual(start,-1,'missing aggregate gate job');
 const end=workflow.indexOf('\n  publish:\n',start);
 assert.notEqual(end,-1,'gate must precede the publisher');
 const gate=workflow.slice(start,end);
 assert.match(gate,/name: CI gate/u);
 assert.match(gate,/needs: \[verify, verify_release\]/u);
 assert.match(gate,/always\(\)/u);
 assert.match(gate,/github\.event\.repository\.private == false/u);
 assert.match(gate,/needs\.verify\.result/u);
 assert.match(gate,/needs\.verify_release\.result/u);
 const publisher=workflow.slice(workflow.indexOf('\n  publish:\n'));
 assert.match(publisher,/needs: \[prepare_release, verify_release, gate\]/u);
 const condition=publisher.match(/^    if: \$\{\{ (.+) \}\}$/mu)?.[1];
 assert.ok(condition,'explicitly guard publication after the unselected job skips');
 const publish=new Function('github','inputs','needs','cancelled',`return (${condition});`);
 const github={event_name:'workflow_dispatch',ref:'refs/heads/main',event:{repository:{private:false}}};
 for(const releaseResult of ['success','failure','cancelled','skipped']) for(const gateResult of ['success','failure','cancelled','skipped']) for(const cancelled of [false,true]) {
  assert.equal(publish(github,{release:true},{verify_release:{result:releaseResult},gate:{result:gateResult}},()=>cancelled),
   !cancelled && releaseResult==='success' && gateResult==='success');
 }
 for(const event of ['pull_request','push','workflow_dispatch']) for(const release of [false,true]) for(const ref of ['refs/heads/main','refs/heads/topic']) for(const isPrivate of [false,true]) {
  const context={event_name:event,ref,event:{repository:{private:isPrivate}}};
  assert.equal(publish(context,{release},{verify_release:{result:'success'},gate:{result:'success'}},()=>false),
   !isPrivate && event==='workflow_dispatch' && release && ref==='refs/heads/main');
 }
});
test('Windows gate keeps its Shared deadline, 195-minute full budget, one-shot reserve, and outer cap', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const waitHelper=await readFile(new URL('../scripts/windows/canary-child-wait.ps1',import.meta.url),'utf8');
 const verify=workflow.slice(workflow.indexOf('\n  verify:\n'));
 const jobTimeout=verify.match(/^\s+timeout-minutes:\s*\$\{\{\s*matrix\.os\s*==\s*'windows-2025'\s*&&\s*(\d+)\s*\|\|\s*(\d+)\s*\}\}\s*$/mu);
 const gateMinutes=canary.match(/gatesStartedAt = \[DateTime\]::UtcNow; \$gatesDeadline = \$gatesStartedAt\.AddMinutes\(\$\(\s*if \(\$Phase -eq 'Shared'\) \{ (\d+) \} else \{ (\d+) \}\s*\)\)/u);
 assert.ok(jobTimeout&&gateMinutes,'read the job and native gate deadlines');
 assert.equal(Number(gateMinutes[1]),60,'preserve the Shared-only deadline');
 assert.equal(Number(gateMinutes[2]),195,'set the full shared-plus-installer deadline to 195 minutes');
 assert.equal(Number(jobTimeout[1]),230,'preserve the outer Windows cap');
 assert.equal(Number(jobTimeout[2]),60,'keep the Ubuntu timeout unchanged');
 assert.ok(Number(jobTimeout[1])>=Number(gateMinutes[2])+25,'keep the nominal full-gate deadline plus its unchanged reserve below the Windows job cap');
 const waits=[...canary.matchAll(/Wait-CanaryChild -Process \$child -GateStartedAt \$gatesStartedAt -Deadline \$gatesDeadline -OutputPath \(Join-Path \$FixtureRoot 'stdout\.log'\)(?: -ReserveInstaller)?/gu)].map(match=>match[0]);
 assert.equal(waits.length,3,'keep standalone Shared, sharded Shared and installer waits explicit');
 for (const wait of waits.slice(0,2)) assert.doesNotMatch(wait,/-ReserveInstaller/u,'Shared-only wait must not receive the installer reserve');
 assert.match(waits[2],/-ReserveInstaller/u,'only the post-RDP installer wait may receive the reserve');
 assert.match(waitHelper,/\$Deadline\.AddMinutes\(25\)/u,'anchor the one-time reserve to the original deadline');
 const stage=canary.indexOf("Write-Output ('RELE_CI_STAGE=' + $evidence.stage)");
 const installerStamp=canary.indexOf("RELE_CI_INSTALLER_STARTED_UTC=");
 const smoke=canary.indexOf('smoke-windows-installer.mjs',installerStamp);
 assert.ok(stage>=0&&stage<installerStamp&&installerStamp<smoke,'emit the bounded installer start stamp at the smoke boundary');
});
test('Windows step16 subcommands emit bounded outcome categories', {
 skip: process.platform !== 'win32'
},async()=>{
 const temporary=await mkdtemp(path.join(tmpdir(),'Rele step16 diagnostics '));
 try {
  const helperPath=fileURLToPath(new URL('../scripts/windows/ci-desktop-subcommand.ps1',import.meta.url)).replace(/'/gu,"''");
  const reportPath=path.join(temporary,'desktop-package-inventory.json').replace(/'/gu,"''");
  const successfulReport=JSON.stringify({result:'passed',backendVersion:'0.177.4',backendExecuted:true,backendExitCode:0,nativeGatePrepared:true,sha256:'SYNTHETIC_HASH',path:'SYNTHETIC_PATH'});
  const unknownReport=JSON.stringify({result:'passed',backendVersion:'SYNTHETIC_PRIVATE_VERSION',sha256:'SYNTHETIC_HASH',path:'SYNTHETIC_PATH'});
  const script=[
   ". '" + helperPath + "'",
   "$reportPath = '" + reportPath + "'",
   "[IO.File]::WriteAllText($reportPath, '" + successfulReport + "')",
   "$package = Invoke-ReleCiDesktopSubcommand -Subcommand 'desktop-package-probe' -ReportPath $reportPath -Command { Write-Output 'SYNTHETIC_RAW_STDOUT'; $global:LASTEXITCODE=0 }",
   "$owner = Invoke-ReleCiDesktopSubcommand -Subcommand 'owner-smoke' -Command { Write-Output 'SYNTHETIC_RAW_STDOUT'; Write-Error 'SYNTHETIC_RAW_ERROR' -ErrorAction Continue; $global:LASTEXITCODE=17 }",
   "$tools = Invoke-ReleCiDesktopSubcommand -Subcommand 'desktop-tools-pipe' -Command { throw 'SYNTHETIC_RAW_EXCEPTION' }",
   "[IO.File]::WriteAllText($reportPath, '" + unknownReport + "')",
   "$unknown = Invoke-ReleCiDesktopSubcommand -Subcommand 'desktop-package-probe' -ReportPath $reportPath -Command { $global:LASTEXITCODE=0 }",
   "Write-Host ('RETURN_CODES=' + $package + ',' + $owner + ',' + $tools + ',' + $unknown)"
  ].join('\n');
  const output=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script],{encoding:'utf8',timeout:15000});
  assert.match(output,/RELE_CI_STEP16_SUBCOMMAND=desktop-package-probe outcome=started/u);
  assert.match(output,/RELE_CI_STEP16_PROBE result=passed backendVersion=0\.177\.4 backendExecuted=true backendExit=zero nativeGatePrepared=true/u);
  assert.match(output,/RELE_CI_STEP16_SUBCOMMAND=desktop-package-probe outcome=passed/u);
  assert.match(output,/RELE_CI_STEP16_SUBCOMMAND=owner-smoke outcome=nonzero-exit/u);
  assert.match(output,/RELE_CI_STEP16_SUBCOMMAND=desktop-tools-pipe outcome=exception/u);
  assert.match(output,/RELE_CI_STEP16_PROBE result=passed backendVersion=unconfirmed backendExecuted=unknown backendExit=unknown nativeGatePrepared=unknown/u);
  assert.match(output,/RETURN_CODES=0,17,1,0/u);
  assert.doesNotMatch(output,/SYNTHETIC_(?:HASH|PATH|RAW|ERROR|EXCEPTION|PRIVATE)/u);
 } finally { await rm(temporary,{recursive:true,force:true}); }
});
test('Windows step16 routes each command through the bounded reporter in order', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const start=workflow.indexOf('      - name: Prepare the signed Desktop backend and verify the noninteractive owner primitive');
 const end=workflow.indexOf('      - name: Provision the signed Desktop package',start);
 assert.ok(start>=0&&end>start,'isolate the Windows step16 command block');
 const block=workflow.slice(start,end);
 const calls=[...block.matchAll(/Invoke-ReleCiDesktopSubcommand -Subcommand '([^']+)'/gu)].map(match=>match[1]);
 assert.deepEqual(calls,['desktop-package-probe','owner-smoke','desktop-tools-pipe']);
 assert.equal([...block.matchAll(/if \(\$exitCode -ne 0\) \{ exit \$exitCode \}/gu)].length,3,
  'preserve stop-on-first-failure behavior after each subcommand');
});
test('Windows canary wait applies the timestamped installer reserve through the real helper', {
 skip: process.platform !== 'win32'
},()=>{
 const output=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',fileURLToPath(new URL('./canary-child-wait.behavior.ps1',import.meta.url))],{encoding:'utf8',timeout:20000});
 assert.match(output,/CANARY_WAIT_BEHAVIOR=passed/u);
});
test('shared protocol completion wait fits within its driver response budget', async()=>{
 const probe=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 const harness=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 assert.ok(/const ENGINE_WAIT_TIMEOUT_MS = 90_000/u.test(probe),'allow cold shared Desktop completion to settle');
 assert.ok(/const until = Date\.now\(\) \+ ENGINE_WAIT_TIMEOUT_MS/u.test(probe));
 assert.ok(/ENGINE_WAIT_READ_TIMEOUT_SECONDS = 120/u.test(harness),'keep the harness listening beyond its turn wait');
 assert.ok(/timeout = ENGINE_CANCEL_READ_TIMEOUT_SECONDS if action == 'cancel' else ENGINE_WAIT_READ_TIMEOUT_SECONDS if action == 'wait' else ENGINE_READ_TIMEOUT_SECONDS/u.test(harness));
});
test('Windows canary accepts only exact string identity fields from each receipt', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const checkFor=message=>{
  const marker="throw '" + message + "'";
  const at=canary.indexOf(marker);
  assert.ok(at>=0,'keep the production check for '+message);
  const start=canary.lastIndexOf('if (',at),end=canary.indexOf('}',at);
  assert.ok(start>=0&&end>at,'keep the complete production check for '+message);
  return canary.slice(start,end+1).trim();
 };
 const checks={
  parent:checkFor('Standard-user fixture identity mismatch.'),
  interactive:checkFor('Invalid InteractiveToken canary receipt.'),
 };
 const nonce='Synthetic-Nonce-AbC-123',sid='S-1-5-21-111-222-333-1001';
 const valid={
  parent:{nonce,sid,phase:'Installer',runGates:true},
  interactive:{nonce,sid,elevated:false,sessionId:4242},
 };
 const cases=[],copy=value=>JSON.parse(JSON.stringify(value));
 for(const [kind,fields] of [['parent',['nonce','sid','phase']],['interactive',['nonce','sid']]]){
  cases.push({kind,record:copy(valid[kind]),markerSession:4242,accepted:true});
  for(const field of fields){
   const missing=copy(valid[kind]);delete missing[field];
   cases.push({kind,record:missing,markerSession:4242,accepted:false});
   const wrongType=copy(valid[kind]);wrongType[field]=[wrongType[field]];
   cases.push({kind,record:wrongType,markerSession:4242,accepted:false});
   const mismatch=copy(valid[kind]);
   mismatch[field]=field==='sid'?'s'+sid.slice(1):field==='phase'?mismatch[field].toLowerCase():mismatch[field].toUpperCase();
   cases.push({kind,record:mismatch,markerSession:4242,accepted:false});
  }
 }
 for(const [field,value] of [['elevated',true],['elevated','false'],['sessionId',4243],['sessionId','4242']]){
  const record=copy(valid.interactive);record[field]=value;
  cases.push({kind:'interactive',record,markerSession:4242,accepted:false});
 }
 cases.push({kind:'interactive',record:copy(valid.interactive),markerSession:'4242',accepted:false});
 if(process.platform!=='win32') { t.skip('execute the production receipt checks with synthetic inputs on Windows'); return; }
 const payload=JSON.stringify(cases).replaceAll("'","''");
 const script=[
  "$ErrorActionPreference = 'Stop'",
  "$fixtureCases = ConvertFrom-Json -InputObject '" + payload + "'",
  '$results = @()',
  'foreach ($case in $fixtureCases) {',
  " $Nonce = 'Synthetic-Nonce-AbC-123'; $sid = 'S-1-5-21-111-222-333-1001'",
  " $Phase = 'Installer'",
  ' $RunGates = [System.Management.Automation.SwitchParameter]$true',
  ' $marker = $case.record; $receipt = $case.record',
  ' $marker | Add-Member -NotePropertyName rdpSessionId -NotePropertyValue $case.markerSession -Force',
  ' $accepted = $false',
  ' try {',
  '  if ($case.kind -eq "parent") { ' + checks.parent + ' }',
  '  elseif ($case.kind -eq "interactive") { ' + checks.interactive + ' }',
  "  else { throw 'Unknown synthetic check.' }",
  '  $accepted = $true',
  ' } catch { $accepted = $false }',
  ' $results += [bool]$accepted',
  '}',
  'ConvertTo-Json -InputObject @($results) -Compress',
 ].filter(Boolean).join('\n');
 const {spawnSync}=await import('node:child_process');
 const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',timeout:20000});
 assert.equal(run.status,0,run.stderr);
 assert.deepEqual(JSON.parse(run.stdout.trim()),cases.map(testCase=>testCase.accepted));
});

test('Windows canary failure keeps child progress when shared report is absent', async t=>{
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const blockStart=canary.indexOf("        if ($RunGates -and $result.result -ne 'passed') {");
 const blockEnd=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',blockStart);
 assert.ok(blockStart>=0&&blockEnd>blockStart,'isolate the production summary block');
 assert.ok(canary.slice(blockStart,blockEnd).endsWith('        }'),'exclude the enclosing finally close');
 const report=canary.indexOf('if ($sharedDiagnosticPath -and (Test-Path -LiteralPath $sharedDiagnosticPath -PathType Leaf))',blockStart);
 assert.ok(report>=0&&canary.indexOf('\n            }\n            if ($result.installerProgress)',report)>report,
  'append child progress after the optional shared-report branch');
 if(process.platform!=='win32') { t.skip('execute the production PowerShell summary block on Windows'); return; }
 const {spawnSync}=await import('node:child_process');
 const input=JSON.stringify({result:'failed',stage:'installer',installerProgress:['RELE_CI_STAGE=owner-control']});
 const script=[
  '$RunGates = $true',
  "$parentStage = 'installer'",
  '$installerWaitEvidence = $null',
  "$sourceRoot = Join-Path $env:TEMP ('rele-canary-summary-' + [guid]::NewGuid().ToString('N'))",
  "$result = ConvertFrom-Json -InputObject '" + input + "'",
  canary.slice(blockStart,blockEnd),
 ].join('\n');
 const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8'});
 assert.equal(run.status,0,run.stderr);
 const outputLine=run.stdout.trim(), prefix='Windows canary bounded diagnostic: ';
 assert.ok(outputLine.startsWith(prefix),outputLine);
 assert.deepEqual(JSON.parse(outputLine.slice(prefix.length)),{
  stage:'installer',parentStage:'installer',childReceiptAvailable:false,childStage:'unknown',
  reportAvailable:false,sharedReportAvailable:false,installerWaitOutcome:'unknown',installerReserveApplied:false,installerWaitRemainingMs:0,installerProgress:['RELE_CI_STAGE=owner-control'],
  installerSmoke:{reportAvailable:false,outcome:'unknown',failureType:'unknown'},
 });
});

test('Windows installer failure publishes bounded progress separately from shared Desktop', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const progressStart=canary.indexOf("            $installerReports = @('installer-results.json'");
 const progressEnd=canary.indexOf("\n                 if ($result -and $result.phase -eq 'Installer'",progressStart);
 const attachStart=canary.indexOf("        if ($installerProgress.Count -ne 0) {");
 const attachEnd=canary.indexOf('\n',attachStart);
 const summaryStart=canary.indexOf("        if ($RunGates -and $result.result -ne 'passed') {");
 const summaryEnd=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',summaryStart);
 assert.ok(progressStart>=0&&progressEnd>progressStart&&attachStart>=0&&attachEnd>attachStart&&summaryStart>=0&&summaryEnd>summaryStart,
  'isolate the production progress collector and bounded summary');
 if(process.platform!=='win32') { t.skip('execute the production PowerShell canary diagnostics on Windows'); return; }
 const rootDir=await mkdtemp(path.join(tmpdir(),'rele-installer-summary-'));
 const fixtureRoot=path.join(rootDir,'fixture'),sourceRoot=path.join(rootDir,'published');
 try {
  await mkdir(path.join(fixtureRoot,'reports'),{recursive:true}); await mkdir(sourceRoot,{recursive:true});
  const progress=[
   'RELE_CI_STAGE=installer-same-version-upgrade-start',
   'Windows installer smoke: same-version upgrade with backup',
   'RELE_CI_STAGE=installer-same-version-upgrade-verified',
   'Windows installer smoke: panel opt-out survives default upgrade and explicit installer choices take precedence',
   'RELE_CI_STAGE=installer-panel-opt-out-preserve-panel-opt-out-start',
   'RELE_CI_STAGE=installer-panel-opt-out-preserve-panel-opt-out-verified',
   'RELE_CI_STAGE=installer-panel-opt-out-override-panel-opt-out-start',
   'RELE_CI_STAGE=installer-panel-opt-out-override-panel-opt-out-verified',
   'RELE_CI_STAGE=installer-panel-opt-out-opt-out-start',
   'RELE_CI_STAGE=installer-panel-opt-out-opt-out-verified',
   'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-start',
   'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-verified',
   'Windows installer smoke: owned Desktop settings restore and later foreign changes survive uninstall',
  ];
  await writeFile(path.join(fixtureRoot,'stdout.log'),['PRIVATE_INSTALLER_SECRET',...progress].join('\n')+'\n','utf8');
  await writeFile(path.join(fixtureRoot,'reports','installer-failure-results.json'),JSON.stringify({
   platform:'windows',result:'failed',failureType:'timeout',error:'PRIVATE_INSTALLER_ERROR',serviceLog:'PRIVATE_SERVICE_LOG'
  }),'utf8');
  await writeFile(path.join(fixtureRoot,'reports','shared-results-actual-desktop.json'),JSON.stringify({
   result:'passed',codexVersion:'0.174.0-alpha.17',
   checks:Object.fromEntries(Array.from({length:16},(_,index)=>['check'+index,true]))
  }),'utf8');
  const progressCollector=canary.slice(progressStart,progressEnd);
  const attachProgress=canary.slice(attachStart,attachEnd);
  const boundedSummary=canary.slice(summaryStart,summaryEnd);
  const script=[
   '$ErrorActionPreference = "Stop"',
   '$RunGates = $true',
   '$Phase = "Installer"',
   '$FixtureRoot = $env:RELE_TEST_FIXTURE_ROOT',
   '$sourceRoot = $env:RELE_TEST_SOURCE_ROOT',
   '$script:SharedReportNames = @("shared-results-actual-desktop.json")',
   '$installerProgress = [Collections.Generic.List[string]]::new()',
   progressCollector,
   "$result = ConvertFrom-Json -InputObject '{\"phase\":\"Installer\",\"stage\":\"installer\",\"result\":\"failed\",\"selfElevated\":false}'",
   attachProgress,
   '$publishedResult = Join-Path $sourceRoot "windows-standard-user-results.json"',
   '$result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $publishedResult -Encoding UTF8',
   '$parentStage="installer"; $sharedOutcome=$null; $rdp=$null; $rdpStartedAt=$null; $rdpTransport=@{}; $rdpModeBefore=$null; $rdpModeAfter=$null',
   '$profileCleanupFacts=@{}; $retainedSharedFixtures=@(); $installerChildStarted=$true; $installerCleanupConfirmed=$false',
   '$cleanupFailures=@(); $ownerControlFailure=@{available=$false;value=$null}',
   boundedSummary
  ].join('\n');
  const {spawnSync}=await import('node:child_process');
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
   encoding:'utf8',env:{...process.env,RELE_TEST_FIXTURE_ROOT:fixtureRoot,RELE_TEST_SOURCE_ROOT:sourceRoot}
  });
  assert.equal(run.status,0,run.stderr);
  const prefix='Windows canary bounded diagnostic: ',output=run.stdout.trim();
  assert.ok(output.startsWith(prefix),output);
  const published=JSON.parse(output.slice(prefix.length));
  assert.deepEqual({
   sharedResult:published.result,checksPassed:published.checksPassed,checksFailed:published.checksFailed,
   installerProgress:published.installerProgress,installerSmoke:published.installerSmoke,
  },{
   sharedResult:'passed',checksPassed:16,checksFailed:0,
   installerProgress:progress,
   installerSmoke:{reportAvailable:true,outcome:'failed',failureType:'timeout'},
  });
  assert.doesNotMatch(output,/PRIVATE_INSTALLER_SECRET|PRIVATE_INSTALLER_ERROR|PRIVATE_SERVICE_LOG/u);
 } finally { await rm(rootDir,{recursive:true,force:true}); }
});

test('Windows codex-start reports only the bounded validation phase on failure', async t=>{
 if(process.platform!=='win32') { t.skip('C# guard runs on Windows'); return; }
 const {spawnSync}=await import('node:child_process');
 const {findCSharpCompiler}=await import('../scripts/build-process-host.mjs');
 const root=await mkdtemp(path.join(tmpdir(),'rele-start-guard-'));
 try {
  const exe=path.join(root,'Rele.exe'), source=fileURLToPath(new URL('../scripts/windows/Rele.cs',import.meta.url));
  const compile=spawnSync(await findCSharpCompiler(),['/nologo','/target:winexe','/platform:x64','/codepage:65001',
   '/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll','/r:System.Management.dll','/r:Microsoft.CSharp.dll','/out:'+exe,source],{encoding:'utf8'});
  assert.equal(compile.status,0,'C# compilation failed');
  const result=spawnSync(exe,['codex-start','--quiet','--app-dir',root,'--codex-executable',path.join(root,'codex.exe'),'--codex-home',root],{encoding:'utf8',timeout:15000});
  assert.equal(result.status,1);
  assert.deepEqual(JSON.parse(result.stdout.trim()),{status:'uncertain',reasonCode:'uncertain',startPhase:'validation'});
  assert.doesNotMatch(result.stdout,/Rele:|private|codex\.exe/i);
 } finally { await rm(root,{recursive:true,force:true}); }
});

test('Windows deferred install leaves stored data unchanged', async t => {
 if(process.platform!=='win32') { t.skip('runs against Task Scheduler on Windows'); return; }
 const {spawnSync}=await import('node:child_process');
 const {findCSharpCompiler}=await import('../scripts/build-process-host.mjs');
 const root=await mkdtemp(path.join(tmpdir(),'rele-deferred-install-'));
 const application=path.join(root,'app'),data=path.join(root,'data');
 const taskName='Rele-ci-deferred-'+randomUUID(),exe=path.join(application,'Rele.exe');
 const source=fileURLToPath(new URL('../scripts/windows/Rele.cs',import.meta.url));
 const env={...process.env,RELE_TEST_TASK:taskName,RELE_TEST_EXE:exe};
 const inspectScript=[
  "$ErrorActionPreference='Stop'",
  "$service=New-Object -ComObject 'Schedule.Service';$service.Connect()",
  "$task=$service.GetFolder('\\').GetTask($env:RELE_TEST_TASK);$definition=$task.Definition",
  "$current=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$action=$definition.Actions.Item(1)",
  "function Test-TaskOwner($user){try{$sid=[string]$user;if($sid -match '^S-1-'){$sid=([Security.Principal.SecurityIdentifier]::new($sid)).Value}else{$sid=([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value};return $sid -ceq $current}catch{return $false}}",
  "if(-not (Test-TaskOwner $definition.Principal.UserId) -or $definition.Actions.Count -ne 1 -or -not [string]::Equals([IO.Path]::GetFullPath($action.Path),[IO.Path]::GetFullPath($env:RELE_TEST_EXE),[StringComparison]::OrdinalIgnoreCase) -or $action.Arguments -cne 'serve'){throw 'Unexpected deferred task'}",
  "[pscustomobject]@{enabled=[bool]$task.Enabled;instances=[int]$task.GetInstances(0).Count}|ConvertTo-Json -Compress"
 ].join(';');
 const cleanupScript=[
  "$ErrorActionPreference='Stop'",
  "$service=New-Object -ComObject 'Schedule.Service';$service.Connect();$folder=$service.GetFolder('\\')",
  "$found=@(foreach($candidate in $folder.GetTasks(0)){if($candidate.Name -ceq $env:RELE_TEST_TASK){$candidate}})",
  "if($found.Count -eq 0){exit 0};if($found.Count -ne 1){throw 'Ambiguous fixture task'}",
  "$task=$found[0];$definition=$task.Definition;$current=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "function Test-TaskOwner($user){try{$sid=[string]$user;if($sid -match '^S-1-'){$sid=([Security.Principal.SecurityIdentifier]::new($sid)).Value}else{$sid=([Security.Principal.NTAccount]::new($sid)).Translate([Security.Principal.SecurityIdentifier]).Value};return $sid -ceq $current}catch{return $false}}",
  "if(-not (Test-TaskOwner $definition.Principal.UserId) -or $definition.Actions.Count -ne 1 -or -not [string]::Equals([IO.Path]::GetFullPath($definition.Actions.Item(1).Path),[IO.Path]::GetFullPath($env:RELE_TEST_EXE),[StringComparison]::OrdinalIgnoreCase)){throw 'Refusing to remove a foreign task'}",
  "try{$task.Stop(0)}catch{};$folder.DeleteTask($env:RELE_TEST_TASK,0)"
 ].join(';');
 try {
  await mkdir(application,{recursive:true}); await mkdir(data,{recursive:true});
  const marker=path.join(data,'preserve.marker'); await writeFile(marker,'unchanged\n');
  const compile=spawnSync(await findCSharpCompiler(),[
   '/nologo','/target:winexe','/platform:x64','/codepage:65001',
   '/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll','/r:System.Management.dll','/r:Microsoft.CSharp.dll',
   '/out:'+exe,source
  ],{encoding:'utf8',maxBuffer:1024*1024});
  assert.equal(compile.status,0,compile.stderr||'C# compilation failed');
  const install=spawnSync(exe,[
   'install','--quiet','--defer-start','--app-dir',application,'--data-dir',data,'--task-name',taskName,'--port','0'
  ],{encoding:'utf8',env,timeout:15000,maxBuffer:1024*1024});
  assert.equal(install.status,0,install.stderr||install.stdout||'Deferred install failed');
  const inspected=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',inspectScript],{
   encoding:'utf8',env,timeout:10000,maxBuffer:1024*1024
  });
  assert.equal(inspected.status,0,inspected.stderr||'Could not inspect the deferred task');
  assert.deepEqual(JSON.parse(inspected.stdout.trim()),{enabled:false,instances:0});
  const ownerDirectory=path.join(data,'codex-websocket-owners');
  assert.deepEqual((await readdir(data)).sort(),['codex-websocket-owners','preserve.marker']);
  assert.deepEqual((await readdir(ownerDirectory)).sort(),['integration.lock','start.lock']);
  for(const name of ['integration.lock','start.lock']) {
   const info=await lstat(path.join(ownerDirectory,name));
   assert.equal(info.isFile(),true);
   assert.equal(info.size,0);
  }
  assert.equal(await readFile(marker,'utf8'),'unchanged\n');
  await assert.rejects(readFile(path.join(data,'instance.json')),error=>error.code==='ENOENT');
 } finally {
  const cleanup=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',cleanupScript],{
   encoding:'utf8',env,timeout:10000,maxBuffer:1024*1024
  });
  assert.equal(cleanup.status,0,cleanup.stderr||'Could not safely remove the isolated task');
  await rm(root,{recursive:true,force:true});
 }
});

test('Windows canary forwards bounded driver operation from a versioned shared report', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const summaryStart=canary.indexOf("        if ($RunGates -and $result.result -ne 'passed') {");
 const summaryEnd=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',summaryStart);
 assert.ok(summaryStart>=0&&summaryEnd>summaryStart,'isolate the production Windows summary');
 if(process.platform!=='win32') { t.skip('execute the production Windows summary on Windows'); return; }
 const rootDir=await mkdtemp(path.join(tmpdir(),'rele-driver-operation-summary-'));
 const sourceRoot=path.join(rootDir,'published');
 try {
  await mkdir(sourceRoot,{recursive:true});
  const script=[
   '$ErrorActionPreference = "Stop"',
   '$RunGates = $true',
   '$script:CodexVersions = @("0.174.0-alpha.17")',
   '$Phase = "Installer"',
   '$installerReceiptOutcome = "verified"',
   '$sourceRoot = $env:RELE_TEST_SOURCE_ROOT',
   '$result = ConvertFrom-Json -InputObject $env:RELE_TEST_RESULT',
   '$parentStage="installer"; $installerWaitEvidence=$null; $sharedOutcome=$null; $rdp=$null; $rdpStartedAt=$null; $rdpTransport=@{}; $rdpModeBefore=$null; $rdpModeAfter=$null',
   '$profileCleanupFacts=@{}; $retainedSharedFixtures=@(); $installerChildStarted=$true; $installerCleanupConfirmed=$false',
   '$cleanupFailures=@(); $ownerControlFailure=@{available=$false;value=$null}',
   canary.slice(summaryStart,summaryEnd),
  ].join('\n');
  const {spawnSync}=await import('node:child_process');
  const result={phase:'Installer',stage:'shared-0.174.0-alpha.17',result:'failed',selfElevated:false};
  const runSummary=async shared => {
   await writeFile(path.join(sourceRoot,'shared-results-0.174.0-alpha.17.json'),JSON.stringify(shared),'utf8');
   const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    encoding:'utf8',timeout:20000,
    env:{...process.env,RELE_TEST_SOURCE_ROOT:sourceRoot,RELE_TEST_RESULT:JSON.stringify(result)}
   });
   assert.equal(run.status,0,run.stderr);
   const prefix='Windows canary bounded diagnostic: ',output=run.stdout.trim();
   assert.ok(output.startsWith(prefix),output);
   return {output,published:JSON.parse(output.slice(prefix.length))};
  };
  const checks=Object.fromEntries(Array.from({length:9},(_,index)=>['check'+index,true]));
  const shared={
   result:'failed',failureType:'RuntimeError',failureCode:'engine-driver-exited-before-response',
   engineDriverExitCode:17,engineDriverOperation:'wait-running',codexVersion:'0.174.0-alpha.17',
   requestId:'PRIVATE_REQUEST',exception:'PRIVATE_PRIMARY_DETAIL',
   cleanupErrors:[{operation:'engine.close',errorType:'AssertionError',elapsedMs:12,resource:'engine-driver-process',message:'PRIVATE_CLEANUP_DETAIL'}],
   checks
  };
  const {output,published}=await runSummary(shared);
  assert.deepEqual({
   stage:published.stage,parentStage:published.parentStage,childReceiptAvailable:published.childReceiptAvailable,
   childStage:published.childStage,reportAvailable:published.reportAvailable,sharedReportAvailable:published.sharedReportAvailable,
   result:published.result,failureType:published.failureType,failureCode:published.failureCode,
   engineDriverExitCode:published.engineDriverExitCode,engineDriverOperation:published.engineDriverOperation,
   codexVersion:published.codexVersion,checksPassed:published.checksPassed,checksFailed:published.checksFailed,
   cleanupErrors:published.cleanupErrors,
  },{
   stage:'installer',parentStage:'installer',childReceiptAvailable:true,
   childStage:'shared-0.174.0-alpha.17',reportAvailable:true,sharedReportAvailable:true,
   result:'failed',failureType:'RuntimeError',failureCode:'engine-driver-exited-before-response',
   engineDriverExitCode:17,engineDriverOperation:'wait-running',codexVersion:'0.174.0-alpha.17',
   checksPassed:9,checksFailed:0,
   cleanupErrors:[{operation:'engine.close',errorType:'AssertionError',elapsedMs:12,resource:'engine-driver-process',failureCode:null,engineDriverExitCode:null,engineDriverStage:null,failureLocation:null}],
  });
  assert.doesNotMatch(output,/PRIVATE_PRIMARY_DETAIL|PRIVATE_CLEANUP_DETAIL|PRIVATE_REQUEST/u);
  for(const allowedOperation of ['snapshot-process','ingest']) {
   const projected=await runSummary({...shared,engineDriverOperation:allowedOperation});
   assert.equal(projected.published.engineDriverOperation,allowedOperation);
  }
  for(const invalidOperation of ['private-dispatch-operation','WAIT-RUNNING']) {
   const unknown=await runSummary({...shared,engineDriverOperation:invalidOperation});
   assert.equal(unknown.published.engineDriverOperation,'other');
   assert.doesNotMatch(unknown.output,/private-dispatch-operation|WAIT-RUNNING|PRIVATE_PRIMARY_DETAIL|PRIVATE_REQUEST/u);
  }
 } finally { await rm(rootDir,{recursive:true,force:true}); }
});


test('Windows canary summary reads the versioned .171 report and rejects uncorrelated shell readiness', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const summaryStart=canary.indexOf("        if ($RunGates -and $result.result -ne 'passed') {");
 const summaryEnd=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',summaryStart);
 assert.ok(summaryStart>=0&&summaryEnd>summaryStart,'isolate the production parent summary');
 if(process.platform!=='win32') { t.skip('execute the production PowerShell summary block on Windows'); return; }
 const rootDir=await mkdtemp(path.join(tmpdir(),'rele-shared-summary-'));
 try {
  const versionedReport=path.join(rootDir,'shared-results-0.171.0-alpha.13.2.json');
  const common={requestStatus:'starting',approvalCorrelation:'missing',approvalStatus:'unknown',approvalMethod:'unknown',
   approvalAccepted:false,providerCorrelation:'matched',providerActionsTruncated:false};
  const cases=[
   {name:'approval-only',input:{...common,requestCorrelation:'matched',providerActions:[{action:'approval',result:'sent',callId:'PRIVATE_SHELL_CALL'}],
    shellActionSent:true,shellChildReady:true,requestId:'PRIVATE_SHELL_REQUEST'},
    expected:{...common,requestCorrelation:'matched',providerActions:[{action:'approval',result:'sent'}],shellActionSent:false,shellChildReady:false}},
   {name:'duplicate-cancel',input:{...common,requestCorrelation:'ambiguous',requestStatus:'unknown',approvalCorrelation:'ambiguous',
    providerActions:[{action:'shell',result:'sent'}],shellActionSent:true,shellChildReady:true},
    expected:{...common,requestCorrelation:'ambiguous',requestStatus:'unknown',approvalCorrelation:'ambiguous',
     providerActions:[{action:'shell',result:'sent'}],shellActionSent:false,shellChildReady:false}},
   {name:'missing-cancel',input:{...common,requestCorrelation:'missing',requestStatus:'unknown',
    providerActions:[{action:'shell',result:'sent'}],shellActionSent:true,shellChildReady:true},
    expected:{...common,requestCorrelation:'missing',requestStatus:'unknown',
     providerActions:[{action:'shell',result:'sent'}],shellActionSent:false,shellChildReady:false}},
   {name:'valid-shell',input:{...common,requestCorrelation:'matched',providerActions:[{action:'shell',result:'sent'}],
    shellActionSent:true,shellChildReady:true},
    expected:{...common,requestCorrelation:'matched',providerActions:[{action:'shell',result:'sent'}],
     shellActionSent:true,shellChildReady:true}},
   {name:'strict-type-and-enum',input:{requestCorrelation:'MATCHED',requestStatus:17,approvalCorrelation:'MATCHED',
    approvalStatus:{},approvalMethod:'COMMANDEXECUTION',approvalAccepted:'true',providerCorrelation:'MATCHED',
    providerActions:[{action:'SHELL',result:'SENT'}],providerActionsTruncated:'true',shellActionSent:'true',shellChildReady:'true'},
    expected:{requestCorrelation:'unknown',requestStatus:'unknown',approvalCorrelation:'unknown',approvalStatus:'unknown',
     approvalMethod:'unknown',approvalAccepted:false,providerCorrelation:'unknown',
     providerActions:[{action:'other',result:'other'}],providerActionsTruncated:false,shellActionSent:false,shellChildReady:false}},
  ];
  const script=[
   '$ErrorActionPreference = "Stop"',
   '$RunGates = $true',
   '$Phase = "Installer"',
   '$script:CodexVersions = @("0.171.0-alpha.13.2")',
   '$sourceRoot = $env:RELE_TEST_SOURCE_ROOT',
   '$parentStage = "installer"',
   '$installerWaitEvidence = $null',
   '$installerReceiptOutcome = "verified"',
   '$cleanupFailures = @(); $ownerControlFailure = @{available=$false;value=$null}',
   '$result = ConvertFrom-Json -InputObject $env:RELE_TEST_RESULT_JSON',
   canary.slice(summaryStart,summaryEnd)
  ].join('\n');
  const {spawnSync}=await import('node:child_process');
  for(const fixture of cases){
   await writeFile(versionedReport,JSON.stringify({
    result:'failed',codexVersion:'0.171.0-alpha.13.2',
    checks:Object.fromEntries(Array.from({length:9},(_,index)=>['check'+index,true])),
    shellStartEvidence:fixture.input,
   }),'utf8');
   const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    encoding:'utf8',env:{...process.env,RELE_TEST_SOURCE_ROOT:rootDir,
     RELE_TEST_RESULT_JSON:JSON.stringify({phase:'Installer',stage:'shared-0.171.0-alpha.13.2',result:'failed',installerProgress:[]})}
   });
   assert.equal(run.status,0,fixture.name+': '+run.stderr);
   const prefix='Windows canary bounded diagnostic: ',output=run.stdout.trim();
   assert.ok(output.startsWith(prefix),fixture.name+': '+output);
   const published=JSON.parse(output.slice(prefix.length));
   assert.deepEqual({
    stage:published.stage,parentStage:published.parentStage,childReceiptAvailable:published.childReceiptAvailable,
    childStage:published.childStage,reportAvailable:published.reportAvailable,sharedReportAvailable:published.sharedReportAvailable,
    result:published.result,codexVersion:published.codexVersion,checksPassed:published.checksPassed,checksFailed:published.checksFailed,
    shellStartEvidence:published.shellStartEvidence,
   },{
    stage:'installer',parentStage:'installer',childReceiptAvailable:true,childStage:'shared-0.171.0-alpha.13.2',
    reportAvailable:true,sharedReportAvailable:true,result:'failed',codexVersion:'0.171.0-alpha.13.2',checksPassed:9,checksFailed:0,
    shellStartEvidence:fixture.expected,
   },fixture.name);
   assert.doesNotMatch(output,/PRIVATE_SHELL/u);
  }
 } finally { await rm(rootDir,{recursive:true,force:true}); }
});

test('Windows canary forwards only bounded shared startup diagnostics', async t=>{
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 assert.ok(canary.includes(". (Join-Path $PSScriptRoot 'shared-engine-diagnostics.ps1')"),
  'load the testable allowlist used by the Windows summary wrapper');
 assert.match(canary,/\$summary\.engineDriverDiagnostics\s*=\s*@\(Get-SafeEngineDriverDiagnostics -Diagnostics \$sharedDiagnostic\.engineDriverDiagnostics\)/u,
  'forward only sanitized EngineDriver startup diagnostics from the bounded report');
 const helper=await readFile(new URL('../scripts/windows/shared-engine-diagnostics.ps1',import.meta.url),'utf8');
 for(const field of ['codex-connect-error','windows-desktop-candidates','SharedCodexError','shared-cli-unavailable','desktop-install','candidate-resolution-failed','discovered','unsupported-version','version-unconfirmed','windows-owner-status','windows-owner-readiness','windows-owner-executable','command-failed','listener-not-ready',
  'timeout','output-limit','spawn-error','nonzero-exit','exit-unconfirmed','invalid-output','unsupported-version','path-resolution-error','path-mismatch',
  'windows-desktop-selection','candidate-resolution-start'])
  assert.ok(helper.includes(field),`the wrapper allowlist must retain ${field}`);
 assert.doesNotMatch(helper,/\.message|\.path|stderrTail|exception/u,'the wrapper must not read raw exception or path fields');
 if(process.platform!=='win32') { t.skip('PowerShell behavior is exercised by the Windows unit job'); return; }
 const {spawnSync}=await import('node:child_process');
 const rows=[
  {kind:'codex-connect-error',errorClass:'SharedCodexError',errorCode:'shared-cli-unavailable',message:'private failure',path:'private/path'},
  {kind:'windows-desktop-candidates',candidates:[
   {source:'desktop-install',version:'0.166.0-alpha.6',result:'candidate-resolution-failed',message:'private failure',path:'private/path'},
   {source:'private-host',version:'0.1.2',result:'private result'},
   {source:'path',version:'private/path',result:'shared-cli-unavailable'},
  ],discovered:[
   {source:'desktop-install',version:'9.0.0',result:'unsupported-version',path:'private/path',processId:12345,message:'private failure'},
   {source:'standard',result:'version-unconfirmed',executable:'private/path'},
   {source:'private-host',version:'0.1.2',result:'private result'},
  ],discoveryTruncated:true,message:'private failure'},
  {kind:'windows-owner-status',outcome:'command-failed',message:'private failure'},
  {kind:'windows-owner-readiness',outcome:'listener-not-ready',path:'private/path'},
  {kind:'windows-owner-executable',outcome:'timeout',message:'private failure',path:'private/path'},
 ];
 const input=JSON.stringify(rows);
 const helperPath=path.resolve(import.meta.dirname,'../scripts/windows/shared-engine-diagnostics.ps1').replace(/'/gu,"''");
 const script=`. '${helperPath}'\n$rows = ConvertFrom-Json -InputObject '${input}'\nGet-SafeEngineDriverDiagnostics -Diagnostics $rows | ConvertTo-Json -Compress -Depth 5`;
 const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 const output=JSON.parse(result.stdout.trim());
 assert.deepEqual(output,[
  {kind:'windows-desktop-candidates',candidates:[
   {source:'desktop-install',version:'0.166.0-alpha.6',result:'candidate-resolution-failed'},
   {source:'path',result:'shared-cli-unavailable'},
  ],discovered:[
   {source:'desktop-install',version:'9.0.0',result:'unsupported-version'},
   {source:'standard',result:'version-unconfirmed'},
  ],discoveryTruncated:true},
  {kind:'windows-owner-status',outcome:'command-failed'},
  {kind:'windows-owner-readiness',outcome:'listener-not-ready'},
  {kind:'windows-owner-executable',outcome:'timeout'},
 ]);
 assert.doesNotMatch(result.stdout,/private|message|stderrTail|exception|12345/u);
 const ownerRows=JSON.stringify([
  {kind:'windows-native-start',phase:'private',reason:'uncertain'},
  {kind:'windows-native-start',phase:'receipt-wait',reason:'uncertain',message:'private failure',path:'private/path'},
  {kind:'windows-owner-start',outcome:'invalid-receipt',message:'private failure',path:'private/path'},
  {kind:'windows-owner-executable',outcome:'exit-unconfirmed',message:'private failure',path:'private/path'},
  {kind:'windows-owner-executable',outcome:'unsupported-version',message:'private failure',path:'private/path'},
 ]);
 const ownerScript=`. '${helperPath}'\n$rows = ConvertFrom-Json -InputObject '${ownerRows}'\nGet-SafeEngineDriverDiagnostics -Diagnostics $rows | ConvertTo-Json -Compress -Depth 5`;
 const ownerResult=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ownerScript],{encoding:'utf8'});
 assert.equal(ownerResult.status,0,ownerResult.stderr);
 assert.deepEqual(JSON.parse(ownerResult.stdout.trim()),[
  {kind:'windows-native-start',phase:'receipt-wait',reason:'uncertain'},
  {kind:'windows-owner-start',outcome:'invalid-receipt'},
  {kind:'windows-owner-executable',outcome:'exit-unconfirmed'},
  {kind:'windows-owner-executable',outcome:'unsupported-version'},
 ]);
 assert.doesNotMatch(ownerResult.stdout,/private|message|stderrTail|exception/u);
 const selectionInput=JSON.stringify([
  {kind:'windows-desktop-selection',outcome:'candidate-resolution-start',message:'private failure',path:'PRIVATE_PATH'},
  {kind:'windows-desktop-selection',outcome:'candidate-resolution-failed',message:'private failure',path:'PRIVATE_PATH'},
 ]);
 const selectionScript=`. '${helperPath}'\n$rows = ConvertFrom-Json -InputObject '${selectionInput}'\nGet-SafeEngineDriverDiagnostics -Diagnostics $rows | ConvertTo-Json -Compress -Depth 5`;
 const selectionResult=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',selectionScript],{encoding:'utf8'});
 assert.equal(selectionResult.status,0,selectionResult.stderr);
 assert.deepEqual(JSON.parse(selectionResult.stdout.trim()),{kind:'windows-desktop-selection',outcome:'candidate-resolution-start'});
 assert.doesNotMatch(selectionResult.stdout,/private|message|PRIVATE_PATH/u);
 const connectInput=JSON.stringify([{kind:'codex-connect-error',errorClass:'SharedCodexError',errorCode:'shared-cli-unavailable',message:'private failure',path:'private/path'}]);
 const connectScript=`. '${helperPath}'\n$rows = ConvertFrom-Json -InputObject '${connectInput}'\nGet-SafeEngineDriverDiagnostics -Diagnostics $rows | ConvertTo-Json -Compress -Depth 5`;
 const connectResult=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',connectScript],{encoding:'utf8'});
 assert.equal(connectResult.status,0,connectResult.stderr);
 assert.deepEqual(JSON.parse(connectResult.stdout.trim()),{kind:'codex-connect-error',errorClass:'SharedCodexError',errorCode:'shared-cli-unavailable'});
 assert.doesNotMatch(connectResult.stdout,/private|message|stderrTail|exception/u);
  const unknownInput=JSON.stringify([
   {kind:'windows-owner-start',outcome:'private-outcome',path:'private/path'},
   {kind:'windows-owner-status',outcome:'private-outcome',message:'private failure'},
   {kind:'windows-owner-executable',outcome:'private-outcome',path:'private/path'},
   {kind:'windows-desktop-selection',outcome:'candidate-resolution-failed',path:'PRIVATE_PATH'},
  ]);
  const unknownScript=`. '${helperPath}'\n$rows = ConvertFrom-Json -InputObject '${unknownInput}'\nGet-SafeEngineDriverDiagnostics -Diagnostics $rows | ConvertTo-Json -Compress -Depth 5`;
  const unknownResult=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',unknownScript],{encoding:'utf8'});
  assert.equal(unknownResult.status,0,unknownResult.stderr);
  assert.equal(unknownResult.stdout.trim(),'');
});
test('Windows installer parent summary separates wait, receipt, postflight, and smoke', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const summaryStart=canary.indexOf("        if ($RunGates -and $result.result -ne 'passed') {");
 const summaryEnd=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',summaryStart);
 assert.ok(summaryStart>=0&&summaryEnd>summaryStart,'isolate the production Windows summary block');
 if(process.platform!=='win32') { t.skip('execute the production installer summary on Windows'); return; }
 const rootDir=await mkdtemp(path.join(tmpdir(),'rele-installer-outcomes-'));
 const fixtureRoot=path.join(rootDir,'fixture'),sourceRoot=path.join(rootDir,'published');
 try {
  await mkdir(sourceRoot,{recursive:true});
  await writeFile(path.join(sourceRoot,'shared-results-actual-desktop.json'),JSON.stringify({
   result:'passed',codexVersion:'0.174.0-alpha.17',checks:{native:true}
  }),'utf8');
  await writeFile(path.join(sourceRoot,'installer-failure-results.json'),JSON.stringify({
   platform:'windows',result:'failed',failureType:'timeout',error:'PRIVATE_INSTALLER_ERROR'
  }),'utf8');
  const cases=[
   {wait:'deadline-expired',receipt:'not-checked',postflight:'not-reached',available:false,retained:true},
   {wait:'process-exited',receipt:'missing',postflight:'not-reached',available:false,retained:false},
   {wait:'process-exited',receipt:'invalid',postflight:'not-reached',available:false,retained:false},
   {wait:'process-exited',receipt:'invalid',postflight:'not-reached',available:false,retained:false,hasPhase:false},
   {wait:'process-exited',receipt:'verified',postflight:'passed',available:true,retained:false},
   {wait:'process-exited',receipt:'verified',postflight:'unconfirmed',available:true,retained:true},
   {wait:'process-exited',receipt:'verified',postflight:'failed',available:true,retained:false,cleanupFailure:true},
   {wait:'process-exited',receipt:'unexpected-private-value',postflight:'not-reached',available:false,retained:false},
  ];
  const boundedSummary=canary.slice(summaryStart,summaryEnd);
  for(const scenario of cases) {
   const childResult=scenario.hasPhase === false
    ? "$result = [pscustomobject]@{ stage = 'installer'; result = 'failed'; selfElevated = $false; error = 'PRIVATE_CHILD_FAILURE' }"
    : "$result = [pscustomobject]@{ phase = 'Installer'; stage = 'installer'; result = 'failed'; selfElevated = $false }";
   const script=[
    '$ErrorActionPreference = "Stop"',
    '$RunGates = $true',
    '$Phase = "Installer"',
    '$FixtureRoot = $env:RELE_TEST_FIXTURE_ROOT',
    '$sourceRoot = $env:RELE_TEST_SOURCE_ROOT',
    '$installerProgress = @("RELE_CI_STAGE=installer-same-version-upgrade-start")',
    '$installerWaitEvidence = @{ outcome = $env:RELE_TEST_WAIT; installerReserveApplied = $false; remainingMs = 12345 }',
    '$installerReceiptOutcome = $env:RELE_TEST_RECEIPT',
    '$installerCleanupConfirmed = $false',
    '$parentStage="installer"; $sharedOutcome=$null; $rdp=$null; $rdpStartedAt=$null; $rdpTransport=@{}; $rdpModeBefore=$null; $rdpModeAfter=$null',
    '$profileCleanupFacts=@{}; $retainedSharedFixtures=@(); if ($env:RELE_TEST_RETAINED -eq "true") { $retainedSharedFixtures=@("PRIVATE_FIXTURE_PATH") }; $installerChildStarted=$true',
    '$cleanupFailures=@(); if ($env:RELE_TEST_CLEANUP_FAILURE -eq "true") { $cleanupFailures+=@{step="profile";errorType="Error";hresult="0x80004005";elapsedMs=1} }; $ownerControlFailure=@{available=$false;value=$null}',
    childResult,
    boundedSummary
   ].join('\n');
   const {spawnSync}=await import('node:child_process');
   const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    encoding:'utf8',env:{...process.env,RELE_TEST_FIXTURE_ROOT:fixtureRoot,RELE_TEST_SOURCE_ROOT:sourceRoot,
     RELE_TEST_WAIT:scenario.wait,RELE_TEST_RECEIPT:scenario.receipt,
     RELE_TEST_RETAINED:String(scenario.retained),RELE_TEST_CLEANUP_FAILURE:String(Boolean(scenario.cleanupFailure))}
   });
   assert.equal(run.status,0,'the production summary block must finish');
   const prefix='Windows canary bounded diagnostic: ',output=run.stdout.trim();
   assert.ok(output.startsWith(prefix),'the production summary marker must be present');
   const summary=JSON.parse(output.slice(prefix.length));
   assert.deepEqual({
    sharedResult:summary.result,canaryOutcome:summary.installerCanaryOutcome,
    wait:summary.installerWaitOutcome,receipt:summary.installerReceiptOutcome,
    receiptAvailable:summary.childReceiptAvailable,postflight:summary.installerParentPostflightOutcome,
    smoke:summary.installerSmoke,
   },{
    sharedResult:scenario.hasPhase === false ? undefined : 'passed',canaryOutcome:'failed',wait:scenario.wait,
    receipt:scenario.receipt === 'unexpected-private-value' ? 'unknown' : scenario.receipt,
    receiptAvailable:scenario.available,postflight:scenario.postflight,
    smoke:{reportAvailable:true,outcome:'failed',failureType:'timeout'},
   });
   assert.doesNotMatch(output,/PRIVATE_INSTALLER_ERROR|PRIVATE_FIXTURE_PATH|PRIVATE_CHILD_FAILURE|unexpected-private-value/u);
  }
 } finally { await rm(rootDir,{recursive:true,force:true}); }
});

test('Windows installer receipt validation requires exact string identity', async t => {
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const receiptStart=canary.indexOf('function Read-InstallerPhaseReceipt(');
 const receiptEnd=canary.indexOf('\nfunction ',receiptStart+1);
 assert.ok(receiptStart>=0&&receiptEnd>receiptStart,'isolate the production installer receipt validator');
 assert.match(canary,/Read-InstallerPhaseReceipt -Path \$resultPath -Nonce \$Nonce -Sid \$sid/u,
  'the parent must use the validator before accepting the installer receipt');
 if(process.platform!=='win32') { t.skip('execute the production receipt validator on Windows'); return; }
 const rootDir=await mkdtemp(path.join(tmpdir(),'rele-installer-receipt-'));
 try {
  await writeFile(path.join(rootDir,'invalid.json'),'{','utf8');
  await writeFile(path.join(rootDir,'wrong-nonce.json'),JSON.stringify({
   nonce:'private_expected_nonce',sid:'PRIVATE_EXPECTED_SID',phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'wrong-sid.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:'private_expected_sid',phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'wrong-phase.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:'PRIVATE_EXPECTED_SID',phase:'installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'missing-nonce.json'),JSON.stringify({
   sid:'PRIVATE_EXPECTED_SID',phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'missing-sid.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'missing-phase.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:'PRIVATE_EXPECTED_SID',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'nonstr-nonce.json'),JSON.stringify({
   nonce:123,sid:'PRIVATE_EXPECTED_SID',phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'nonstr-sid.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:123,phase:'Installer',result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'nonstr-phase.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:'PRIVATE_EXPECTED_SID',phase:true,result:'passed'
  }),'utf8');
  await writeFile(path.join(rootDir,'verified.json'),JSON.stringify({
   nonce:'PRIVATE_EXPECTED_NONCE',sid:'PRIVATE_EXPECTED_SID',phase:'Installer',result:'passed',stage:'complete'
  }),'utf8');
  const reader=canary.slice(receiptStart,receiptEnd);
  const script=[
   '$ErrorActionPreference = "Stop"',
   reader,
   '$root = $env:RELE_TEST_RECEIPT_ROOT',
   'function Get-Outcome([string]$Name,[string]$Nonce,[string]$Sid) {',
   ' try { return (Read-InstallerPhaseReceipt -Path (Join-Path $root $Name) -Nonce $Nonce -Sid $Sid).outcome } catch { return "threw" }',
   '}',
   '$outcomes = @(',
   " (Get-Outcome 'missing.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'invalid.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'wrong-nonce.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'wrong-sid.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'wrong-phase.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'missing-nonce.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'missing-sid.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'missing-phase.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'nonstr-nonce.json' '123' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'nonstr-sid.json' 'PRIVATE_EXPECTED_NONCE' '123'),",
   " (Get-Outcome 'nonstr-phase.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID'),",
   " (Get-Outcome 'verified.json' 'PRIVATE_EXPECTED_NONCE' 'PRIVATE_EXPECTED_SID')",
   ')',
   'ConvertTo-Json -InputObject $outcomes -Compress'
  ].join('\n');
  const {spawnSync}=await import('node:child_process');
  const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
   encoding:'utf8',env:{...process.env,RELE_TEST_RECEIPT_ROOT:rootDir}
  });
  assert.equal(run.status,0,'receipt fixture command should complete without printing receipt data');
  let outcomes;
  try { outcomes=JSON.parse(run.stdout.trim()); } catch { assert.fail('receipt fixture command must return bounded outcomes'); }
  const expected=['missing','invalid','invalid','invalid','invalid','invalid','invalid','invalid','invalid','invalid','invalid','verified'];
  assert.ok(Array.isArray(outcomes)&&JSON.stringify(outcomes)===JSON.stringify(expected),
   'receipt identity cases must return only the expected bounded outcomes');
  assert.ok(!/PRIVATE_|S-1-|nonce|sid|phase|installer|complete|stage/u.test(run.stdout+run.stderr),
   'receipt contents and identity fields must not be printed');
 } finally { await rm(rootDir,{recursive:true,force:true}); }
});

test('Windows canary timeout reports bounded native RPC and driver stages', async()=>{
 const harness=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const evidenceStart=harness.indexOf('    async def held_request_evidence(');
 const evidenceEnd=harness.indexOf('\n    async def wait_records',evidenceStart);
 const summaryStart=canary.indexOf('$summary = [ordered]@{ stage =');
 const summaryEnd=canary.indexOf("Write-Output ('Windows canary bounded diagnostic:",summaryStart);
 assert.ok(evidenceStart>=0&&evidenceEnd>evidenceStart&&summaryStart>=0&&summaryEnd>summaryStart,'Windows timeout path must collect and emit bounded diagnostics');
 const evidence=harness.slice(evidenceStart,evidenceEnd),summary=canary.slice(summaryStart,summaryEnd);
 assert.match(evidence,/evidence\['rpcTrace'\] = engine_snapshot\.get\('rpcTrace', \[\]\)\[-16:\]/u,'capture the latest native RPC stages');
 assert.match(summary,/\$summary\.rpcTrace = @\(\$evidence\.rpcTrace \| Select-Object -Last 16\)/u,'print only the latest bounded RPC trace');
 assert.match(summary,/\$summary\.driverOperations = @\(\$evidence\.driverOperations \| Select-Object -Last 16\)/u,'print only the latest bounded driver operation stages');
 assert.match(summary,/\$summary\.engineRequestDetails = @\(\$evidence\.engineRequests \| Select-Object -Last 8 \| ForEach-Object \{[\s\S]*?event = [\s\S]*?status = [\s\S]*?\n\s+\}\s*\n\s+\}\)/u,'identify the timed-out synthetic request without its opaque IDs');
 assert.match(summary,/\$summary\.engineProtocolEvents = @\(\$evidence\.engineProtocolEvents \| Select-Object kind, method \| Select-Object -Last 24\)/u,'print only safe protocol method names');
 assert.match(summary,/\$summary\.reconciliationStages = @\(\$evidence\.reconciliationStageTrace \| Select-Object operation, phase, @\{ Name = 'elapsedMs'; Expression = \{/u,'project only reconciliation stage metadata and sanitize elapsed time');
 assert.match(summary,/resultState, errorType \| Select-Object -Last 32\)/u,'print only the latest bounded reconciliation stage metadata');
 assert.match(summary,/Expression = \{ if \(\(\$_.elapsedMs -is \[int\] -or \$_.elapsedMs -is \[long\]\) -and \[long\]\$_.elapsedMs -ge 0 -and \[long\]\$_.elapsedMs -le 10200000\) \{ \[long\]\$_.elapsedMs \} else \{ \$null \} \}/u,'omit invalid durations and durations beyond the 170-minute Windows gate bound');
 assert.doesNotMatch(summary,/payload|\.input\b|\.text\b|stdout\.log|stderr\.log/u,'timeout diagnostics must exclude request content and raw logs');
});
test('shared-gate failures expose only a bounded probe function and line', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const start=canary.indexOf('$summary = [ordered]@{ stage =');
 const end=canary.indexOf("Write-Output ('Windows canary bounded diagnostic:",start);
 const summary=canary.slice(start,end);
 assert.match(probe,/def safe_failure_location\(error\):/u,'capture the last source frame from the shared probe');
 assert.match(probe,/failure_location = safe_failure_location\(error\)[\s\S]{0,120}report\['failureLocation'\] = failure_location/u,'retain the bounded location in the local failure report');
 assert.ok(start>=0&&end>start,'Windows canary must emit a bounded shared-gate diagnostic');
 assert.match(summary,/failureLocation[\s\S]*function[\s\S]*line/u,'forward only the probe function and line');
 assert.doesNotMatch(summary,/traceback|\.Exception|\.Message|\.Path/u,'do not forward raw traceback, error text or paths');
});
test('shared fixture cleanup identifies the timed out operation without raw error text', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const start=probe.indexOf('cleanup_errors = []',probe.indexOf('async def scenario(order):'));
 const end=probe.indexOf('\n\n    try:\n        if args.desktop_bundle:',start);
 assert.ok(start>=0 && end>start,'capture cleanup failures in the isolated scenario');
 const cleanup=probe.slice(start,end);
 assert.match(cleanup,/\('engine\.close', engine\).*\('observer\.close', observer\).*\('peer\.close', peer\)/su,
  'label each independently closed fixture client');
 assert.match(cleanup,/await record_cleanup_error\(cleanup_errors, operation, resource, client\.close/u,'record close failures without raw exception text');
 assert.match(cleanup,/await record_cleanup_error\(cleanup_errors, 'native\.stop'/u,'distinguish native stop from client close');
 assert.match(cleanup,/owner_pid=locals\(\)\.get\('pid'\)/u,'include the observed native owner PID when known');
 assert.doesNotMatch(cleanup,/repr\(error\)|str\(error\)/u,'do not print raw exception details');
 assert.match(cleanup,/cleanup_failure_message\(primary_error, cleanup_errors\)/u,'keep cleanup diagnostics separate from the primary failure');
 assert.match(probe,/print\(json\.dumps\(public_console_report\(report\),/u,'print only the allowlisted public report');
 assert.doesNotMatch(probe,/print\(json\.dumps\(report,/u,'never print the local report directly');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 assert.doesNotMatch(canary,/Get-Content -LiteralPath \(Join-Path \$FixtureRoot \$log\) -Tail 30 \| Write-Output|Get-Content -LiteralPath \$resultPath -Raw \| Write-Output/u,
  'do not echo raw standard-user logs or the complete private result to Actions');
 assert.doesNotMatch(canary,/throw \$evidence\.error|^\s+throw\s*$/mu,'surface a bounded failure instead of raw exception text');
});
test('Windows canary summary exposes bounded cleanup failure categories', async()=>{
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const start=canary.indexOf('$summary = [ordered]@{ stage =');
 const end=canary.indexOf("Write-Output ('Windows canary bounded diagnostic:",start);
 const summary=canary.slice(start,end);
 assert.ok(start>=0&&end>start,'Windows canary must emit a bounded timeout summary');
 assert.match(summary,/\$summary\.canaryCleanupErrors\s*=\s*@\(\$result\.cleanupErrors\s*\|\s*Select-Object -Last 8/u,
  'report the parent canary cleanup failures that decide the gate result');
 assert.match(summary,/\$summary\.cleanupErrors\s*=\s*@\(\$sharedDiagnostic\.cleanupErrors\s*\|\s*Select-Object -Last 8/u,
  'preserve the existing nested shared-probe cleanup field');
 assert.match(summary,/step = if \(\$_\.step -in @\('retained-shared-report'.*'fixture'\)\) \{ \[string\]\$_.step \}/u,
  'allow only known parent cleanup step names');
 assert.match(summary,/errorType = if \(\[string\]\$_.errorType -match '\^\[A-Za-z\]\{1,48\}\$'/u,
  'allow only short parent cleanup exception type names');
 assert.match(summary,/hresult = if \(\[string\]\$_.hresult -match '\^0x\[0-9A-Fa-f\]\{8\}\$'/u,
  'forward only a formatted HRESULT');
 assert.match(summary,/elapsedMs = if \(\$_.elapsedMs -is \[int\] -or \$_.elapsedMs -is \[long\]\) \{ \[Math\]::Max\(0, \[Math\]::Min\(600000/u,
  'bound parent cleanup elapsed times before logging');
 assert.match(summary,/operation = if \(\$_.operation -in @\('engine\.close', 'observer\.close', 'peer\.close', 'native\.stop'\)\)/u,
  'allow only known cleanup operations');
 assert.match(summary,/errorType = if \(\[string\]\$_.errorType -match '\^\[A-Za-z\]\{1,48\}\$'/u,'allow only short exception type names');
 assert.match(summary,/elapsedMs = if \(\$_.elapsedMs -is \[int\] -or \$_.elapsedMs -is \[long\]\) \{ \[Math\]::Max\(0, \[Math\]::Min\(600000/u,
  'bound elapsed times before logging');
 assert.match(summary,/resource = if \(\$_.resource -in @\('engine-driver-process', 'desktop-shim-process', 'direct-websocket', 'native-owner', 'native-daemon'\)\)/u,
  'allow only known resource categories');
 assert.match(summary,/failureCode = if \(\$_.failureCode -in @\('native-background-terminals-not-empty', 'native-cancellation-queue-not-empty', 'engine-driver-exited-before-response'\)\) \{ \[string\]\$_.failureCode \} elseif \(\$_.failureCode\) \{ 'other' \} else \{ \$null \}/u,
  'forward only known cleanup failure codes');
 assert.match(summary,/engineDriverExitCode = if \(\$_.engineDriverExitCode -is \[int\] -or \$_.engineDriverExitCode -is \[long\]\) \{ \[Math\]::Max\(-2147483648, \[Math\]::Min\(4294967295, \[long\]\$_.engineDriverExitCode\)\) \}/u,
  'forward only bounded numeric cleanup exit codes');
 assert.match(summary,/engineDriverStage = if \(\$_.engineDriverStage -in @\('codex-connect'.*'windows-socket-verification', 'engine-close-request', 'engine-close-ack', 'engine-close-process-exit'\)\) \{ \[string\]\$_.engineDriverStage \}/u,
  'forward only allowlisted cleanup startup stages');
 assert.doesNotMatch(summary,/\.Message|\.Exception|retainedFixture|\.Path|processPid|ownerPid/u,'do not print raw errors, runner paths, or process identifiers');
});
test('Windows native start failure summary keeps only bounded operation, exit and child category', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const nativeStart=probe.indexOf('    async def native(env, operation):');
 const nativeEnd=probe.indexOf('    def remember_windows_native(',nativeStart);
 assert.ok(nativeStart>=0&&nativeEnd>nativeStart,'all native operations share one implementation');
 const native=probe.slice(nativeStart,nativeEnd);
 assert.match(native,/if process\.returncode != 0:\s+report\['nativeStartFailure'\] = safe_native_start_failure\(operation, process\.returncode, output\)\s+assert process\.returncode == 0/u,
  'capture only failed Windows native starts before the existing assertion');
 const operations=[...probe.matchAll(/await native\(env, '(start|restart|stop)'\)/gu)].map(([,operation])=>operation);
 assert.deepEqual(operations.filter(operation=>operation==='start'||operation==='restart'),['start','start','start','start','restart'],
  'cover every real native start/restart caller through the shared implementation');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const start=canary.indexOf('$summary = [ordered]@{ stage =');
 const end=canary.indexOf("Write-Output ('Windows canary bounded diagnostic:",start);
 const summary=canary.slice(start,end);
 assert.match(summary,/Get-SafeNativeStartFailure -Diagnostic \$sharedDiagnostic\.nativeStartFailure/u);
 const helper=await readFile(new URL('../scripts/windows/shared-engine-diagnostics.ps1',import.meta.url),'utf8');
 assert.match(helper,/function Get-SafeNativeStartFailure/u);
 assert.doesNotMatch(summary,/\.Message|\.Exception|stdout|stderr|\.Path/u);
 if(process.platform==='win32') {
  const helperPath=fileURLToPath(new URL('../scripts/windows/shared-engine-diagnostics.ps1',import.meta.url)).replace(/'/gu,"''");
  const input=JSON.stringify({operation:'restart',exitCode:23,status:'refused',reasonCode:'clients-open',message:'private child detail',path:'C:\\\\private'});
  const script = "$ErrorActionPreference='Stop'\n. '" + helperPath + "'\n$diagnostic = ConvertFrom-Json -InputObject '" + input.replace(/'/gu,"''") + "'\nGet-SafeNativeStartFailure -Diagnostic $diagnostic | ConvertTo-Json -Compress";
  const actual=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8'}).trim();
  assert.deepEqual(JSON.parse(actual),{operation:'restart',exitCode:23,status:'refused',reasonCode:'clients-open'});
  assert.doesNotMatch(actual,/private|message|path/u);
 }
});
test('Windows canary forwards only allowlisted native failure codes', async()=>{
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const start=canary.indexOf('$summary = [ordered]@{ stage =');
 const end=canary.indexOf("Write-Output ('Windows canary bounded diagnostic:",start);
 const summary=canary.slice(start,end);
 assert.match(summary,/if \(\$sharedDiagnostic\.failureCode\) \{ \$summary\.failureCode = if \(\[string\]\$sharedDiagnostic\.failureCode -in @\('native-background-terminals-not-empty', 'native-cancellation-queue-not-empty', 'engine-driver-exited-before-response'\)\) \{ \[string\]\$sharedDiagnostic\.failureCode \} else \{ 'other' \} \}/u,
  'copy only the exact non-sensitive native failure code allowlist');
 assert.match(summary,/engineDriverExitCode -is \[int\] -or \$sharedDiagnostic\.engineDriverExitCode -is \[long\].*\$summary\.engineDriverExitCode = \[long\]\$sharedDiagnostic\.engineDriverExitCode/u,
  'forward only a bounded numeric driver exit code');
 assert.doesNotMatch(summary,/\.exception|\.Message|\.Exception/u,'never include raw exception content');
});
test('browser setup installs the pinned Playwright browser without apt dependencies', async()=>{
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 assert.ok(workflow.includes('- run: npx playwright install chromium\n        id: browser_install'));
 assert.ok(!workflow.includes('npx playwright install --with-deps'));
});
test('shared protocol gate only allows unlisted versions for the exact measured Desktop backend', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 assert.ok(probe.includes("parser.add_argument('--expected-version', required=True)"));
 assert.ok(probe.includes('if args.expected_version not in VERSIONS and not args.desktop_bundle:'));
 assert.ok(probe.includes("evidence.get('backendVersion') != args.expected_version"));
});
test('Windows shared protocol fixture keeps CODEX_HOME outside RUNNER_TEMP', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 assert.ok(/fixture_parent\s*=\s*os\.environ\.get\('USERPROFILE'\)\s+if os\.name == 'nt'\s+else os\.environ\.get\('RUNNER_TEMP'\)/u.test(probe));
 assert.ok(/tempfile\.mkdtemp\(prefix='rs-', dir=fixture_parent\)/u.test(probe));
});
test('Windows native process proof reuses hashes for matching expected image paths',async()=>{
 const source=await readFile(new URL('../src/server/codex-native-generation.ts',import.meta.url),'utf8');
 assert.match(source,/function MatchesExpectedImage\(\$actualPath,\$expectedPath,\$actualHash\)/u);
 assert.match(source,/GetFullPath\(\$actualPath\) -ieq \[IO\.Path\]::GetFullPath\(\$expectedPath\)/u);
 assert.ok(source.includes('MatchesExpectedImage $exe $expectedExecutable $hash'));
 assert.ok(source.includes('MatchesExpectedImage $helper.MainModule.FileName $p.helperExecutable $helperHash'));
});
test('Windows native proof failure details use only the existing bounded CI diagnostic flag',async()=>{
 const source=await readFile(new URL('../src/server/codex.ts',import.meta.url),'utf8');
 assert.match(source,/process\.env\.RELE_CI_SHARED_DIAGNOSTICS\s*===\s*'1'/u);
 assert.match(source,/onProofFailure/u);
 assert.match(source,/event:\s*'codex-native-proof-failure'/u);
});
test('the current signed Desktop backend is covered by every supported Codex probe', async()=>{
 const version='0.180.0-alpha.5.1';
 for(const file of ['../scripts/protocol-probe.py','../scripts/managed-protocol-probe.py','../scripts/shared-protocol-probe.py','../scripts/windows/ci-standard-user-canary.ps1']) {
  const source=await readFile(new URL(file,import.meta.url),'utf8');
  assert.ok(source.includes(version),`${file} must test the current signed Desktop backend`);
 }
});
test('supported Codex versions stay aligned across the Windows canary projections',async()=>{
 const runtime=await readFile(new URL('../src/shared/codex-runtime.ts',import.meta.url),'utf8');
 const primary=runtime.match(/export const SUPPORTED_CODEX_VERSION = '([^']+)'/u)?.[1];
 const entries=runtime.match(/SUPPORTED_CODEX_VERSIONS: readonly string\[\] = \[SUPPORTED_CODEX_VERSION, ([^\]]+)\]/u)?.[1];
 assert.ok(primary&&entries,'read the exact supported version policy');
 const versions=[primary,...Array.from(entries.matchAll(/'([^']+)'/gu),match=>match[1])];
 const listed=text=>Array.from(text.matchAll(/'([^']+)'/gu),match=>match[1]);
 for(const [file,pattern] of [
  ['../scripts/protocol-probe.py',/parser\.add_argument\('--expected-version'[\s\S]*?choices=(\[[^\]]+\])/u],
  ['../scripts/managed-protocol-probe.py',/parser\.add_argument\('--expected-version'[\s\S]*?choices=(\[[^\]]+\])/u],
  ['../scripts/shared-protocol-probe.py',/^VERSIONS = (\[[^\]]+\])/mu],
 ]) {
  const source=await readFile(new URL(file,import.meta.url),'utf8');
  const values=source.match(pattern)?.[1];
  assert.ok(values,`${file} must declare an exact version list`);
  assert.deepEqual(listed(values),versions,`${file} must match the supported version policy`);
 }
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const canonical=canary.match(/^\$script:CodexVersions = @\(([^)]*)\)$/mu)?.[1];
 assert.ok(canonical,'use one canonical Windows canary version list');
 assert.deepEqual(listed(canonical),versions,'the Windows canary must match the supported version policy');
 assert.match(canary,/\$versions = \$script:CodexVersions/u,'gate selection must use the canonical list');
 assert.match(canary,/\$marker\.prefixes = @\(\$script:CodexVersions \| ForEach-Object \{ Join-Path \$env:RUNNER_TEMP \('codex-probe-' \+ \$_\) \}\)/u,'ACL-provisioned native prefixes must project the canonical list');
 assert.match(canary,/\$script:SharedReportNames = @\(\$script:CodexVersions \| ForEach-Object \{ 'shared-results-' \+ \$_ \+ '\.json' \}\) \+ @\('shared-results-actual-desktop\.json'\)/u,'report forwarding must project the canonical list');
 assert.equal((canary.match(/foreach \(\$name in \$script:SharedReportNames\)/gu)??[]).length,1);
 assert.match(canary,/\$installerReports = @\('installer-results\.json', 'installer-failure-results\.json', 'installer-native-cleanup-results\.json'\)/u);
 assert.match(canary,/foreach \(\$name in \(\$installerReports \+ \$script:SharedReportNames\)\)/u,'cleanup must forward every supported-version report');
});
test('signed Desktop fixture defines complete inert MCP transports for its enable overrides', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const start=probe.indexOf("scenario_config += f'''");
 assert.notEqual(start,-1,'Desktop fixture must add isolated MCP definitions');
 const fixture=probe.slice(start,probe.indexOf("\n        (home / 'config.toml')",start));
 assert.ok(fixture.includes('[mcp_servers.codex_app]'));
 assert.ok(fixture.includes('[mcp_servers.code-review]'));
 assert.equal((fixture.match(/command=/gu)??[]).length,2);
 assert.equal((fixture.match(/enabled=false/gu)??[]).length,2);
 assert.ok(fixture.includes('disabled-mcp-fixture'));
});
test('actual Desktop CI provisions the verified MSIX before standard-user discovery', async()=>{
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const provision=workflow.indexOf('name: Provision the signed Desktop package for disposable users');
 const standardUser=workflow.indexOf('name: Verify Windows installer and native shared gates as a standard user');
 const discover=canary.indexOf('shared-actual-desktop');
 assert.ok(provision>=0 && provision<standardUser,'provision the signed package before the standard-user profile is created');
 const standardUserStep=workflow.slice(standardUser,workflow.indexOf('\n      - name:',standardUser+1));
 assert.match(standardUserStep,/RELE_CI_SHARED_DIAGNOSTICS:\s*['"]?1/u,'enable bounded discovery diagnostics only for the Windows standard-user gate');
 const provisioningStep=workflow.slice(provision,standardUser);
 assert.match(provisioningStep,/Get-AuthenticodeSignature/u,'verify the package signature before provisioning');
 assert.match(provisioningStep,/Get-FileHash .*SHA256/u,'bind provisioning to the inspected package bytes');
 assert.match(provisioningStep,/Add-AppxProvisionedPackage -Online -PackagePath \$package -SkipLicense/u,'provision the package for new users on the disposable runner');
 assert.match(provisioningStep,/Get-AppxProvisionedPackage -Online/u,'verify the package is provisioned before creating the test user');
 assert.match(workflow,/cleanup desktop desktop_provision standard_user sweep_gate voice_windows/u,'require successful provisioning as part of the Windows CI gate');
 assert.doesNotMatch(canary,/Add-AppxPackage/u,'the ordinary-user canary must not install a packaged service');
 assert.match(canary,/Get-AppxPackage -Name \$name/u,'verify registration in the same user profile');
 assert.ok(canary.includes(').Hash.ToLowerInvariant() -ne $inventory.package.sha256'),'bind installation to the verified MSIX bytes');
 assert.match(workflow,/ci-standard-user-canary\.ps1 -RunGates .*?-DesktopPackage/u,'pass the verified MSIX to the canary');
});
test('Desktop provenance record is bound to a verified package and one exact backend', async()=>{
 const wrapper=await readFile(new URL('../scripts/windows/ci-desktop-subcommand.ps1',import.meta.url),'utf8');
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 assert.match(wrapper,/function Get-ReleCiDesktopProvenanceRecord/u);
 assert.match(wrapper,/Get-AuthenticodeSignature[\s\S]{0,120}\$packageFullPath/u);
 assert.match(wrapper,/Get-FileHash[\s\S]{0,120}\$packageFullPath/u);
 assert.ok(wrapper.includes('app/resources/codex.exe'));
 assert.ok(wrapper.includes('RELE_DESKTOP_PROVENANCE='));
 assert.match(workflow,/PackagePath \(Join-Path \$desktopRoot 'downloads\/ChatGPT-x64\.msix'\)/u);
 assert.match(workflow,/desktop-provenance-record\.behavior\.ps1/u);
 assert.doesNotMatch(wrapper,/Write-(?:Host|Output) \$report\s*\|\s*ConvertTo-Json/u);
});

test('explicit Windows diagnostics reach only the isolated Rele driver', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const driverStart=probe.indexOf('    async def driver('),driverEnd=probe.indexOf('\n    async def desktop(',driverStart);
 assert.ok(driverStart>=0 && driverEnd>driverStart,'shared probe must define its isolated Rele driver');
 const driver=probe.slice(driverStart,driverEnd),baseEnv=probe.slice(probe.indexOf('    base_env = {'),probe.indexOf('\n    base_env.update',probe.indexOf('    base_env = {')));
 const childStart=canary.indexOf("if ($Mode -eq 'Child') {"),parentMarker=canary.indexOf('$marker = @{ nonce = $Nonce',childStart);
 assert.ok(childStart>=0 && parentMarker>childStart,'standard-user canary must define child and parent marker paths');
 const child=canary.slice(childStart,parentMarker),parent=canary.slice(parentMarker);
 assert.ok(parent.includes("[bool]($RunGates.IsPresent -and ($DesktopBundle -or $SharedShard -ge 0) -and $env:RELE_CI_SHARED_DIAGNOSTICS -eq '1')"),'serialize diagnostics only for explicit Desktop or shared shard gates');
 assert.match(child,/foreach \(\$entry in @\(Get-ChildItem Env:\)\) \{ Remove-Item[^}]+\}\s*\$env:SystemRoot[\s\S]*?if \(\[bool\]\$marker\.sharedDiagnostics\) \{\s*\$env:RELE_CI_SHARED_DIAGNOSTICS = '1'\s*\}/u,'restore only the explicit marker after the clean child environment is built');
 assert.doesNotMatch(baseEnv,/RELE_CI_SHARED_DIAGNOSTICS/u,'do not pass the diagnostic flag to every isolated child');
 assert.match(driver,/if os\.name == 'nt' and os\.environ\.get\('RELE_CI_SHARED_DIAGNOSTICS'\) == '1'/u,
  'forward the explicit diagnostics flag to all isolated Windows shared-driver probes');
 assert.doesNotMatch(driver,/if args\.desktop_bundle and not args\.installed_desktop and os\.environ\.get\('RELE_CI_SHARED_DIAGNOSTICS'\)/u,
  'do not omit diagnostics for packaged Codex version probes');
 assert.match(driver,/os\.environ\.get\('RELE_CI_SHARED_DIAGNOSTICS'\) == '1'/u,'require the explicit CI diagnostic switch');
 assert.match(driver,/spawn\(command, driver_env, REPO\)/u,'forward the switch only to the Rele driver');
});
test('shared native gate records bounded request state without payloads on timeout', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const start=probe.indexOf('    async def held_request_evidence('),end=probe.indexOf('\n    async def wait_records',start);
 assert.ok(start>=0 && end>start,'shared probe must define bounded timeout evidence');
 const evidence=probe.slice(start,end);
 for(const field of ['providerRequestCount','engineRequests','nativeTurnStatus','observedTurns','eventId','status','turnId']) assert.ok(evidence.includes(field),`timeout evidence must include ${field}`);
 for(const field of ['engineApprovals','queuedProviderActionTypes','driverOperations','reconciliationStageTrace']) assert.ok(evidence.includes(field),`timeout evidence must include ${field}`);
 for(const field of ['text','payload','input','content','prompt']) assert.ok(!evidence.includes(field),`timeout evidence must exclude ${field}`);
 assert.match(evidence,/engine_snapshot = await asyncio\.wait_for\(engine\.command\('snapshot'\), 5\)[\s\S]*?evidence\['engineProtocolEvents'\] = engine_snapshot\.get\('observedProtocolEvents', \[\]\)\[-24:\][\s\S]*?evidence\['driverOperations'\] = engine_snapshot\.get\('driverOperations', \[\]\)[\s\S]*?evidence\['reconciliationStageTrace'\] = engine_snapshot\.get\('reconciliationStageTrace', \[\]\)\[-32:\]/u,'preserve bounded protocol and stage metadata from the Rele engine snapshot');
 assert.match(evidence,/native_snapshot = await asyncio\.wait_for\(peer\.call\('thread\/read'[\s\S]*?evidence\['nativeTurnStatus'\] = native_snapshot/u,'keep native thread state separate from the engine snapshot');
 const driver=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 for(const field of ['dispatch','initialMessage.ensure','slackSync.drain','subscribe','backgroundTerminals','enqueue','driverOperations']) assert.ok(driver.includes(field),`shared driver must trace ${field}`);
 for(const field of ['completionObservations','reconciliationTrace','reconciliationStageTrace','rpcTrace']) assert.ok(driver.includes(field),`shared driver must trace ${field}`);
 const diagnostics=await readFile(new URL('../scripts/shared-probe-diagnostics.mjs',import.meta.url),'utf8');
 for(const field of ['completionObservations','reconciliationTrace','reconciliationStageTrace','rpcTrace']) assert.ok(diagnostics.includes(field),`timeout evidence must include ${field}`);
 assert.doesNotMatch(driver,/codex\.diagnostics\s*=\s*observe\('diagnostics'/u,'snapshot polling must not evict useful driver operations from the bounded trace');
 assert.match(driver,/driverOperations:\s*driverOperations\.slice\(-\d+\)/u,'bound the operation trace in snapshots');
 assert.match(driver,/completionObservations:\s*completionObservations\.slice\(-\d+\)/u,'bound completion matching observations');
 assert.match(driver,/reconciliationTrace:\s*reconciliationTrace\.slice\(-\d+\)/u,'bound Engine reconciliation observations');
 assert.match(driver,/reconciliationStageTrace:\s*reconciliationStageTrace\.slice\(-\d+\)/u,'bound awaited reconciliation stages');
 assert.match(driver,/rpcTrace:\s*rpcTrace\.slice\(-\d+\)/u,'bound app-server RPC observations');
 assert.match(probe,/except \(TimeoutError, RuntimeError\):\s*report\['heldRequestTimeout'\] = await held_request_evidence\(engine, peer, thread\)/u,'capture the safe snapshot when the native wait or provider wait fails');
 const cancel=probe.indexOf("await engine.command('ingest', platform='telegram', eventId='cancel'");
 const afterCancel=probe.indexOf('await asyncio.wait_for(wait_records(before + 2), 25)',cancel);
 assert.ok(cancel>=0 && afterCancel>cancel,'bounded shell probe must wait for the request result');
 assert.match(probe.slice(cancel,afterCancel),/report\['cancellationRequestTimeout'\] = await held_request_evidence\(engine, peer, thread, event_id='cancel'\)/u,'capture queue and request state before failing the shell timeout');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 assert.match(canary,/if \(\$null -ne \$timeoutReport\.cancellationRequestTimeout\) \{\s*\$result \| Add-Member -Force -NotePropertyName cancellationRequestTimeout -NotePropertyValue \$timeoutReport\.cancellationRequestTimeout\s*\}/u,'forward the cancellation timeout snapshot into the Windows job failure report');
});
test('shared fixture settles ordinary intake but not the synthetic lost queue ACK', async()=>{
 const driver=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 const start=driver.indexOf("if (command.action === 'ingest') {");
 const end=driver.indexOf("} else if (command.action === 'wait')",start);
 assert.ok(start>=0 && end>start,'shared driver must define an ingest action before provider polling');
 const ingest=driver.slice(start,end);
 assert.match(ingest,/await engine!\.receive\(/u,'persist the inbound fixture event before replying');
 assert.match(ingest,/if \(command\.loseAck !== true\) await engine!\.settled\(\);/u,'keep ordinary fixture processing deterministic but let lost-ACK reconciliation stay asynchronous');
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const held=probe.indexOf("await engine.command('ingest', platform='telegram', eventId='held-telegram'");
 const next=probe.indexOf('turn_started = await peer.wait(',held);
 assert.ok(held>=0 && next>held,'lost-ACK probe must ingest before waiting for the native request');
 assert.match(probe.slice(held,next),/loseAck=True/u,'only the held native request bypasses settled reconciliation');
});
test('Windows shared shell startup wait includes both bounded native identity proofs', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 assert.match(probe,/ENGINE_SHARED_SHELL_START_TIMEOUT_SECONDS\s*=\s*65/u);
 const cancel=probe.indexOf("await engine.command('ingest', platform='telegram', eventId='cancel'");
 const afterCancel=probe.indexOf("raise AssertionError('Shell neither started nor requested approval')",cancel);
 assert.ok(cancel>=0 && afterCancel>cancel,'shell startup wait must remain bounded');
 assert.match(probe.slice(cancel,afterCancel),/deadline\s*=\s*asyncio\.get_running_loop\(\)\.time\(\)\s*\+\s*ENGINE_SHARED_SHELL_START_TIMEOUT_SECONDS/u);
});
test('Windows shared driver read deadline covers both native identity proofs', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const timeout=Number(probe.match(/ENGINE_READ_TIMEOUT_SECONDS\s*=\s*(\d+)/u)?.[1]);
 assert.ok(timeout >= 65,'allow the two 30-second native identity proofs plus fixture overhead');
});
test('Windows fixture stop wait exceeds the nested owner shutdown deadline', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const fixture=await readFile(new URL('../scripts/installer-codex-fixture.mjs',import.meta.url),'utf8');
 const ownerStop=probe.slice(probe.indexOf('    async def owner_stop(env):'),probe.indexOf('\n    async def native(env, operation):'));
 const outerTimeout=Number(ownerStop.match(/output_and_exit\(process,\s*(\d+)\)/u)?.[1])*1000;
 const innerTimeout=Number(fixture.match(/timeout:\s*(?:scheduledDirectory\s*\?\s*75_000\s*:\s*)?(\d+)_000,\s*windowsHide: true/u)?.[1])*1000;
 assert.match(ownerStop,/stopInstallerCodex\(target\)/u,'owner-stop uses the standard fixture shutdown deadline');
 assert.ok(innerTimeout >= 75_000,'allow the bounded Windows owner shutdown to finish under a loaded shared gate');
 assert.ok(outerTimeout >= innerTimeout+15_000,'allow 15 seconds for the nested Windows shutdown helper to exit');
});
test('Windows canary forwards only bounded timeout evidence from the failed Desktop probe', async()=>{
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 const start=canary.indexOf("$timeoutReportPath = Join-Path $FixtureRoot 'reports\\shared-results-actual-desktop.json'");
 const end=canary.indexOf('\n    $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $resultPath -Encoding UTF8',start);
 assert.ok(start>=0 && end>start,'failed Windows canary must read the Desktop report from its fixture directory');
 const relay=canary.slice(start,end);
 assert.match(relay,/\.heldRequestTimeout/u,'forward the probe timeout snapshot');
 assert.match(relay,/NotePropertyName heldRequestTimeout/u,'attach only the bounded snapshot to the failure receipt');
 assert.match(relay,/\.afterShellCancelWaitFailure/u,'forward bounded evidence from the Windows shell-cancel recovery failure');
 assert.match(relay,/NotePropertyName afterShellCancelWaitFailure/u,'attach only the bounded shell-cancel evidence to the failure receipt');
 assert.doesNotMatch(relay,/NotePropertyName (?:report|sharedReport)/u,'do not forward the full probe report');
 assert.ok(canary.indexOf('$result | ConvertTo-Json -Depth 6',end)>end,'serialize the bounded evidence into the canary receipt');
});
test('Windows parent failure prints only bounded shared-gate counts and states', async()=>{
 const canary=(await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8')).replace(/\r\n/gu,'\n');
 const start=canary.indexOf('$sharedDiagnosticName = $null');
 const end=canary.indexOf('\n    }\n    if ($cleanupFailures.Count -ne 0)',start);
 assert.ok(start>=0 && end>start,'parent cleanup must summarize the report for the failed shared gate');
 const summary=canary.slice(start,end);
 assert.match(summary,/\$sharedReceiptEvidence\.outcome -eq 'valid' -and \$sharedReceiptEvidence\.reportVersion/u,'select shared reports only from the validated shard receipt');
 assert.match(summary,/\$sharedDiagnosticName = 'shared-results-' \+ \$sharedReceiptEvidence\.reportVersion \+ '\.json'/u,'read the report for the verified shared version');
 assert.match(summary,/Join-Path \$sourceRoot \$sharedDiagnosticName/u,'resolve the selected report under the known source directory');
 for(const field of ['providerRequestCount','engineRequestStatuses','approvalStatuses','nativeTurnStatus','nativeRequestLookup','nativeRequestErrorType','nativeRequestState',
  'nativeRequestTurnAssigned','nativeRequestQueuedSubmissionFound','nativeRequestMixed','nativeRequestFinalAnswerPresent',
  'observedTurnStarts','observedTurnCompletions','Write-Output']) {
  assert.ok(summary.includes(field),`print the bounded timeout field ${field}`);
 }
 assert.doesNotMatch(summary,/stderrTail|exception|payload|requestId|turnId|sharedReport(?!Available)/u,'never print raw errors, payloads, IDs, or the complete report');
});
test('shared Windows startup failure reports only an allowlisted driver stage', async()=>{
 const driver=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 const resolver=await readFile(new URL('../src/server/codex-shared.ts',import.meta.url),'utf8');
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const canary=await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url),'utf8');
 assert.ok(resolver.includes("reportWindowsSharedProbeStage(options.env ?? process.env, 'windows-profile-resolution')"),'the Windows resolver must mark profile resolution before validation');
 assert.ok(probe.includes("'windows-profile-resolution'") && canary.includes("'windows-profile-resolution'"),'retain the bounded profile stage through the report');
 assert.ok(driver.includes('JSON.stringify({ action: command.action, stopped: true, runtimeProcessId: pid, backendAlive: alive(pid) })'),
  'the close ACK must identify its command so a stale reply cannot be accepted');
 for(const stage of ['codex-connect','shared-codex-resolution','shared-codex-resolved','thread-catalog','engine-start','native-diagnostics','desktop-package-verification','ready'])
  assert.ok(driver.includes(`emitProbeStage('${stage}')`),`the shared driver must mark ${stage}`);
 assert.match(probe,/def safe_engine_driver_stage\(value\):[\s\S]{0,300}'codex-connect'[\s\S]*'shared-codex-resolution'[\s\S]*'shared-codex-resolved'[\s\S]*'native-diagnostics'[\s\S]*'desktop-package-verification'/u,
  'the Python driver must accept only bounded startup stages');
 assert.match(canary,/\$sharedDiagnostic\.engineDriverStage -in @\('codex-connect'.*'shared-codex-resolved'/u,
  'the Windows receipt must allow the shared resolver completion stage');
 assert.match(probe,/safe_engine_driver_stage\(value\.get\('probeStage'\)\)/u,'consume only allowlisted progress messages before the first driver response');
 assert.match(probe,/engine_driver_stage/u,'EOF diagnostics must retain the last accepted stage');
 assert.match(canary,/engineDriverStage -in @\('codex-connect'.*'windows-socket-verification', 'engine-close-request', 'engine-close-ack', 'engine-close-process-exit'\)/u,'the Windows receipt must forward only allowlisted stages');
 for(const stage of ['windows-installation','windows-owner-status','windows-desktop-discovery','windows-desktop-selection','windows-package-preparation',
  'windows-package-verification','windows-version-command','windows-owner-start','windows-owner-receipt','windows-owner-executable','windows-socket-verification']) {
  assert.ok(resolver.includes(`reportWindowsSharedProbeStage(env, '${stage}')`),`the Windows resolver must mark ${stage}`);
  assert.ok(probe.includes(`'${stage}'`),`the Python probe must retain ${stage}`);
  assert.ok(canary.includes(`'${stage}'`),`the Windows receipt must retain ${stage}`);
 }
});
test('shared cancellation diagnostics preserve the original error if snapshot fails', async()=>{
 const probe=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 const start=probe.indexOf('try { await engine!.cancel(command.requestId!); } catch (error) {');
 const end=probe.indexOf("\n      } else if (command.action === 'close')",start);
 assert.ok(start>=0 && end>start,'shared probe must define cancellation failure diagnostics');
 const failure=probe.slice(start,end);
 assert.match(failure,/try\s*\{\s*state = await snapshot\(command\.processId\);\s*\}\s*catch\s*\(diagnostic\)/u,
  'contain a failed native snapshot while handling a cancel error');
 assert.match(failure,/snapshotErrorType/u,'record only the diagnostic exception type');
 assert.match(failure,/identityFailure: safeIdentityFailure/u,'report only a bounded terminal identity failure category');
 assert.match(failure,/\['server-id-changed', 'target-generation-invalid', 'server-generation-unconfirmed', 'server-generation-changed', 'terminal-ambiguous', 'terminal-process-changed'\]/u,'allowlist terminal identity diagnostics without reporting identifiers');
 assert.ok(failure.indexOf("event: 'shared-cancel-diagnostic'")<failure.indexOf('throw error;'),
  'emit best-effort diagnostics and rethrow the original cancel error');
});
test('shared cancellation failure records bounded provider and native completion evidence', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const wait=probe.indexOf("completed = await engine.command('wait')",probe.indexOf("eventId='after-shell-cancel'"));
 assert.ok(wait>=0,'shared cancellation fixture must wait for the next origin request');
 const failure=probe.slice(wait-180,wait+260);
 assert.match(failure,/try:\s*\n\s*completed = await engine\.command\('wait'\)\s*\n\s*except RuntimeError:/u,
  'capture evidence when the native Engine driver exits during the completion wait');
 assert.match(failure,/held_request_evidence\(engine, peer, thread\)/u,
  'reuse the bounded native snapshot and observed turn evidence');
 assert.match(probe,/providerTrace/u,'failure evidence must include mock-provider action/response stages');
 assert.match(probe,/provider_trace\[-8:\]/u,'limit the diagnostic to the latest provider events');
 assert.match(probe,/except \(TimeoutError, RuntimeError\):\s*report\['approvalWaitFailure'\] = await held_request_evidence\(engine, peer, thread\)/u,'capture approval protocol evidence if the Windows driver exits or times out');
 assert.doesNotMatch(probe,/provider_trace.*body|providerTrace.*body/u,'never include synthetic request bodies in the report');
 const driver=await readFile(new URL('../scripts/probe-shared-codex.ts',import.meta.url),'utf8');
 assert.match(driver,/codex\.findRequest\(threadId, target\.id, \[target\.id\], true\)/u,'read the native receipt for the unresolved synthetic request');
 assert.match(driver,/summarizeSharedNativeRequest\(native\.location\)/u,'publish only bounded native request state');
 assert.match(driver,/delay\(5000\)\.then\(\(\) => \(\{ timeout: true as const \}\)\)/u,'bound the additional read-only history query');
});
test('shared Windows cancellation probe waits for bounded native generation proofs', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const driverStart=probe.indexOf('class EngineDriver:');
 const driverEnd=probe.indexOf('\n    async def close(self):',driverStart);
 assert.ok(driverStart>=0 && driverEnd>driverStart,'shared probe must define its Engine driver');
 const driver=probe.slice(driverStart,driverEnd);
 assert.match(probe,/ENGINE_CANCEL_READ_TIMEOUT_SECONDS\s*=\s*720/u,
  'allow the finite sequence of 30-second Windows process proofs in the cancellation path');
 assert.match(driver,/timeout = ENGINE_CANCEL_READ_TIMEOUT_SECONDS if action == 'cancel' else ENGINE_WAIT_READ_TIMEOUT_SECONDS if action == 'wait' else ENGINE_READ_TIMEOUT_SECONDS/u,
  'use action-specific deadlines for cancellation diagnostics and normal completion waits');
 assert.match(driver,/return await self\.read\(timeout\)/u,'use the action-specific response deadline');
});
test('shared Windows cancellation fixture outlives the bounded native proof window without sleeping it out', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 assert.ok(/shell_delay\s*=\s*ENGINE_CANCEL_READ_TIMEOUT_SECONDS\s*\+\s*120 if os\.name == 'nt' else 60/u.test(probe),
  'keep the delayed marker beyond the 12-minute native cancellation read window');
 const cancel=probe.indexOf("cancelled = await engine.command('cancel'");
 const stopped=probe.indexOf("assert not cancelled['probeProcessAlive']",cancel);
 const deadline=probe.indexOf('assert asyncio.get_running_loop().time() < shell_deadline',stopped);
 const marker=probe.indexOf('assert not late_file.exists()',deadline);
 assert.ok(cancel>=0 && stopped>cancel && deadline>stopped && marker>deadline,
  'confirm process stop and marker absence before the bounded fixture timer can fire');
 assert.doesNotMatch(probe,/await asyncio\.sleep\(max\(0,\s*shell_deadline/u,
  'do not wait for the marker timer after proving the exact process is stopped');
});
test('shared Windows lost-ACK probe recovers from native turn start before provider completion', async()=>{
 const probe=await readFile(new URL('../scripts/shared-protocol-probe.py',import.meta.url),'utf8');
 const held=probe.indexOf("await engine.command('ingest', platform='telegram', eventId='held-telegram'");
 const started=probe.indexOf('turn_started = await peer.wait(',held);
 const close=probe.indexOf('await engine.close(); engine = None',started);
 const restart=probe.indexOf('engine, restarted = await driver(env, workspace, thread=thread)',close);
 const release=probe.indexOf('hold.set()',restart);
 const completed=probe.indexOf("completed = await engine.command('wait')",release);
 const provider=probe.indexOf("assert len(records) == before + 1",completed);
 assert.ok(held>=0 && started>held && close>started && restart>close && release>restart && completed>release && provider>completed,
  'confirm native turn start, restart Rele, release the provider and only then assert exactly one model request');
 assert.doesNotMatch(probe.slice(held,close),/engine\.command\('wait', status='running'\)/u,
  'do not wait for Engine.settled while the provider response is deliberately held');
});
test('Windows owner probe avoids an immediate duplicate Task Scheduler COM query', async()=>{
 const probe=await readFile(new URL('../scripts/smoke-windows-codex-control.mjs',import.meta.url),'utf8');
 const native=await readFile(new URL('../scripts/windows/Rele.cs',import.meta.url),'utf8');
 const start=probe.indexOf("phase = 'start-initial';");
 const snapshot=probe.indexOf('const taskSnapshot = () => powershell(',start);
 assert.ok(start>=0 && snapshot>start,'owner probe must start Codex before capturing the Task Scheduler snapshot');
 const nativeStart=native.indexOf('private static Dictionary<string, object> StartCodexWebSocket(');
 const nativeEnd=native.indexOf('\n    private static void RemoveCodexWebSocketStartup()',nativeStart);
 assert.ok(nativeStart>=0 && nativeEnd>nativeStart,'native start command must have a bounded implementation');
 const nativeBody=native.slice(nativeStart,nativeEnd);
 const registration=nativeBody.indexOf('RegisterCodexWebSocketTask(owner, directory);');
 const verification=nativeBody.indexOf('OwnedCodexWebSocketTask(TaskFolder(), owner, directory);',registration);
 const launch=nativeBody.indexOf('task.Run(null);',verification);
 const success=nativeBody.indexOf('return receipt;',launch);
 assert.ok(registration>=0 && verification>registration && launch>verification && success>launch,
  'the native command must register and verify the Task before returning a successful start receipt');
 const initial=probe.slice(start,snapshot);
 assert.match(initial,/const first = await start\(\);[\s\S]*?assert\.equal\(control\.taskName, `\$\{task\}-Codex`\)/u,
  'validate the task identity returned by the native command');
 assert.doesNotMatch(initial,/scheduledTaskExists|powershell\(/u,
  'the native start path already registers and verifies the Task before the later detailed snapshot');
 assert.match(probe.slice(snapshot),/\$task=\$scheduler\.GetFolder\('\\\\'\)\.GetTask\(\$env:RELE_CONTROL_TASK\)/u,
  'retain the later detailed Task Scheduler inspection');
 assert.ok(probe.includes('assert.equal(scheduledTaskExists(`${task}-Codex`), false);'),
  'retain the independent check that stopping Codex removes its Task');
});
test('Windows owner status proves the listener PID without a second PowerShell TCP query',async()=>{
 const probe=await readFile(new URL('../scripts/smoke-windows-codex-control.mjs',import.meta.url),'utf8');
 const native=await readFile(new URL('../scripts/windows/Rele.cs',import.meta.url),'utf8');
 const live=probe.slice(probe.indexOf("phase = 'status-live';"),probe.indexOf("phase = 'native-initialize';"));
 assert.ok(live.includes("assert.equal(liveControl.status, 'alreadyRunning')") && live.includes("for (const key of ['endpoint', 'processId'"),
  'reuse the status response already bound to the started Codex PID');
 assert.doesNotMatch(live,/Get-NetTCPConnection/u,'avoid a second PowerShell TCP table query after codex-status');
 const statusStart=native.indexOf('private static Dictionary<string, object> CodexWebSocketStatus(');
 const statusEnd=native.indexOf('\n    private static Dictionary<string, object> StartCodexWebSocket',statusStart);
 const status=native.slice(statusStart,statusEnd);
 assert.match(status,/CodexWebSocketReceipt\(owner,[\s\S]*?"alreadyRunning"\)/u,'codex-status must use the validated runtime receipt');
 const receiptStart=native.indexOf('private static Dictionary<string, object> ReadCodexWebSocketReceipt(');
 const receiptEnd=native.indexOf('\n    private static Dictionary<string, object> CodexWebSocketStatus',receiptStart);
 assert.match(native.slice(receiptStart,receiptEnd),/OwnCodexListener\(owner\.Endpoint, native\.Id\)/u,
  'the validated runtime receipt must bind the listener to the native PID');
});
test('fixture cleanup skips a reused host PID and still drains its exact Task', async()=>{
 const cleanup=await readFile(new URL('../scripts/installer-codex-fixture.mjs',import.meta.url),'utf8');
 const hostStart=cleanup.indexOf('$hostProcess = Get-Process -Id $receipt.hostPid');
 const identityStart=cleanup.indexOf('$identity = Get-CimInstance Win32_Process',hostStart);
 assert.ok(hostStart>=0 && identityStart>hostStart,'fixture cleanup must verify the receipt host process');
 assert.match(cleanup.slice(hostStart,identityStart),/if \(\$hostProcess\.Path -ne \(Join-Path \$directory 'Rele\.Process\.exe'\) -or[\s\S]*?\) \{ continue \}/u,
  'a reused PID must be left untouched while cleanup proceeds to other owned receipts');
 assert.match(cleanup,/if \(\$task\.State -notin @\(1,3\) -or \$task\.GetInstances\(0\)\.Count -ne 0\) \{ throw/u,
  'cleanup must retain the fixture if its exact Task still has an instance');
});

test('RC20 notes report #26 closed without recovering its historical cause', async () => {
 const notes = await readFile(new URL('../docs/0.1.1-rc.20.md', import.meta.url), 'utf8');
 const diagnostic = notes.match(/\[Issue #26\][\s\S]*?(?=\n\n|$)/u)?.[0] ?? '';
 assert.match(diagnostic, /\[Issue #26\]\([^)]+\) закрыта/u);
 assert.doesNotMatch(diagnostic, /оста[её]тся открытым|remains open/iu);
 assert.ok(diagnostic.includes('#31') && diagnostic.includes('45703040279'), 'link closure to the merged diagnostic PR and successful post-merge CI');
 assert.ok(diagnostic.includes('#43375287426') && diagnostic.includes('`TimeoutError()`'), 'retain the original run and its only recorded aggregate error');
 for (const field of ['операция', 'длительность', 'процесс', 'причина']) assert.ok(diagnostic.includes(field), `mark historical ${field} unknown`);
 assert.ok(diagnostic.includes('UNKNOWN / unrecoverable'), 'preserve the unrecoverable boundary');
 assert.match(diagnostic, /первопричина\s+не установлена/u, 'do not claim a root cause');
 assert.doesNotMatch(diagnostic, /#35|#36|#44227151928/u, 'do not attribute unrelated later traces to #26');
});

test('Windows owner-control diagnostics extract only allowlisted fields from synthetic child output', () => {
 const error = new Error('synthetic private output'); error.name = 'AssertionError';
 const marker = formatOwnerControlFailure({ phase: 'wait-task-recovery', error, cleanupConfirmed: false });
 assert.equal(marker, 'RELE_CI_OWNER_CONTROL_FAILURE phase=wait-task-recovery errorType=assertion cleanup=unconfirmed outcome=other');
 assert.deepEqual(parseOwnerControlFailureOutput(['ordinary progress', marker].join('\n')), { phase: 'wait-task-recovery', errorType: 'assertion', cleanup: 'unconfirmed', outcome: 'other' });
 assert.doesNotMatch(marker, /synthetic private output/u);
 assert.equal(parseOwnerControlFailureOutput('RELE_CI_OWNER_CONTROL_FAILURE phase=private errorType=private cleanup=unconfirmed outcome=private'), undefined);
 assert.equal(parseOwnerControlFailureOutput('RELE_CI_OWNER_CONTROL_FAILURE phase=wait-task-recovery errorType=error cleanup=passed outcome=private'), undefined);
 const unknown = formatOwnerControlFailure({ phase: 'private-phase', error: new Error('private'), cleanupConfirmed: false });
 assert.equal(unknown, 'RELE_CI_OWNER_CONTROL_FAILURE phase=unknown errorType=error cleanup=unconfirmed outcome=other');
});

test('Windows owner-control diagnostics distinguish status timeout from exhausted exit retries', () => {
 const timeout = Object.assign(new Error('private timeout details'), { code: 'ETIMEDOUT' });
 const privateArgs = ['C:\\Synthetic\\Fixture', '--synthetic-secret'];
 const timeoutMarker = formatOwnerControlFailure({
  phase: 'wait-task-recovery', error: timeout, cleanupConfirmed: true,
  controllerCalls: [{ phase: 'wait-task-recovery', command: 'codex-status', errorCode: 'ETIMEDOUT', durationMs: 60000, args: privateArgs, errorReceipt: 'private timeout output' }],
  recoveryStatusErrors: 0, recoveryWindowExpired: false
 });
 const exitCalls = Array.from({ length: 3 }, () => ({
  phase: 'wait-task-recovery', command: 'codex-status', exitCode: 1, durationMs: 20, args: privateArgs, errorReceipt: 'private exit output'
 }));
 const exitMarker = formatOwnerControlFailure({
  phase: 'wait-task-recovery', error: new Error('private exit details'), cleanupConfirmed: true,
  controllerCalls: exitCalls, recoveryStatusErrors: exitCalls.length, recoveryWindowExpired: true
 });
 assert.deepEqual([parseOwnerControlFailureOutput(timeoutMarker), parseOwnerControlFailureOutput(exitMarker)], [
  { phase: 'wait-task-recovery', errorType: 'error', cleanup: 'passed', outcome: 'codex-status-timeout' },
  { phase: 'wait-task-recovery', errorType: 'error', cleanup: 'passed', outcome: 'codex-status-exit-retries-exhausted' }
 ]);
 assert.doesNotMatch(timeoutMarker + exitMarker, /private timeout details|private exit details|ETIMEDOUT|exitCode|private timeout output|private exit output|Synthetic|synthetic-secret/u);
});

test('Windows owner-control diagnostics classify initial start failures without exposing raw details', () => {
 const privateDetails = 'PRIVATE_OWNER_CONTROL_DETAIL';
 const privateArgs = ['C:\\Synthetic\\Fixture', '--synthetic-secret'];
 const cases = [
  {
   error: Object.assign(new Error(privateDetails), { code: 'ETIMEDOUT' }),
   calls: [
    { phase: 'status-missing', command: 'codex-start', errorCode: 'ENOENT' },
    { phase: 'start-initial', command: 'codex-status', errorCode: 'ETIMEDOUT' },
    { phase: 'start-initial', command: 'codex-start', errorCode: 'ETIMEDOUT', durationMs: 60000, args: privateArgs, errorReceipt: privateDetails }
   ],
   errorType: 'error', outcome: 'codex-start-timeout'
  },
  {
   error: Object.assign(new Error(privateDetails), { code: 'ENOENT' }),
   calls: [{ phase: 'start-initial', command: 'codex-start', errorCode: 'ENOENT', args: privateArgs, errorReceipt: privateDetails }],
   errorType: 'error', outcome: 'codex-start-spawn-error'
  },
  {
   error: Object.assign(new Error(privateDetails), { name: 'AssertionError' }),
   calls: [{ phase: 'start-initial', command: 'codex-start', exitCode: 17, args: privateArgs, errorReceipt: privateDetails }],
   errorType: 'assertion', outcome: 'codex-start-exit-nonzero'
  },
  {
   error: Object.assign(new SyntaxError(privateDetails), { code: 'PRIVATE_UNKNOWN_CODE' }),
   calls: [{ phase: 'start-initial', command: 'codex-start', exitCode: 0, args: privateArgs, errorReceipt: privateDetails }],
   errorType: 'syntax', outcome: 'other'
  }
 ];
 const markers = cases.map(({ error, calls }) => formatOwnerControlFailure({
  phase: 'start-initial', error, cleanupConfirmed: true, controllerCalls: calls
 }));
 assert.deepEqual(markers.map(parseOwnerControlFailureOutput), cases.map(({ errorType, outcome }) => ({
  phase: 'start-initial', errorType, cleanup: 'passed', outcome
 })));
 assert.doesNotMatch(markers.join('\n'), /ETIMEDOUT|ENOENT|PRIVATE_UNKNOWN_CODE|PRIVATE_OWNER_CONTROL_DETAIL|Synthetic|synthetic-secret|errorReceipt|durationMs|args/u);
});

test('Windows canary captures owner-control diagnostics before deleting its fixture', async () => {
 const canary = await readFile(new URL('../scripts/windows/ci-standard-user-canary.ps1', import.meta.url), 'utf8');
 const diagnosticRead = canary.indexOf('$parsed = & $marker.node $parser $stdout');
 const fixtureRemoval = canary.indexOf('Remove-Item -LiteralPath $FixtureRoot -Recurse -Force');
 assert.ok(diagnosticRead >= 0 && fixtureRemoval > diagnosticRead, 'read the bounded child marker while its fixture output still exists');
 assert.ok(canary.includes("$failure.outcome -is [string] -and $failure.outcome -in @('codex-start-timeout', 'codex-start-spawn-error', 'codex-start-exit-nonzero', 'codex-status-timeout', 'codex-status-exit-retries-exhausted', 'other')"), 'allow only bounded owner-control outcomes');
 assert.ok(canary.includes('outcome = [string]$failure.outcome'), 'copy the allowlisted outcome into the parent summary');
});

test('Slack controls guide keeps current Goal write restrictions explicit', async () => {
 const guide = await readFile(new URL('../docs/SLACK-CONTROLS.md', import.meta.url), 'utf8');
 assert.match(guide,/Создание и остановка целей из Slack отключены во всех режимах/u);
 assert.match(guide,/https:\/\/github\.com\/openai\/codex\/issues\/63955/u);
 assert.doesNotMatch(guide,/Запуск поддерживается в общем подключении/u);
 assert.doesNotMatch(guide,/чтение\/приостановка существующей цели остаются доступны/u);
 assert.doesNotMatch(guide,/Остановка сохраняет native `paused`/u);
});

test('native Goal docs preserve the issue #1 Slack write boundary', async () => {
 const slack = await readFile(new URL('../docs/SLACK-CONTROLS.md', import.meta.url), 'utf8');
 const native = await readFile(new URL('../docs/NATIVE-GOAL-CONTRACT.md', import.meta.url), 'utf8');
 assert.doesNotMatch(native,/адресная приостановка сохраняются/u);
 const disabled = /Создание и остановка целей из Slack\s+отключены во всех режимах/u;
 assert.match(slack,disabled); assert.match(native,disabled);
 assert.match(slack,/https:\/\/github\.com\/openai\/codex\/issues\/63955/u);
 assert.match(native,/https:\/\/github\.com\/openai\/codex\/issues\/63955/u);
 assert.match(slack,/отклоняет submit до native RPC/u);
 assert.match(native,/отклоняет Slack Goal submit до native mutation RPC/u);
 assert.match(slack,/не закрывает\s+issue #1/u);
 assert.match(native,/Issue #1\s+остаётся открытым/u);
});


test('interactive owner receipt rejects absent, foreign and mistyped session proof', async t => {
 if(process.platform!=='win32') { t.skip('execute the production PowerShell receipt guard on Windows'); return; }
 const {spawnSync}=await import('node:child_process');
 const script=[
  "$ErrorActionPreference = 'Stop'",
  '$tokens = $null; $errors = $null',
  '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:RELE_TEST_CANARY, [ref]$tokens, [ref]$errors)',
  "if ($errors.Count) { throw 'Canary parse failed.' }",
  "$guards = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith('if ($receipt.nonce') }, $true))",
  "if ($guards.Count -ne 1) { throw 'Receipt guard not found.' }",
  '$guard = [scriptblock]::Create($guards[0].Extent.Text)',
  "$Nonce = 'nonce'; $sid = 'owner'; $marker = @{ rdpSessionId = 12 }",
  "$receipt = @{ nonce = 'nonce'; sid = 'owner'; elevated = $false; sessionId = 12 }",
  '& $guard',
  "foreach ($case in @('missing-session', 'foreign-session', 'foreign-sid', 'wrong-nonce-case', 'string-session', 'string-elevation')) {",
  "  $marker = @{ rdpSessionId = 12 }; $receipt = @{ nonce = 'nonce'; sid = 'owner'; elevated = $false; sessionId = 12 }",
  "  switch ($case) { 'missing-session' { $marker.rdpSessionId = $null; $receipt.sessionId = $null }; 'foreign-session' { $receipt.sessionId = 13 }; 'foreign-sid' { $receipt.sid = 'other' }; 'wrong-nonce-case' { $receipt.nonce = 'NONCE' }; 'string-session' { $receipt.sessionId = '12' }; 'string-elevation' { $receipt.elevated = 'false' } }",
  '  $accepted = $true; try { & $guard } catch { $accepted = $false }',
  "  if ($accepted) { throw ('Invalid interactive receipt accepted: ' + $case) }",
  '}'
 ].join('\n');
 const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
  encoding:'utf8',env:{...process.env,RELE_TEST_CANARY:fileURLToPath(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url))}
 });
 assert.equal(run.status,0,run.stderr);
});


test('shared shards prove the interactive owner before running gates', async t => {
 if(process.platform!=='win32') { t.skip('exercise the production Windows canary flow'); return; }
 const {spawnSync}=await import('node:child_process');
 const script=[
  "$ErrorActionPreference = 'Stop'",
  "$source = [IO.File]::ReadAllText($env:RELE_TEST_CANARY)",
  "$start = $source.IndexOf('        if ($Phase -ne ''Shared'' -or $marker.sharedShard -ge 0) {')",
  "$end = $source.IndexOf('        $evidence.result', $start)",
  "if ($start -lt 0 -or $end -le $start) { throw 'Canary flow not found.' }",
  '$flow = [scriptblock]::Create($source.Substring($start, $end - $start))',
  "$calls = [Collections.Generic.List[string]]::new()",
  "$principal = [pscustomobject]@{ UserId = ''; LogonType = 0; RunLevel = 0 }",
  "$settings = [pscustomobject]@{ ExecutionTimeLimit = ''; DisallowStartIfOnBatteries = $true; StopIfGoingOnBatteries = $true }",
  "$actions = [pscustomobject]@{}; $actions | Add-Member ScriptMethod Create { [pscustomobject]@{ Path = ''; WorkingDirectory = ''; Arguments = '' } }",
  "$definition = [pscustomobject]@{ Principal = $principal; Settings = $settings; Actions = $actions }",
  "$task = [pscustomobject]@{ LastTaskResult = 0 }; $task | Add-Member ScriptMethod Run { param($unused) $calls.Add('task'); [pscustomobject]@{} }",
  "$folder = [pscustomobject]@{}; $folder | Add-Member ScriptMethod RegisterTaskDefinition { $task }",
  "$scheduler = [pscustomobject]@{}; $scheduler | Add-Member ScriptMethod Connect { }; $scheduler | Add-Member ScriptMethod GetFolder { $folder }; $scheduler | Add-Member ScriptMethod NewTask { $definition }",
  "function New-Object { $scheduler }",
  "function Get-Content { ConvertTo-Json $receipt -Compress }",
  "function Test-Path { $true }",
  "function Get-FileHash { @{ Hash = 'same' } }",
  "function Quote($v) { $v }",
  "function Invoke-SharedGates { $calls.Add('shared') }",
  "function Invoke-NativeFixture { $calls.Add('native'); $global:LASTEXITCODE = 0 }",
  "$Phase = 'Shared'; $RunGates = $true; $Nonce = 'nonce'; $sid = 'owner'; $FixtureRoot = $env:TEMP; $sourceRoot = $env:TEMP; $applicationTemplate = $env:TEMP",
  "$marker = @{ sharedShard = 0; desktopBundle = $null; rdpSessionId = 12; node = 'Invoke-NativeFixture' }",
  "function Reset-Fixture { $calls.Clear(); $script:receipt = @{ nonce = 'nonce'; sid = 'owner'; elevated = $false; sessionId = 12 }; $script:evidence = @{ gates = @() }; $global:LASTEXITCODE = 0 }",
  "Reset-Fixture; & $flow | Out-Null",
  "if (($calls -join ',') -ne 'task,shared,native,native' -or $evidence.canary -ne 'passed' -or $evidence.rdpUsed -ne $true) { throw 'Shared shard did not prove the interactive owner before gates.' }",
  "foreach ($case in @('missing', 'sid', 'session', 'elevation')) {",
  " Reset-Fixture; switch ($case) { 'missing' { $script:receipt = @{} }; 'sid' { $receipt.sid = 'other' }; 'session' { $receipt.sessionId = 13 }; 'elevation' { $receipt.elevated = $true } }",
  " $rejected = $false; try { & $flow | Out-Null } catch { $rejected = $true }",
  " if (-not $rejected -or ($calls -join ',') -ne 'task') { throw ('Invalid owner proof reached gates: ' + $case) }",
  "}",
  "Reset-Fixture; $marker.sharedShard = -1; & $flow | Out-Null",
  "if (($calls -join ',') -ne 'native,native') { throw 'Legacy Shared flow changed.' }",
  "Reset-Fixture; $Phase = 'Installer'; $RunGates = $false; & $flow | Out-Null",
  "if (($calls -join ',') -ne 'task' -or $evidence.canary -ne 'passed') { throw 'Installer proof changed.' }"
 ].join('\n');
 const run=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
  encoding:'utf8',env:{...process.env,RELE_TEST_CANARY:fileURLToPath(new URL('../scripts/windows/ci-standard-user-canary.ps1',import.meta.url))}
 });
 assert.equal(run.status,0,run.stderr);
});
