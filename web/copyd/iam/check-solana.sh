#!/bin/bash
# Checks the Solana copy-wallet rules in api.json and copyd.json with AWS's policy simulator
# before (or after) update.sh applies them. Read-only: it asks IAM what the policies would allow
# and changes nothing. Every line must say "ok".
set -uo pipefail
cd "$(dirname "$0")"
P="--profile ${AWS_PROFILE:-desk}"
REGION="${1:-eu-north-1}"
ACCOUNT_ID="$(aws sts get-caller-identity $P --query Account --output text)" || exit 1
render() { sed "s/\${ACCOUNT_ID}/$ACCOUNT_ID/g; s/\${REGION}/$REGION/g" "$1"; }
KEY="arn:aws:kms:$REGION:$ACCOUNT_ID:key/00000000-0000-0000-0000-000000000000"
fails=0

ctx() { echo "ContextKeyName=$1,ContextKeyValues=$2,ContextKeyType=${3:-string}"; }

check() { # policy file, action, resource, expected decision, description, context entries...
  local policy="$1" action="$2" resource="$3" want="$4" what="$5"; shift 5
  local got
  got=$(aws iam simulate-custom-policy $P --policy-input-list "$(render "$policy")" \
    --action-names "$action" --resource-arns "$resource" ${1:+--context-entries "$@"} \
    --query 'EvaluationResults[0].EvalDecision' --output text 2>&1)
  if [ "$got" = "$want" ]; then echo "ok    $what"; else echo "FAIL  $what: wanted $want, got $got"; fails=$((fails + 1)); fi
}

SOL="$(ctx aws:ResourceTag/desk:purpose solana-copy)"
ED="$(ctx kms:SigningAlgorithm ED25519_SHA_512)"

check api.json kms:CreateKey "*" allowed "the API can create a Solana copy-wallet key" \
  "$(ctx kms:KeySpec ECC_NIST_EDWARDS25519)" "$(ctx kms:KeyUsage SIGN_VERIFY)" "$(ctx aws:RequestTag/desk:purpose solana-copy)" \
  "$(ctx aws:RequestedRegion "$REGION")" "$(ctx kms:BypassPolicyLockoutSafetyCheck false boolean)" "$(ctx aws:TagKeys desk:purpose,desk:owner stringList)"
check api.json kms:Sign "$KEY" explicitDeny "the API can never sign with one" "$SOL" "$ED" "$(ctx kms:MessageType RAW)"
check api.json kms:TagResource "$KEY" explicitDeny "the API can't relabel another Desk key as one" \
  "$(ctx aws:ResourceTag/desk:purpose auto-copy)" "$(ctx aws:RequestTag/desk:purpose solana-copy)" "$(ctx aws:TagKeys desk:purpose stringList)"
check api.json kms:TagResource "$KEY" allowed "the API can tag a key it's creating as one (AWS checks this during CreateKey)" \
  "$SOL" "$(ctx aws:RequestTag/desk:purpose solana-copy)" "$(ctx aws:TagKeys desk:purpose,desk:owner stringList)"
check api.json kms:TagResource "$KEY" explicitDeny "the API can't relabel a spot-copy key as one" \
  "$(ctx aws:ResourceTag/desk:purpose spot-copy)" "$(ctx aws:RequestTag/desk:purpose solana-copy)" "$(ctx aws:TagKeys desk:purpose stringList)"
check api.json kms:GetPublicKey "$KEY" allowed "the API can read its address" "$SOL"
check api.json kms:ScheduleKeyDeletion "$KEY" allowed "the API can retire it" "$SOL"
check copyd.json kms:Sign "$KEY" allowed "the engine can sign a raw message with it" "$SOL" "$ED" "$(ctx kms:MessageType RAW)"
check copyd.json kms:Sign "$KEY" implicitDeny "the engine can't sign a digest with it" "$SOL" "$ED" "$(ctx kms:MessageType DIGEST)"
check copyd.json kms:CreateKey "*" explicitDeny "the engine can't create keys" "$(ctx aws:RequestTag/desk:purpose solana-copy)"
check copyd.json kms:Sign "$KEY" implicitDeny "the engine can't sign with an untagged key" "$ED" "$(ctx kms:MessageType RAW)"

[ "$fails" -eq 0 ] && echo "All Solana copy-wallet rules hold." || { echo "$fails rule(s) failed: don't run update.sh."; exit 1; }
