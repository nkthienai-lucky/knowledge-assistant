#!/usr/bin/env bash
# Load artifacts written by `ka-ingest` into Cloudflare.
#
# Usage: scripts/load-corpus.sh <env> <out-dir>
#   <env>      environment name; resources are ka-<env>-vec (Vectorize) and
#              ka-<env>-db (D1), e.g. "staging"
#   <out-dir>  directory containing vectors.ndjson and d1.sql
#
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (or a wrangler login).
# Re-running is safe for D1 (d1.sql deletes and re-inserts the document).
# Unverified (never run live): `vectorize insert` may not overwrite vectors whose
# ids already exist, so after changing a document's text check the index first
# (delete the old vectors or use upsert).
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <env> <out-dir>" >&2
  exit 2
fi

env_name=$1
out_dir=$2

if [[ ! "$env_name" =~ ^[a-z0-9-]+$ ]]; then
  echo "error: <env> must match [a-z0-9-]+" >&2
  exit 2
fi
for f in vectors.ndjson d1.sql; do
  if [[ ! -s "$out_dir/$f" ]]; then
    echo "error: $out_dir/$f is missing or empty (run ka-ingest without --dry-run first)" >&2
    exit 1
  fi
done

wrangler() { npx --yes wrangler@4 "$@"; }

echo "Inserting vectors into ka-${env_name}-vec ..."
wrangler vectorize insert "ka-${env_name}-vec" --file "$out_dir/vectors.ndjson"

echo "Executing d1.sql on ka-${env_name}-db ..."
wrangler d1 execute "ka-${env_name}-db" --remote --file "$out_dir/d1.sql"

echo "Done."
