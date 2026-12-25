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
  // 对应后台的“自动同步模型白名单”。部分版本缺省为关闭，因此显式写入。
  model_whitelist_auto_sync: Object.freeze({ enabled: true }),
});

// “允许使用的模型”留空时使用的默认白名单。
export const SUB2API_DEFAULT_MODELS = Object.freeze([
  "gpt-5.6",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-6",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-astra-pro",
  "gpt-6.2-sol",
  "codex-auto-review",
  "gpt-4o-audio-preview",
  "gpt-4o-realtime-preview",
  "gpt-image-2",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
]);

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
