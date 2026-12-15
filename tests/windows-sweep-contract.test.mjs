import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { assertSteps } from '../scripts/ci-contract.mjs';

test('a missing or failed Windows sweep blocks full verification', async () => {
 const workflow=await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8');
 const required=workflow.match(/runner\.os == 'Windows' && '([^']+)'/u)?.[1].split(' ');
 assert.ok(required?.includes('sweep_gate'),'full Windows verification must require the sweep');
 const steps=Object.fromEntries(required.map(id=>[id,{outcome:'success',conclusion:'success'}]));
 assert.doesNotThrow(()=>assertSteps(steps,required));
 steps.sweep_gate={outcome:'failure',conclusion:'failure'};
 assert.throws(()=>assertSteps(steps,required),/sweep_gate=failure/u);
 delete steps.sweep_gate;
 assert.throws(()=>assertSteps(steps,required),/sweep_gate=missing/u);
});
