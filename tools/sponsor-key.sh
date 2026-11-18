#!/bin/sh
# Loads the Solana sponsor wallet's key (the wallet that pays new bettors' first network costs)
# into Vercel production as SOLANA_SPONSOR_KEY, without printing it. The wallet is the spike's
# test wallet, ~/.desk-spike/solana-test-wallet.json; top it up with SOL to sponsor more people
# (each new bettor takes 0.012 SOL).
set -eu
WALLET="$HOME/.desk-spike/solana-test-wallet.json"
test -f "$WALLET" || { echo "no wallet at $WALLET"; exit 1; }
cd "$(dirname "$0")/../web"
node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pkcs8)' "$WALLET" \
  | vercel env add SOLANA_SPONSOR_KEY production
echo "sponsor wallet: $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).address)' "$WALLET")"
