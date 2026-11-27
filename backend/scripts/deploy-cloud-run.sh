#!/usr/bin/env bash
# ORACLY Cloud Run deploy — REVIEW AND RUN MANUALLY. Not invoked by CI/tests.
# Never pass OPENAI_API_KEY as a CLI argument. Never echo secrets.
#
# First service create: Cloud Run requires the first revision to receive default
# traffic. This script always deploys a fully hardened revision (runtime SA,
# Secret Manager, fail-closed Auth/App Check). It never creates a weaker
# bootstrap. Later revisions may use --no-traffic + staging tag.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-oracly-7f613}"
SERVICE="${SERVICE:-oracly-api}"
REGION="${REGION:-europe-west1}"
IMAGE="${IMAGE:-${REGION}-docker.pkg.dev/${PROJECT_ID}/oracly/oracly-api:latest}"
SECRET_NAME="${SECRET_NAME:-OPENAI_API_KEY}"
RUNTIME_SA="${RUNTIME_SA:-oracly-api-runtime@${PROJECT_ID}.iam.gserviceaccount.com}"
# For updates: isolate behind staging tag. First create always gets 100% traffic.
NO_TRAFFIC="${NO_TRAFFIC:-true}"
REVISION_TAG="${REVISION_TAG:-staging}"
FIREBASE_PROJECT_ID="${FIREBASE_PROJECT_ID:-oracly-7f613}"
FIREBASE_PROJECT_NUMBER="${FIREBASE_PROJECT_NUMBER:-1075374196330}"
EXPECTED_FIREBASE_APP_CHECK_APP_IDS="1:1075374196330:android:200bc15b1e43a8a2ef2c13,1:1075374196330:ios:5b526f23f001847eef2c13"
FIREBASE_APP_CHECK_APP_IDS="${FIREBASE_APP_CHECK_APP_IDS:-$EXPECTED_FIREBASE_APP_CHECK_APP_IDS}"
BACKEND_DIR="${BACKEND_DIR:-.}"
# Revision lineage labels, stamped on every deploy with --update-labels. Cloud
# Run copies labels from the previous revision template, so omitting them
# would silently label a new image with an old commit. SOURCE_COMMIT and
# RELEASE_HEAD default from the checkout being built (resolved below);
# ORACLY_PHASE defaults to a generic value. A variable that is set but empty
# is rejected, never defaulted.
ORACLY_PHASE="${ORACLY_PHASE-manual-deploy}"

fail() { echo "deploy-cloud-run FAIL: $*" >&2; exit 1; }

[[ "$PROJECT_ID" == *REPLACE* ]] && fail "PROJECT_ID still has a placeholder"
[[ "$IMAGE" == *REPLACE* ]] && fail "IMAGE still has a placeholder"
[[ -z "$FIREBASE_PROJECT_ID" ]] && fail "FIREBASE_PROJECT_ID required"
[[ "$FIREBASE_PROJECT_ID" == "oracly-7f613" ]] || fail "Unexpected Firebase project ID"
[[ "$FIREBASE_PROJECT_NUMBER" == "1075374196330" ]] || fail "Firebase project number contradicts Oracly client configuration"
[[ "$FIREBASE_APP_CHECK_APP_IDS" == "$EXPECTED_FIREBASE_APP_CHECK_APP_IDS" ]] || fail "Firebase App Check allowlist must be exactly the verified app.oracly Android and iOS apps"
[[ -n "${OPENAI_API_KEY_PLAINTEXT:-}" ]] && fail "Do not pass OPENAI_API_KEY_PLAINTEXT; use Secret Manager"
[[ -n "${OPENAI_API_KEY:-}" ]] && fail "Do not export OPENAI_API_KEY into deploy; use Secret Manager"

# Lineage must describe exactly the checkout being built — validated before
# any gcloud call, docker build, push or deploy. Never taken from a live
# revision, an existing label or a deployed image.
command -v git >/dev/null || fail "git missing (needed to stamp source_commit)"
CHECKOUT_COMMIT="$(git -C "$BACKEND_DIR" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
  || fail "Cannot resolve the git HEAD of $BACKEND_DIR"
