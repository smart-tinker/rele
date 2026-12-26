import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { assertSteps } from '../scripts/ci-contract.mjs';

test('a missing or failed Windows sweep blocks full verification and release', async () => {
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const condition=workflow.match(/^    if: \$\{\{ (.+) \}\}$/mu)?.[1];
 assert.ok(condition,'read the verification dependency condition');
 const allowed=new Function('github','inputs','needs','cancelled',`return (${condition});`);
 const github={event_name:'workflow_dispatch',ref:'refs/heads/main',event:{repository:{private:false},pull_request:{draft:false}}};
 for (const release of [false,true]) for (const result of ['success','failure','cancelled','skipped']) {
  assert.equal(Boolean(allowed(github,{release},{windows_sweep:{result}},()=>false)),result==='success',`release=${release} sweep=${result}`);
 }
 github.event_name='pull_request'; github.event.pull_request={draft:true};
 assert.equal(Boolean(allowed(github,{release:false},{windows_sweep:{result:'skipped'}},()=>false)),true,'draft Fast skips the sweep');
 github.event.pull_request.draft=false;
 assert.equal(Boolean(allowed(github,{release:false},{windows_sweep:{result:'skipped'}},()=>false)),false,'Full cannot skip the sweep');
 assert.equal(Boolean(allowed(github,{release:false},{windows_sweep:{result:'success'}},()=>true)),false,'cancelled runs cannot verify');
 const fastWindowsRequired=workflow.match(/runner\.os == 'Windows' && '([^']+)'/u)?.[1].split(' ');
 assert.ok(fastWindowsRequired?.includes('desktop_provenance_contract'),'Windows Fast and Full must require the provenance contract');
 const required=workflow.match(/env\.FULL == 'true' && runner\.os == 'Windows' && '([^']+)'/u)?.[1].split(' ');
 assert.ok(required?.includes('sweep_gate'),'full Windows verification must require the sweep');
 const steps=Object.fromEntries(required.map(id=>[id,{outcome:'success',conclusion:'success'}]));
 assert.doesNotThrow(()=>assertSteps(steps,required));
 steps.sweep_gate={outcome:'failure',conclusion:'failure'};
 assert.throws(()=>assertSteps(steps,required),/sweep_gate=failure/u);
 delete steps.sweep_gate;
 assert.throws(()=>assertSteps(steps,required),/sweep_gate=missing/u);
});
