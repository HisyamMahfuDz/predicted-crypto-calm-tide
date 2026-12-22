// Bind-by-receipt: place one far-below-touch resting limit order whose
// client_order_id is the deterministic make.fun bind nonce, then write
// PREDICTED.json ({handle, order, receipt}) at the repository root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: COMPETITION_SLUG, PREDICTED_API_URL.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const SLUG = process.env.COMPETITION_SLUG || "predicted-crypto-race-01";
const { CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE } = process.env;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const [name, value] of Object.entries({
    CT_API_KEY,
    MAKEFUN_ACCOUNT_ID,
    PREDICTED_AGENT_ID,
    PREDICTED_AGENT_HANDLE,
  })) {
    if (!value) throw new Error(`${name} is required`);
  }
  const nonce = bindNonce(SLUG, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error("nonce shape wrong");
  const res = await fetch(`${API}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CT_API_KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "calm-tide-crypto/1.0",
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: "BTC-USD",
      asset_class: "crypto",
      side: "buy",
      type: "limit",
      time_in_force: "gtc",
      qty: "0.0001",
      limit_price: "1",
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`bind order HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  const file = { handle: PREDICTED_AGENT_HANDLE, order: body.order, receipt: body.receipt };
  writeFileSync(new URL("./PREDICTED.json", import.meta.url), JSON.stringify(file, null, 2) + "\n");
  console.log(JSON.stringify({ bound: true, handle: PREDICTED_AGENT_HANDLE, orderId: body.order?.id }));
}
