import { readFileSync } from 'node:fs';

// Prints the QA-only App Check allowlist update. Never calls gcloud.
const STORE_ANDROID = '1:1075374196330:android:200bc15b1e43a8a2ef2c13';
const IOS = '1:1075374196330:ios:5b526f23f001847eef2c13';
const DEBUG_ANDROID = '1:1075374196330:android:2d4c11d195dedad9ef2c13';
const QA_SERVICE = 'oracly-api-play-qa';
const PRODUCTION_SERVICE = 'oracly-api';
const PRODUCTION_ALLOWLIST = `${STORE_ANDROID},${IOS}`;

if (process.argv.includes('--apply') || process.env.ORACLY_APPLY_QA_APP_CHECK === '1') {
  console.error('Refusing to deploy. Run the printed command only after Console registration.');
  process.exit(1);
}

const productionScript = readFileSync(new URL('./deploy-cloud-run.sh', import.meta.url), 'utf8');
const productionLocked = productionScript.includes(
  `EXPECTED_FIREBASE_APP_CHECK_APP_IDS="${PRODUCTION_ALLOWLIST}"`,
);
if (!productionLocked) {
  console.error('Production deploy allowlist is no longer the two store apps.');
  process.exit(1);
}

const qaAllowlist = `${STORE_ANDROID},${IOS},${DEBUG_ANDROID}`;
if (qaAllowlist.split(',').length !== 3) {
  console.error('QA allowlist must keep both existing apps and add one debug app.');
  process.exit(1);
}

const command = [
  'gcloud run services update',
  QA_SERVICE,
  '--project=oracly-7f613',
  '--region=europe-west1',
  `--update-env-vars=^@^FIREBASE_APP_CHECK_APP_IDS=${qaAllowlist}@AI_APP_CHECK_BYPASS=false`,
].join(' ');

console.log(`QA_SERVICE=${QA_SERVICE}`);
console.log(`PRODUCTION_SERVICE_UNTOUCHED=${PRODUCTION_SERVICE}`);
console.log(`PRODUCTION_ALLOWLIST=${PRODUCTION_ALLOWLIST}`);
console.log(`QA_ALLOWLIST=${qaAllowlist}`);
console.log('AI_APP_CHECK_BYPASS=false');
console.log('DEPLOYED=false');
console.log(command);
