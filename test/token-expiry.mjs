import assert from "node:assert/strict";

import { accessTokenExpiresAt, withAccessTokenExpiry } from "../src/token-expiry.mjs";

const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
const exp = Date.UTC(2030, 0, 2, 3, 4, 5) / 1000;

assert.equal(accessTokenExpiresAt(jwt({ exp })), "2030-01-02T03:04:05Z");
for (const token of ["", undefined, null, "opaque-token", "a.b.c", jwt({}), jwt({ exp: "soon" }), jwt({ exp: 0 }), jwt({ exp: 1e300 }), jwt(null)]) {
  assert.equal(accessTokenExpiresAt(token), "", `不应从 ${token} 得出过期时间`);
}

// 过期时间只看 access_token，不看 id_token，也不沿用旧值。
assert.deepEqual(
  withAccessTokenExpiry({ access_token: jwt({ exp }), id_token: jwt({ exp: exp - 9 * 86400 }), expires_at: "2020-01-01T00:00:00Z" }, 3600),
  { access_token: jwt({ exp }), id_token: jwt({ exp: exp - 9 * 86400 }), expires_at: "2030-01-02T03:04:05Z" },
);

const fromExpiresIn = withAccessTokenExpiry({ access_token: "opaque", expires_at: "2020-01-01T00:00:00Z" }, 7200);
assert.ok(Math.abs(Date.parse(fromExpiresIn.expires_at) - Date.now() - 7_200_000) < 5_000);

assert.deepEqual(withAccessTokenExpiry({ access_token: "opaque", expires_at: 1799030605 }), { access_token: "opaque", expires_at: 1799030605 });
assert.deepEqual(withAccessTokenExpiry({ access_token: "opaque" }), { access_token: "opaque" });

console.log("token expiry test passed");
