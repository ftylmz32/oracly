import { existsSync } from 'node:fs';
const forbidden = ['dist/local-qa-entry.js', 'dist/billing/fortune-pack-qa-verifier.js'];
const present = forbidden.filter(existsSync);
if (present.length) {
  console.error('BLOCKED: QA modules in production output:', present.join(', '));
  process.exit(1);
}
console.log('Production output contains no local fake-store entrypoint or verifier.');
