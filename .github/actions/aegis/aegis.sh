#!/usr/bin/env bash
# Client for the Aegis API, used by the `aegis` composite action.
set -euo pipefail

: "${AEGIS_URL:?aegis-url is required}"
if [[ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]]; then
  echo "::error::No OIDC token available. Add 'permissions: id-token: write' to the job."
  exit 1
fi

# Exchange the job's runtime token for a short-lived OIDC ID token scoped to Aegis.
token=$(curl -fsS --retry 3 --retry-all-errors \
  -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${AEGIS_AUDIENCE}" | jq -r '.value')
echo "::add-mask::${token}"

# call METHOD PATH JSON_BODY -> prints body, then the HTTP status on the last line
call() {
  curl -sS --retry 3 --retry-all-errors --max-time 20 -X "$1" "${AEGIS_URL%/}$2" \
    -H "authorization: Bearer ${token}" -H 'content-type: application/json' \
    -d "$3" -w '\n%{http_code}'
}

case "${AEGIS_COMMAND}" in
  gate)
    body=$(jq -n --arg s "$AEGIS_SERVICE" --arg e "$AEGIS_ENVIRONMENT" --arg v "$AEGIS_VERSION" \
      '{service: $s, environment: $e, version: $v}')
    response=$(call POST /api/v1/gate/check "$body")
    code=$(tail -n1 <<<"$response")
    json=$(sed '$d' <<<"$response")
    if [[ "$code" != "200" ]]; then
      echo "::error title=Aegis gate::HTTP ${code}: $(jq -r '.message // .' <<<"$json")"
      exit 1
    fi
    allowed=$(jq -r '.decision.allowed' <<<"$json")
    echo "allowed=${allowed}" >>"$GITHUB_OUTPUT"
    {
      echo "### Aegis gate: ${AEGIS_SERVICE}@${AEGIS_VERSION} -> ${AEGIS_ENVIRONMENT}"
      if [[ "$allowed" == "true" ]]; then echo "**Allowed**"; else echo "**Denied**"; fi
      jq -r '.decision.violations[] | "- " + .rule + ": " + .message' <<<"$json"
    } >>"$GITHUB_STEP_SUMMARY"
    if [[ "$allowed" != "true" ]]; then
      jq -r '.decision.violations[] | "::error title=Aegis " + .rule + "::" + .message' <<<"$json"
      exit 1
    fi
    echo "Aegis gate passed (decision $(jq -r '.decision.id' <<<"$json"))"
    ;;
  record)
    body=$(jq -n --arg s "$AEGIS_SERVICE" --arg e "$AEGIS_ENVIRONMENT" --arg v "$AEGIS_VERSION" \
      --arg st "$AEGIS_STATUS" --arg u "$AEGIS_DEPLOY_URL" \
      '{service: $s, environment: $e, version: $v, status: $st} + (if $u == "" then {} else {url: $u} end)')
    response=$(call POST /api/v1/deployments "$body")
    code=$(tail -n1 <<<"$response")
    if [[ "$code" != "201" ]]; then
      echo "::error title=Aegis record::HTTP ${code}: $(sed '$d' <<<"$response")"
      exit 1
    fi
    echo "Recorded ${AEGIS_SERVICE}@${AEGIS_VERSION} in ${AEGIS_ENVIRONMENT} as ${AEGIS_STATUS}"
    ;;
  *)
    echo "::error::unknown command '${AEGIS_COMMAND}' (expected gate or record)"
    exit 1
    ;;
esac
