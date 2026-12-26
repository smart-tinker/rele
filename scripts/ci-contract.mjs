import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const PLATFORM_LIMIT = 100 * 1024 ** 2;

// Exact Windows Desktop tuple captured by reviewed non-release Full run 160782156591 for issue #90.
const WINDOWS_DESKTOP_PROVENANCE_PIN = Object.freeze({
 signatureStatus:'Valid',
 signerSubject:'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
 signerThumbprint:'43b00ffb115e96e14c3a4e7a9e2b2774e985cf08',
 publisher:'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
 packageVersion:'26.1218.6710.0',
 backendVersion:'0.180.0-alpha.5.1',
 packageSha256:'d98ac5f5b85e76103f81706838c31a6efb944c6ae358f1cfad10b2970bbdf912',
 backendSha256:'354298e06c4272b6e5413bfd0554bc8f35e7862bc0dabe432909948964751beb',
});
function failDesktopProvenancePin(code) {
 const error=new Error('Windows Desktop provenance failed closed: '+code+'.');
 error.code=code;
 throw error;
}
export function assertDesktopProvenancePin(value) {
 let actual=value;
 if(typeof actual==='string') {
  const text=actual.trim();
  if(!text || text==='unavailable')failDesktopProvenancePin('ERR_DESKTOP_PROVENANCE_UNAVAILABLE');
  try { actual=JSON.parse(text); }
  catch { failDesktopProvenancePin('ERR_DESKTOP_PROVENANCE_UNAVAILABLE'); }
 }
 if(!actual || typeof actual!=='object' || Array.isArray(actual))failDesktopProvenancePin('ERR_DESKTOP_PROVENANCE_UNAVAILABLE');
 const fields=Object.keys(WINDOWS_DESKTOP_PROVENANCE_PIN),actualFields=Object.keys(actual);
 if(fields.some(field=>!Object.hasOwn(actual,field)||typeof actual[field]!=='string'))failDesktopProvenancePin('ERR_DESKTOP_PROVENANCE_UNAVAILABLE');
 if(actualFields.length!==fields.length || actualFields.some(field=>!Object.hasOwn(WINDOWS_DESKTOP_PROVENANCE_PIN,field)) ||
  fields.some(field=>actual[field]!==WINDOWS_DESKTOP_PROVENANCE_PIN[field]))failDesktopProvenancePin('ERR_DESKTOP_PROVENANCE_MISMATCH');
 return true;
}
export function assertSteps(steps, required) {
 const failed=required.filter(id=>steps[id]?.outcome!=='success'||steps[id]?.conclusion!=='success').map(id=>{
  const step=steps[id];
  return `${id}=${step?.outcome==='success'?step.conclusion:step?.outcome??'missing'}`;
 });
 assert.equal(failed.length,0,`Required steps did not pass: ${failed.join(', ')}`);
}
export function packageNames(platform, version) {
 assert.ok(['linux','windows'].includes(platform));
 isPrereleaseVersion(version);
 const stem = `rele-${version}-${platform}-x64`;
 return (platform === 'linux' ? ['.deb','.tar.gz'] : ['-setup.exe','.zip']).flatMap(ext => [stem+ext,stem+ext+'.sha256']);
}
export function isPrereleaseVersion(version) {
 assert.match(version,/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?$/u,'Only stable releases or immutable RC candidates are published by CI');
 return version.includes('-rc.');
}
async function inventory(directory, platform, version) {
 const files=[];
 for (const name of packageNames(platform,version)) {
  const file=path.join(directory,name), stat=await lstat(file);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= PLATFORM_LIMIT, 'Invalid package file');
  const data=await readFile(file);
  files.push({name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')});
 }
 assert.ok(files.reduce((n,f)=>n+f.bytes,0) <= PLATFORM_LIMIT-65536, 'Platform bundle exceeds 100 MiB');
 for (const file of files.filter(f=>!f.name.endsWith('.sha256'))) {
  assert.equal((await readFile(path.join(directory,file.name+'.sha256'),'utf8')).trim(), `${file.sha256}  ${file.name}`, 'Package checksum sidecar mismatch');
 }
 return files;
}
export async function writeBundle(directory, platform, version, commit, runId, attempt) {
 assert.match(commit,/^[a-f0-9]{40}$/u);assert.match(runId,/^[1-9]\d*$/u);assert.match(attempt,/^[1-9]\d*$/u);
 assert.deepEqual((await readdir(directory)).sort(),packageNames(platform,version).sort(), 'Unexpected package files');
 const evidence={platform,version,commit,runId,attempt,files:await inventory(directory,platform,version)};
 await writeFile(path.join(directory,'evidence.json'),JSON.stringify(evidence,null,2)+'\n');
 return evidence;
}
export async function verifyPlatformBundle(directory, platform, version, commit, runId, attempt) {
 const stat=await lstat(directory);assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
 assert.deepEqual((await readdir(directory)).sort(),[...packageNames(platform,version),'evidence.json'].sort());
 const meta=await lstat(path.join(directory,'evidence.json'));assert.ok(meta.isFile() && !meta.isSymbolicLink() && meta.size <= 65536);
 const actual=await inventory(directory,platform,version);
 const report=JSON.parse(await readFile(path.join(directory,'evidence.json'),'utf8'));
 assert.deepEqual(report,{platform,version,commit,runId,attempt,files:actual}, 'Bundle provenance or content mismatch');
 return {files:actual.map(file=>({...file,path:path.join(directory,file.name)})),evidence:report};
}
export async function verifyBundles(root, version, commit, runId, attempt) {
 assert.deepEqual((await readdir(root)).sort(),['linux','windows']);
 const files=[], evidence=[];
 for(const platform of ['linux','windows']) {
  const result=await verifyPlatformBundle(path.join(root,platform),platform,version,commit,runId,attempt);
  files.push(...result.files);evidence.push(result.evidence);
 }
 return {files,evidence};
}
