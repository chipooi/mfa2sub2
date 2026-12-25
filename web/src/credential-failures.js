const MAX_LISTED_EMAILS = 20;

// 批量操作里登录凭据读写失败的账号提示，没有失败时返回空字符串。
export function credentialFailureText(data) {
  const failures = Array.isArray(data?.credentialFailures) ? data.credentialFailures : [];
  if (!failures.length) return "";
  const emails = failures.slice(0, MAX_LISTED_EMAILS).map((item) => item.email).join("、");
  const more = failures.length > MAX_LISTED_EMAILS ? ` 等 ${failures.length} 个` : "";
  return `${failures.length} 个账号的登录凭据处理失败，其他账号不受影响：${emails}${more}。原因：${failures[0].error}`;
}