SOURCE_COMMIT="${SOURCE_COMMIT-$CHECKOUT_COMMIT}"
RELEASE_HEAD="${RELEASE_HEAD-$SOURCE_COMMIT}"
[[ "$SOURCE_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "SOURCE_COMMIT must be a full 40-character lowercase git SHA"
[[ "$SOURCE_COMMIT" == "$CHECKOUT_COMMIT" ]] || fail "SOURCE_COMMIT does not match the checkout being built ($CHECKOUT_COMMIT)"
[[ "$RELEASE_HEAD" =~ ^[0-9a-f]{40}$ ]] || fail "RELEASE_HEAD must be a full 40-character lowercase git SHA"
[[ "$ORACLY_PHASE" =~ ^[a-z0-9-]{1,63}$ ]] || fail "ORACLY_PHASE must be 1-63 characters of lowercase letters, digits or hyphens"
BACKEND_STATUS="$(git -C "$BACKEND_DIR" status --porcelain -- . 2>/dev/null)" \
  || fail "Cannot read git status of $BACKEND_DIR"
[[ -z "$BACKEND_STATUS" ]] || fail "Uncommitted or untracked changes under $BACKEND_DIR; the image would not match SOURCE_COMMIT"
echo "Lineage: source_commit=${SOURCE_COMMIT} release_head=${RELEASE_HEAD} oracly_phase=${ORACLY_PHASE}"
if [[ "${ORACLY_IOS_RELEASE_WORKER:-}" == "1" && "$IMAGE" == *:latest ]]; then
  IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/oracly/oracly-api:ios-${SOURCE_COMMIT:0:12}"
fi

command -v gcloud >/dev/null || fail "gcloud CLI missing"

if ! gcloud secrets describe "$SECRET_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  fail "Secret Manager secret '$SECRET_NAME' missing in $PROJECT_ID"
fi

if ! gcloud iam service-accounts describe "$RUNTIME_SA" --project="$PROJECT_ID" >/dev/null 2>&1; then
  fail "Runtime service account missing: oracly-api-runtime (do not fall back to default compute SA)"
fi

[[ -f "$BACKEND_DIR/Dockerfile" ]] || fail "Run from backend/ or set BACKEND_DIR"
[[ -f "$BACKEND_DIR/package-lock.json" ]] || fail "package-lock.json required for reproducible builds"

if command -v docker >/dev/null 2>&1; then
  echo "Building image (no .env in context)…"
  docker build -t "$IMAGE" "$BACKEND_DIR"
  echo "Pushing image…"
  docker push "$IMAGE"
else
  echo "Building image with the existing Cloud Build path (no local Docker)…"
  gcloud builds submit "$BACKEND_DIR" --project="$PROJECT_ID" --tag="$IMAGE"
fi

# G2B0 fix: --env-vars-file / --set-env-vars REPLACE the ENTIRE environment,
# which would silently delete reading-durability, billing/Apple IAP and
# review-access keys this script never lists (all live on the current
# 100%-traffic revision today). --update-env-vars only touches the keys
# named below and leaves every other existing key on the service exactly as
# it is — the only mechanism here that cannot regress into a destructive
# update. It also now binds every frozen model contract this script omitted
# (Coffee/Palm reading vision+writer+reasoning, Tarot Narrative V2, Yıldızname
# Narrative) and adds gpt-5.6-sol to the allowed-models list; Dream's binding
# was already present. A comma-escape delimiter (`gcloud topic escaping`) is
# required because OPENAI_ALLOWED_MODELS' own value contains commas.
ENV_UPDATES="^@^NODE_ENV=production"
ENV_UPDATES+="@APP_ENV=production"
ENV_UPDATES+="@HOST=0.0.0.0"
ENV_UPDATES+="@OPENAI_BASE_URL=https://api.openai.com/v1"
ENV_UPDATES+="@OPENAI_MODEL=gpt-4o"
ENV_UPDATES+="@OPENAI_ALLOWED_MODELS=gpt-4o,gpt-4o-mini,gpt-5.6-sol"
ENV_UPDATES+="@OPENAI_VISION=true"
ENV_UPDATES+="@OPENAI_IMAGE_MODEL=gpt-image-2"
ENV_UPDATES+="@OPENAI_IMAGE_SIZE=1024x1536"
ENV_UPDATES+="@OPENAI_IMAGE_QUALITY=high"
ENV_UPDATES+="@AI_DAILY_SPEND_CAP_USD=5"
ENV_UPDATES+="@AI_SPEND_KILL_SWITCH=false"
# Coffee V3 tasks must target this revision's tag URL, never the stable traffic
# URL. Both values are known before deploy because the tag is chosen first.
# Unset keeps the previous revision's values. A stable URL is rejected.
if [[ "${ORACLY_IOS_RELEASE_WORKER:-}" == "1" ]]; then
  [[ "$SERVICE" == "oracly-api" ]] || fail "iOS release worker belongs only on oracly-api"
  [[ "$NO_TRAFFIC" == "true" ]] || fail "iOS release revision must use NO_TRAFFIC=true"
  [[ "$REVISION_TAG" == "ios" ]] || fail "iOS release tag must be the permanent tag ios"
  [[ -z "${REVIEW_ACCESS_CODE_HASHES:-}" ]] || fail "iOS activation must not replace the review access code"
  IOS_ORIGIN="https://ios---oracly-api-uya7zqzwra-ew.a.run.app"
  IOS_TARGET="${IOS_ORIGIN}/internal/reading-tasks/process"
  STABLE_ORIGIN="https://oracly-api-uya7zqzwra-ew.a.run.app"
  ENV_UPDATES+="@ORACLY_IOS_RELEASE_WORKER=true"
  ENV_UPDATES+="@READING_TASK_TARGET_URL=${IOS_TARGET}"
  ENV_UPDATES+="@READING_TASK_AUDIENCE=${STABLE_ORIGIN}"
  ENV_UPDATES+="@READING_TASK_PINNED_TARGET_URL=${IOS_TARGET}"
  ENV_UPDATES+="@READING_TASK_PINNED_AUDIENCE=${STABLE_ORIGIN}"
  ENV_UPDATES+="@ORACLY_FORTUNE_PACK_SINGLE_IOS=app.oracly.fortune.single"
  ENV_UPDATES+="@ORACLY_FORTUNE_PACK_THREE_IOS=app.oracly.fortune.three"
  ENV_UPDATES+="@ORACLY_FORTUNE_PACK_TEN_IOS=app.oracly.fortune.ten"
  ENV_UPDATES+="@ORACLY_FORTUNE_PACKS_LISTED=true"
  # Stays 0 until a verified rewarded delivery. A later env update of exactly
  # 6 opens the quota. The client does not decide it.
  ENV_UPDATES+="@ORACLY_FREE_READING_REWARD_ADS=0"
elif [[ "$SERVICE" == "oracly-api" && "$PROJECT_ID" == "oracly-7f613" ]]; then
  # A later revision must not inherit the iOS tag as its worker.
  ENV_UPDATES+="@ORACLY_IOS_RELEASE_WORKER=false"
  ENV_UPDATES+="@READING_TASK_TARGET_URL=https://oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process"
  ENV_UPDATES+="@READING_TASK_AUDIENCE=https://oracly-api-uya7zqzwra-ew.a.run.app"
  ENV_UPDATES+="@READING_TASK_PINNED_TARGET_URL=https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process"
  ENV_UPDATES+="@READING_TASK_PINNED_AUDIENCE=https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app"
  ENV_UPDATES+="@ORACLY_FORTUNE_PACKS_LISTED=false"
  ENV_UPDATES+="@ORACLY_FREE_READING_REWARD_ADS=0"
elif [[ -n "${READING_TASK_PINNED_TARGET_URL:-}" || -n "${READING_TASK_PINNED_AUDIENCE:-}" ]]; then
  [[ -n "${READING_TASK_PINNED_TARGET_URL:-}" && -n "${READING_TASK_PINNED_AUDIENCE:-}" ]] \
    || fail "READING_TASK_PINNED_TARGET_URL and READING_TASK_PINNED_AUDIENCE must be set together"
  [[ "$READING_TASK_PINNED_TARGET_URL" == https://*---*"/internal/reading-tasks/process" ]] \
    || fail "READING_TASK_PINNED_TARGET_URL must be a Cloud Run tag URL"
  [[ "$READING_TASK_PINNED_AUDIENCE" == https://*---* ]] \
    || fail "READING_TASK_PINNED_AUDIENCE must be the same tag origin"
  ENV_UPDATES+="@READING_TASK_PINNED_TARGET_URL=${READING_TASK_PINNED_TARGET_URL}"
  ENV_UPDATES+="@READING_TASK_PINNED_AUDIENCE=${READING_TASK_PINNED_AUDIENCE}"
fi
ENV_UPDATES+="@OPENAI_TIMEOUT_SECONDS=45"
ENV_UPDATES+="@OPENAI_IMAGE_TIMEOUT_SECONDS=120"
ENV_UPDATES+="@OPENAI_READING_VISION_MODEL=gpt-5.6-sol"
ENV_UPDATES+="@OPENAI_READING_WRITER_MODEL=gpt-5.6-sol"
ENV_UPDATES+="@OPENAI_READING_REASONING_EFFORT=low"
ENV_UPDATES+="@OPENAI_TAROT_NARRATIVE_MODEL=gpt-5.6-sol"
ENV_UPDATES+="@OPENAI_TAROT_NARRATIVE_REASONING_EFFORT=none"
ENV_UPDATES+="@OPENAI_YILDIZNAME_NARRATIVE_MODEL=gpt-5.6-sol"
ENV_UPDATES+="@OPENAI_YILDIZNAME_NARRATIVE_REASONING_EFFORT=none"
ENV_UPDATES+="@OPENAI_DREAM_MODEL=gpt-6-astra"
ENV_UPDATES+="@OPENAI_DREAM_REASONING_EFFORT=medium"
# Coffee V3 rollout is fail-closed at both client and server. Production uses
# the existing three-photo durable pipeline and the V3D direct writer.
ENV_UPDATES+="@ORACLY_COFFEE_V3_ENABLED=true"
ENV_UPDATES+="@ORACLY_COFFEE_V3_ENGINE=direct"
ENV_UPDATES+="@AI_AUTH_REQUIRED=true"
ENV_UPDATES+="@AI_DEV_AUTH_BYPASS=false"
ENV_UPDATES+="@AI_APP_CHECK_BYPASS=false"
ENV_UPDATES+="@FIREBASE_PROJECT_ID=${FIREBASE_PROJECT_ID}"
if [[ -n "$FIREBASE_PROJECT_NUMBER" ]]; then
  ENV_UPDATES+="@FIREBASE_PROJECT_NUMBER=${FIREBASE_PROJECT_NUMBER}"
fi
if [[ -n "$FIREBASE_APP_CHECK_APP_IDS" ]]; then
  ENV_UPDATES+="@FIREBASE_APP_CHECK_APP_IDS=${FIREBASE_APP_CHECK_APP_IDS}"
fi

SERVICE_EXISTS=false
if gcloud run services describe "$SERVICE" \
  --project="$PROJECT_ID" \
  --region="$REGION" >/dev/null 2>&1; then
  SERVICE_EXISTS=true
fi

# Store reviewer access (Google Play "App access") must stay ON in every
# release (prod-v11 shipped with it off). Optional: REVIEW_ACCESS_CODE_HASHES
# (comma-separated SHA-256 of canonical codes — hashes only, never a code)
# is added with REVIEW_ACCESS_ENABLED=true and a 30-day sliding window.
REVIEW_SET_ARGS=()
if [[ -n "${REVIEW_ACCESS_CODE_HASHES:-}" ]]; then
  [[ "$REVIEW_ACCESS_CODE_HASHES" =~ ^[0-9a-f]{64}(,[0-9a-f]{64})*$ ]] \
    || fail "REVIEW_ACCESS_CODE_HASHES must be comma-separated 64-hex hashes (never the code)"
  ENV_UPDATES+="@REVIEW_ACCESS_ENABLED=true@REVIEW_ACCESS_TTL_DAYS=30@REVIEW_ACCESS_CODE_HASHES=${REVIEW_ACCESS_CODE_HASHES}"
  REVIEW_SET_ARGS=(--set=REVIEW_ACCESS_ENABLED=true --set=REVIEW_ACCESS_TTL_DAYS=30 "--set=REVIEW_ACCESS_CODE_HASHES=${REVIEW_ACCESS_CODE_HASHES}")
fi
command -v node >/dev/null || fail "node missing (review access release gate)"
if [[ "$SERVICE_EXISTS" == "true" ]]; then
  echo "Review access release gate (env the new revision will inherit)…"
  gcloud run services describe "$SERVICE" --project="$PROJECT_ID" --region="$REGION" --format=json \
    | node "$BACKEND_DIR/scripts/check-review-access-release.mjs" "${REVIEW_SET_ARGS[@]}" \
    || fail "review access would be OFF in this release (see above); nothing was deployed"
fi

DEPLOY_ARGS=(
  --project="$PROJECT_ID"
  --region="$REGION"
  --image="$IMAGE"
  --platform=managed
  --allow-unauthenticated
  --service-account="$RUNTIME_SA"
  --port=8080
  --memory=1Gi
  --cpu=1
  --concurrency=20
  --min-instances=0
  --max-instances=1
  --timeout=180
  --cpu-boost
  --update-env-vars="$ENV_UPDATES"
  --update-secrets="OPENAI_API_KEY=${SECRET_NAME}:latest"
  # Merge semantics: only these three labels change; all others are kept.
  --update-labels="source_commit=${SOURCE_COMMIT},release_head=${RELEASE_HEAD},oracly_phase=${ORACLY_PHASE}"
  --quiet
)

echo "Deploying Cloud Run (public ingress; app-level Auth/App Check required)…"

if [[ "$SERVICE_EXISTS" == "false" ]]; then
  # First revision MUST receive default traffic. Still fully hardened — never a weak bootstrap.
  echo "First create: assigning 100% default traffic to the hardened revision (Cloud Run requirement)."
  if [[ -n "$REVISION_TAG" ]]; then
    DEPLOY_ARGS+=(--tag="$REVISION_TAG")
  fi
  gcloud run deploy "$SERVICE" "${DEPLOY_ARGS[@]}"
elif [[ "$NO_TRAFFIC" == "true" ]]; then
  echo "Update: deploying with --no-traffic (tag=${REVISION_TAG:-none})."
  DEPLOY_ARGS+=(--no-traffic)
  if [[ -n "$REVISION_TAG" ]]; then
    DEPLOY_ARGS+=(--tag="$REVISION_TAG")
  fi
  gcloud run deploy "$SERVICE" "${DEPLOY_ARGS[@]}"
else
  echo "Promote: deploying with default traffic (NO_TRAFFIC=false)."
  gcloud run deploy "$SERVICE" "${DEPLOY_ARGS[@]}"
fi

echo "Review access release gate (the revision just created)…"
LATEST_REVISION="$(gcloud run services describe "$SERVICE" --project="$PROJECT_ID" --region="$REGION" --format='value(status.latestCreatedRevisionName)')"
gcloud run revisions describe "$LATEST_REVISION" --project="$PROJECT_ID" --region="$REGION" --format=json \
  | node "$BACKEND_DIR/scripts/check-review-access-release.mjs" \
  || fail "revision $LATEST_REVISION has review access OFF: do NOT move traffic to it"
echo "Deploy finished. Verify /health and /ready (runbook)."
echo "Note: a tagged revision at 0% traffic remains reachable via its tag URL."
if [[ "${ORACLY_IOS_RELEASE_WORKER:-}" == "1" ]]; then
  echo "iOS tag rollback does not move traffic:"
  echo "  gcloud run services update-traffic ${SERVICE} --remove-tags=ios --region=${REGION} --project=${PROJECT_ID}"
else
  echo "Rollback:"
  echo "  gcloud run services update-traffic ${SERVICE} --to-revisions=PREVIOUS=100 --region=${REGION} --project=${PROJECT_ID}"
fi
echo "Coffee V3 creation-only emergency stop (keeps recovery/result reads intact):"
echo "  gcloud run services update ${SERVICE} --update-env-vars=ORACLY_COFFEE_V3_ENABLED=false --region=${REGION} --project=${PROJECT_ID}"
