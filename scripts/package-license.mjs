import { createHash } from 'node:crypto';

export async function downloadNodeLicense({ fetchImpl, url, expectedSha256 }) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await fetchImpl(url);
    if (response.ok) {
      const license = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(license).digest('hex') !== expectedSha256) {
        throw new Error('The official Node license did not match the reviewed version.');
      }
      return license;
    }

    const retryable = response.status >= 500 && response.status <= 599 && attempt === 1;
    if (!retryable) throw new Error(`Node license download failed: HTTP ${response.status}.`);
    try { await response.body?.cancel(); } catch {}
  }

  throw new Error('Node license download failed after the bounded retries.');
}
