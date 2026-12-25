// 新建 Sub2API 账号时使用的默认配置。页面或命令行里显式填写的值优先。
export const SUB2API_ACCOUNT_DEFAULTS = Object.freeze({
  concurrency: 30,
  priority: 1,
  rate_multiplier: 1,
  group_rate_multiplier: 1,
  auto_pause_on_expired: true,
});

export const SUB2API_EXTRA_DEFAULTS = Object.freeze({
  codex_fingerprint_mode: "off",
  openai_long_context_billing_enabled: false,
  openai_request_timezone: "America/Los_Angeles",
});

// 旧版本会把这些值硬编码进导入文件，使用前需要先清掉。
// privacy_mode 是 Sub2API 关闭训练后写回的执行结果，不能由上传方预设，
// 否则后端会把尚未处理的账号当成已处理。
const LEGACY_HARDCODED_EXTRA_KEYS = [
  "openai_long_context_billing_enabled",
  "openai_oauth_responses_websockets_v2_enabled",
  "openai_oauth_responses_websockets_v2_mode",
  "privacy_mode",
];

export function withSub2ApiExtraDefaults(rawExtra) {
  const extra = rawExtra && typeof rawExtra === "object" ? { ...rawExtra } : {};
  for (const key of LEGACY_HARDCODED_EXTRA_KEYS) delete extra[key];
  return { ...SUB2API_EXTRA_DEFAULTS, ...extra };
}
