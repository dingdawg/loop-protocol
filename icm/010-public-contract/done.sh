#!/usr/bin/env bash
set -euo pipefail
STAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT_DIR="$(cd "$STAGE_DIR/../.." && pwd)"
for file in "$ROOT_DIR/package.json" "$STAGE_DIR/contract.json" "$STAGE_DIR/NEXT"; do test -s "$file"; done
node - "$STAGE_DIR/contract.json" "$ROOT_DIR/package.json" <<'NODE'
const fs=require("fs"),c=JSON.parse(fs.readFileSync(process.argv[2],"utf8")),p=JSON.parse(fs.readFileSync(process.argv[3],"utf8"));
for(const k of ["schema_version","contract_id","package_name","scope","tools","background_scheduler","external_business_action_execution","payment_authority","custody","secret_sauce_disclosure","evidence"]) if(!(k in c)) throw new Error(`missing ${k}`);
if(c.package_name!==p.name||!c.tools.includes("execute_loop")) throw new Error("contract mismatch");
for(const k of ["background_scheduler","external_business_action_execution","payment_authority","custody","secret_sauce_disclosure"]) if(c[k]!==false) throw new Error(`unsafe ${k}`);
NODE
echo "PASS: loop public ICM contract is structurally valid"
