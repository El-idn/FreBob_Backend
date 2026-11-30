/**
 * Ensures server/src/contract/wire.ts matches the committed fingerprint.
 * Mobile repo has the same script + fingerprint — keep wire.ts mirrored.
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wirePath = join(root, 'src', 'contract', 'wire.ts');
const fpPath = join(root, 'src', 'contract', 'fingerprint.sha256');

function normalize(src) {
  return src
    .replace(/\r\n/g, '\n')
    .replace(/\/\*\* Canonical wire contract[^*]*\*\/\n?/, '')
    .trim();
}

const wire = readFileSync(wirePath, 'utf8');
const hash = createHash('sha256').update(normalize(wire)).digest('hex');

if (!existsSync(fpPath)) {
  console.error('Missing fingerprint file:', fpPath);
  console.error('Expected sha256:', hash);
  process.exit(1);
}

const expected = readFileSync(fpPath, 'utf8').trim();
if (hash !== expected) {
  console.error('Contract drift: src/contract/wire.ts does not match fingerprint.sha256');
  console.error(' actual:  ', hash);
  console.error(' expected:', expected);
  console.error('If intentional, update fingerprint.sha256 in BOTH FreBob and FreBob_Backend.');
  process.exit(1);
}

console.log('Contract fingerprint OK');
