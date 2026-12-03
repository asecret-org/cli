#!/usr/bin/env bash
# Lists aSecret's local MCP server (`asecret mcp`, from @asecret/cli on npm) in the MCP Registry as
# sh.asecret/asecret. Publish the CLI version in server.json to npm first; its package.json carries
# "mcpName": "sh.asecret/asecret", which the registry checks.
#
# The registry trusts asecret.sh by a key: asecret.sh serves the public half at
# /.well-known/mcp-registry-auth (from asecret-org/site, public/.well-known/mcp-registry-auth), and
# MCP_REGISTRY_KEY points to the matching Ed25519 private key, a PEM file. If the key is lost, make
# a new one and serve its public half there instead:
#   openssl genpkey -algorithm Ed25519 -out key.pem
#   echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in key.pem -pubout -outform DER | tail -c 32 | base64)"
set -euo pipefail
cd "$(dirname "$0")"

key=$(openssl pkey -in "${MCP_REGISTRY_KEY:?set MCP_REGISTRY_KEY to the key file}" -outform DER | tail -c 32 | xxd -p -c 64)

mcp-publisher login http --domain asecret.sh --private-key "$key"
mcp-publisher publish server.json
