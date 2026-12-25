// Sub2API 靠 credentials.expires_at 判断何时提前刷新令牌。缺少它时，后端不会主动刷新，
// 要等到上游返回 401、账号进入冷却才会发现令牌过期。
// 这里取 access_token 自身的过期时间；id_token 只有 1 小时有效期，不能用它。
export function accessTokenExpiresAt(accessToken) {
  const payload = typeof accessToken === "string" ? accessToken.split(".")[1] : "";
  if (!payload) return "";
  try {
    return formatExpiry(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.exp);
  } catch {
    return "";
  }
}

// 优先用令牌自带的过期时间，其次用授权接口返回的 expires_in，最后保留原有的值。
export function withAccessTokenExpiry(credentials, expiresIn) {
  const { expires_at: current, ...rest } = credentials;
  const seconds = Number(expiresIn);
  const expiresAt = accessTokenExpiresAt(rest.access_token)
    || (seconds > 0 ? formatExpiry(Math.floor(Date.now() / 1000) + seconds) : "")
    || current;
  return expiresAt ? { ...rest, expires_at: expiresAt } : rest;
}

// 与 Sub2API 刷新令牌后写回的格式一致（RFC3339，精确到秒）。
function formatExpiry(unixSeconds) {
  if (typeof unixSeconds !== "number" || !(unixSeconds > 0)) return "";
  const date = new Date(Math.floor(unixSeconds) * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().replace(".000Z", "Z");
}
