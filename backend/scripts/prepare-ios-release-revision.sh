#!/usr/bin/env bash
# Prepare the permanent 0% iOS revision on the existing oracly-api service.
# Dry run unless ORACLY_IOS_RELEASE_ACTIVATE=1. Never moves traffic.
# 00153-now stays at 100%. No new service, queue, or database.
set -euo pipefail

fail() { echo "ios-release FAIL: $*" >&2; exit 1; }

SERVICE="${SERVICE:-oracly-api}"
REGION="${REGION:-europe-west1}"
PROJECT_ID="${PROJECT_ID:-oracly-7f613}"
REVISION_TAG="${REVISION_TAG:-ios}"
NO_TRAFFIC="${NO_TRAFFIC:-true}"
ORIGIN="https://ios---oracly-api-uya7zqzwra-ew.a.run.app"
TARGET="${ORIGIN}/internal/reading-tasks/process"
AUDIENCE="https://oracly-api-uya7zqzwra-ew.a.run.app"
unset REVIEW_ACCESS_CODE_HASHES
TRAFFIC_REVISION="oracly-api-00153-now"

[[ "$SERVICE" == "oracly-api" ]] || fail "service must be oracly-api"
[[ "$PROJECT_ID" == "oracly-7f613" ]] || fail "project must be oracly-7f613"
[[ "$REVISION_TAG" == "ios" ]] || fail "tag must be the permanent tag ios"
[[ "$NO_TRAFFIC" == "true" ]] || fail "NO_TRAFFIC must stay true"
[[ "$AUDIENCE" != "$TARGET" ]] || fail "OIDC audience and task target must differ"
[[ "$AUDIENCE" == "https://oracly-api-uya7zqzwra-ew.a.run.app" ]] || fail "audience must be the stable service origin"
[[ "$TARGET" == "$ORIGIN/internal/reading-tasks/process" ]] || fail "task target must be the tag origin plus the worker path"
[[ "$ORIGIN" != *"qa"* && "$ORIGIN" != *"staging"* ]] || fail "QA or staging host"

cat <<EOF
Permanent tag: ios
Service: ${SERVICE} (${PROJECT_ID} / ${REGION})
Client origin: ${ORIGIN}
Task target: ${TARGET}
OIDC audience: ${AUDIENCE}
Queue: reading-operations (existing)
Traffic that must stay: ${TRAFFIC_REVISION}=100
Inherited rc5c1090a0 pin is replaced on this revision only.

Activate, from backend/, when the Product Owner asks:
  ORACLY_IOS_RELEASE_ACTIVATE=1 bash scripts/prepare-ios-release-revision.sh

Verify after activation:
  gcloud run services describe ${SERVICE} --project ${PROJECT_ID} --region ${REGION} --format="yaml(status.traffic)"
  # ${TRAFFIC_REVISION} remains percent 100
  curl -s -o /dev/null -w "%{http_code}" ${ORIGIN}/health
  curl -s -o /dev/null -w "%{http_code}" -X POST ${ORIGIN}/v1/privacy/ai-consent -H "content-type: application/json" -d "{}"
  # tag consent route is 401 without a session, not 404
  curl -s -o /dev/null -w "%{http_code}" -X POST https://oracly-api-uya7zqzwra-ew.a.run.app/v1/privacy/ai-consent -H "content-type: application/json" -d "{}"
  # stable consent route stays 404

Move the same tag onto a newer 0% revision later. The client URL does not change:
  gcloud run services update-traffic ${SERVICE} --project ${PROJECT_ID} --region ${REGION} --update-tags ios=NEW_REVISION

Roll the tag back. This does not move Play traffic:
  gcloud run services update-traffic ${SERVICE} --project ${PROJECT_ID} --region ${REGION} --update-tags ios=PREVIOUS_IOS_REVISION
Remove the tag before a second iOS revision exists:
  gcloud run services update-traffic ${SERVICE} --project ${PROJECT_ID} --region ${REGION} --remove-tags ios

Do not pass --to-revisions. That would take traffic from ${TRAFFIC_REVISION}.
EOF

if [[ "${ORACLY_IOS_RELEASE_ACTIVATE:-}" != "1" ]]; then
  echo "Dry run. Nothing deployed."
  exit 0
fi

export ORACLY_IOS_RELEASE_WORKER=1
export REVISION_TAG=ios
export NO_TRAFFIC=true
export SERVICE PROJECT_ID REGION
exec bash "$(dirname "$0")/deploy-cloud-run.sh"
