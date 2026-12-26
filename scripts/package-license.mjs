import { createHash } from 'node:crypto';

export async function downloadNodeLicense({ fetchImpl, url, expectedSha256 }) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`Node license download failed: HTTP ${response.status}.`);
  const license = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(license).digest('hex') !== expectedSha256) {
    throw new Error('The official Node license did not match the reviewed version.');
  }
  return license;
}
