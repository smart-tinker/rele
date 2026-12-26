import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { downloadNodeLicense } from '../scripts/package-license.mjs';

const url = 'https://license.test/node/v24.19.0/LICENSE';
const licenseBytes = Buffer.from('synthetic Node license fixture\n');
const licenseSha256 = createHash('sha256').update(licenseBytes).digest('hex');

test('retries one HTTP 503 and returns the exact pinned fixture bytes', async () => {
  let calls = 0;
  const fetchImpl = async requestedUrl => {
    assert.equal(requestedUrl, url);
    calls += 1;
    if (calls === 1) return new Response('temporary source failure', { status: 503 });
    return new Response(licenseBytes, { status: 200 });
  };

  const actual = await downloadNodeLicense({ fetchImpl, url, expectedSha256: licenseSha256 });

  assert.deepEqual(actual, licenseBytes);
  assert.equal(calls, 2);
});

test('fails closed when both bounded attempts return HTTP 503', async () => {
  let calls = 0;
  const fetchImpl = async requestedUrl => {
    assert.equal(requestedUrl, url);
    calls += 1;
    return new Response('temporary source failure', { status: 503 });
  };

  await assert.rejects(
    downloadNodeLicense({ fetchImpl, url, expectedSha256: licenseSha256 }),
    /Node license download failed: HTTP 503\./u,
  );
  assert.equal(calls, 2);
});

test('rejects a successful response with the wrong SHA-256 without returning bytes', async () => {
  let calls = 0;
  const fetchImpl = async requestedUrl => {
    assert.equal(requestedUrl, url);
    calls += 1;
    return new Response('different synthetic bytes', { status: 200 });
  };

  await assert.rejects(
    downloadNodeLicense({ fetchImpl, url, expectedSha256: licenseSha256 }),
    /official Node license did not match the reviewed version/u,
  );
  assert.equal(calls, 1);
});

test('does not retry permanent HTTP 4xx responses', async () => {
  let calls = 0;
  const fetchImpl = async requestedUrl => {
    assert.equal(requestedUrl, url);
    calls += 1;
    return new Response('permanent source failure', { status: 404 });
  };

  await assert.rejects(
    downloadNodeLicense({ fetchImpl, url, expectedSha256: licenseSha256 }),
    error => error.message === 'Node license download failed: HTTP 404.',
  );
  assert.equal(calls, 1);
});
