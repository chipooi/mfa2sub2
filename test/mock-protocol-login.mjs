#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

import { rotateProxySession } from "../src/tls-transport.mjs";

const args = parseArgs(process.argv.slice(2));
const rl = readline.createInterface({ input, output });

await run();

async function run() {
try {
  if (args.refreshSub2api) {
    const existing = JSON.parse(await fs.readFile(args.refreshSub2api, "utf8"));
    const email = existing.accounts?.[0]?.credentials?.email || "unknown@example.com";
    if (email === "refresh-fallback@example.com") {
      console.error("[error] REFRESH_TOKEN_INVALID: simulated expired refresh token");
      process.exitCode = 1;
      return;
    }
    await writeCompleted(args.sub2apiOut || args.refreshSub2api, email, "refreshed");
    return;
  }

  if (args.setupTotp) {
    if (args.email?.startsWith("mfa-deactivated-")) {
      console.error('[error] HTTP 403: { "error": { "message": "You do not have an account because it has been deleted or deactivated.", "code": "account_deactivated" } }');
      process.exitCode = 1;
      return;
    }
    if (args.email === "mfa-extra-email@example.com") await askExtraEmailOtp();
    const secret = args.resetTotp ? "ONSWG4TFOQQHEZLTMV2A" : "NB2W45DFOIZAQWER";
    const reusingCheckpoint = Boolean(args.resumeCheckpoint && await fileExists(args.resumeCheckpoint));
    if (reusingCheckpoint) {
      const checkpoint = JSON.parse(await fs.readFile(args.resumeCheckpoint, "utf8"));
      console.log(`[2fa] Reusing verified login checkpoint from ${checkpoint.stage}.`);
    }
    if (args.resetTotp) {
      console.log("[2fa-reset-disabling] Removing 1 existing TOTP factor(s) before enrolling a new 2FA key.");
      console.log("[2fa-reset-disabled] Existing TOTP 2FA removed; creating a new 2FA key.");
    }
    await fs.mkdir(path.dirname(args.totpResult), { recursive: true });
    await fs.writeFile(args.totpResult, `${JSON.stringify({
      version: 1,
      already_enabled: false,
      reset: Boolean(args.resetTotp),
      activation_mode: "automatic",
      activation_succeeded: true,
      activated_at: new Date().toISOString(),
      logout_all_requested: Boolean(args.logoutAll),
      logout_all_succeeded: Boolean(args.logoutAll),
      logged_out_all_at: args.logoutAll ? new Date().toISOString() : null,
      email: args.email,
      secret,
      otpauth_uri: `otpauth://totp/OpenAI%3A${encodeURIComponent(args.email)}?secret=${secret}&issuer=OpenAI`,
    }, null, 2)}\n`, { mode: 0o600 });
    console.log("[2fa-setup-ready] 2FA key created; activating it automatically.");
    console.log("[2fa] Generated a current 6-digit activation code from the new 2FA key.");
    if (args.logoutAll) {
      console.log("[2fa-logout-all] Logging out of all devices after updating 2FA.");
      console.log("[ok] Logged out of all devices");
    }
    console.log(args.resetTotp ? "[ok] 2FA reset activated" : "[ok] 2FA setup activated");
    if (reusingCheckpoint && !args.logoutAll) {
      const checkpoint = JSON.parse(await fs.readFile(args.resumeCheckpoint, "utf8"));
      await fs.writeFile(args.resumeCheckpoint, `${JSON.stringify({
        ...checkpoint,
        stage: "email_verified",
        updated_at: new Date().toISOString(),
        oauth: undefined,
      }, null, 2)}\n`, { mode: 0o600 });
      console.log("[checkpoint] Updated verified login state after setting 2FA.");
    }
    return;
  }

  if (args.addPassword) {
    const newPassword = process.env.CHATGPT_NEW_PASSWORD || "";
    if (!newPassword) throw new Error("missing CHATGPT_NEW_PASSWORD");
    const reusingCheckpoint = Boolean(args.resumeCheckpoint && await fileExists(args.resumeCheckpoint));
    if (reusingCheckpoint) {
      const checkpoint = JSON.parse(await fs.readFile(args.resumeCheckpoint, "utf8"));
      console.log(`[password-add] Reusing verified login checkpoint from ${checkpoint.stage}.`);
    } else {
      await rl.question("Email OTP (r=resend, q=quit): ");
    }
    await rl.question("Email OTP (r=resend, q=quit): ");
    await fs.mkdir(path.dirname(args.passwordAddResult), { recursive: true });
    await fs.writeFile(args.passwordAddResult, `${JSON.stringify({
      version: 1,
      email: args.email,
      password: newPassword,
      added_at: new Date().toISOString(),
    }, null, 2)}\n`, { mode: 0o600 });
    if (reusingCheckpoint) {
      const checkpoint = JSON.parse(await fs.readFile(args.resumeCheckpoint, "utf8"));
      await fs.writeFile(args.resumeCheckpoint, `${JSON.stringify({
        ...checkpoint,
        stage: "email_verified",
        updated_at: new Date().toISOString(),
        oauth: undefined,
      }, null, 2)}\n`, { mode: 0o600 });
      console.log("[checkpoint] Updated verified login state after adding the password.");
    }
    console.log("[ok] Account password added and saved securely");
    return;
  }

  if (["proxy-risk-retry@example.com", "proxy-risk-always@example.com", "direct-risk-retry@example.com"].includes(args.email)) {
    console.log(`[proxy-session-attempt] ${crypto.randomUUID()}`);
    const attemptPath = `${args.sub2apiOut}.proxy-risk-attempt`;
    let attempt = 0;
    try {
      attempt = Number(await fs.readFile(attemptPath, "utf8")) || 0;
    } catch {}
    attempt += 1;
    await fs.writeFile(attemptPath, String(attempt));
    if (args.email === "proxy-risk-always@example.com" || attempt <= 2) {
      console.error("[proxy-risk-retry] PROXY_RISK_CONTROL: simulated security-check page");
      process.exitCode = 1;
      return;
    }
    await writeCompleted(args.sub2apiOut, args.email, "proxy-retried");
    return;
  }

  if (["proxy-connection-retry@example.com", "proxy-connection-always@example.com"].includes(args.email)) {
    const attemptPath = `${args.sub2apiOut}.proxy-connection-attempt`;
    let attempt = 0;
    try {
      attempt = Number(await fs.readFile(attemptPath, "utf8")) || 0;
    } catch {}
    attempt += 1;
    await fs.writeFile(attemptPath, String(attempt));
    if (args.email === "proxy-connection-always@example.com" || attempt === 1) {
      console.error("[proxy-risk-retry] PROXY_CONNECTION_RETRY: simulated TLS connection failure");
      process.exitCode = 1;
      return;
    }
    console.log(`[proxy-session-attempt] ${crypto.randomUUID()}`);
    await writeCompleted(args.sub2apiOut, args.email, "proxy-connected");
    return;
  }

  if (["resume@example.com", "resume-phone@example.com"].includes(args.email)) {
    const checkpointPath = args.checkpoint || args.resumeCheckpoint;
    let checkpoint = null;
    if (checkpointPath && (await fileExists(checkpointPath))) {
      checkpoint = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
      console.log(`[resume] Continue saved login flow from ${checkpoint.stage}.`);
      console.log("[resume] Email verification already completed; continuing phone binding.");
    } else if (checkpointPath) {
      await fs.mkdir(path.dirname(checkpointPath), { recursive: true });
      checkpoint = {
        version: 1,
        stage: "phone_required",
        updated_at: new Date().toISOString(),
        email: args.email,
        cookies: [{ name: "mock-session", value: "saved", domain: "auth.openai.com", path: "/" }],
        oauth: { codeVerifier: "mock-verifier", state: "mock-state", addPhoneUrl: "https://auth.openai.com/add-phone" },
      };
      await fs.writeFile(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
      console.log("[checkpoint] Saved verified email login state.");
    }

    if (checkpoint?.stage === "phone_otp") {
      console.log(`[resume] Continue waiting for the SMS sent to ${checkpoint.oauth.phone}.`);
    } else {
      const phone = await rl.question("Phone number, E.164 format (p=quit): ");
      if (checkpointPath) {
        checkpoint = {
          ...checkpoint,
          stage: "phone_otp",
          updated_at: new Date().toISOString(),
          oauth: {
            ...checkpoint.oauth,
            phone,
            phoneReferer: "https://auth.openai.com/phone-verification",
          },
        };
        await fs.writeFile(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
      }
    }
    console.log("Phone OTP (r=resend, p=change phone, q=quit): ");
    await rl.question("");
    await writeCompleted(args.sub2apiOut, args.email);
    await removeCheckpoint(checkpointPath);
    return;
  }

  if (args.email === "retry@example.com") {
    const attemptPath = `${args.sub2apiOut}.attempt`;
    let attempt = 0;
    try {
      attempt = Number(await fs.readFile(attemptPath, "utf8")) || 0;
    } catch {}
    attempt += 1;
    await fs.writeFile(attemptPath, String(attempt));
    if (attempt === 1) {
      const phone = await rl.question("Phone number, E.164 format (p=quit): ");
      console.log(`> POST https://auth.openai.com/api/accounts/add-phone/send`);
      console.log(`< POST https://auth.openai.com/api/accounts/add-phone/send 409`);
      console.log(`[warn] Could not send SMS to ${phone}: { "error": { "message": "Your sign-in session is no longer valid. Please start over to continue.", "code": "invalid_state" } }`);
      return;
    }
    await writeCompleted(args.sub2apiOut, args.email);
    return;
  }

  if (args.email === "phone@example.com") {
    const firstPhone = await rl.question("Phone number, E.164 format (p=quit): ");
    console.log(
      `[warn] Could not send SMS to ${firstPhone}: HTTP 409: ` +
      `{ "error": { "message": "Your sign-in session is no longer valid. Please start over to continue.", "code": "invalid_state" } }; ` +
      `fallback without channel also failed: HTTP 400: ` +
      `{ "error": { "message": "We've detected suspicious behavior from phone numbers similar to yours.", "code": "phone_suspicious_behavior" } }`,
    );
    const secondPhone = await rl.question("Phone number, E.164 format (p=quit): ");
    console.log(`Phone OTP (r=resend, p=change phone, q=quit): `);
    await rl.question("");
    await writeCompleted(args.sub2apiOut, args.email);
    return;
  }

  if (["luban@example.com", "sms-provider@example.com", "custom-sms@example.com", "manual-phone-automation@example.com"].includes(args.email)) {
    await rl.question("Phone number, E.164 format (p=quit): ");
    console.log("Phone OTP (r=resend, p=change phone, q=quit): ");
    await rl.question("");
    console.log("[ok] Phone OTP validated");
    await writeCompleted(args.sub2apiOut, args.email);
    return;
  }

  if (args.email === "sms-recently-used@example.com") {
    await rl.question("Phone number, E.164 format (p=quit): ");
    console.log("Phone OTP (r=resend, p=change phone, q=quit): ");
    await rl.question("");
    console.log('[warn] Phone OTP validation failed: HTTP 429: { "error": { "message": "This phone number was recently used. Please try again later.", "code": "phone_recently_used" } }');
    const action = await rl.question("Phone OTP (r=resend, p=change phone, q=quit): ");
    if (action !== "p") throw new Error(`expected automatic phone change, received ${action}`);
    console.log("[info] Change phone number.");
    await rl.question("Phone number, E.164 format (p=quit): ");
    return;
  }

  if (args.email === "refresh-fallback@example.com" && (await fileExists(args.sub2apiOut))) {
    await rl.question("Email OTP (r=resend, q=quit): ");
    await writeCompleted(args.sub2apiOut, args.email, "fallback-login");
    return;
  }

  if (args.email === "wrong-email-otp-console@example.com") {
    await rl.question("Email OTP (r=resend, q=quit): ");
    console.log("[email-otp-rejected] 邮箱验证码错误，请重新输入，或输入 r 重新发送。");
    await rl.question("Email OTP (r=resend, q=quit): ");
    await writeCompleted(args.sub2apiOut, args.email, "email-otp-retried");
    return;
  }

  if (args.email?.startsWith("login-hang")) await new Promise((resolve) => setTimeout(resolve, 60_000));
  if (args.email === "slow-login-batch@example.com") await new Promise((resolve) => setTimeout(resolve, 2_000));

  if (["mfa-prompt@example.com", "batch-mfa-prompt@example.com"].includes(args.email)) {
    process.stdout.write("[mfa] TOTP 2FA challenge reached.\n2FA OTP (6 digits, q=quit): ");
    await rl.question("");
    await writeCompleted(args.sub2apiOut, args.email, "mfa-login");
    return;
  }

  if (args.email === "extra-email-console@example.com") {
    await askExtraEmailOtp();
    await writeCompleted(args.sub2apiOut, args.email, "extra-email-login");
    return;
  }

  if (args.email === "monitor-banned@example.com" && (await fileExists(args.sub2apiOut))) {
    console.error('[error] HTTP 403: { "error": { "message": "Your account has been deactivated.", "code": "account_deactivated" } }');
    process.exitCode = 1;
    return;
  }

  if (["free-then-business@example.com", "always-free@example.com", "business-then-free@example.com"].includes(args.email)) {
    const attemptPath = `${args.sub2apiOut}.free-plan-attempt`;
    let attempt = 0;
    try {
      attempt = Number(await fs.readFile(attemptPath, "utf8")) || 0;
    } catch {}
    attempt += 1;
    await fs.writeFile(attemptPath, String(attempt));
    const isPaid = (args.email === "free-then-business@example.com" && attempt >= 3)
      || (args.email === "business-then-free@example.com" && attempt === 1);
    const planType = isPaid ? "self_serve_business_prolite" : "free";
    await writeCompleted(args.sub2apiOut, args.email, `plan-attempt-${attempt}`, { planType });
    return;
  }

  if (args.email?.startsWith("quality-")) {
    const isRelogin = await fileExists(args.sub2apiOut);
    if (isRelogin && args.email.startsWith("quality-login-fails")) {
      console.error("[error] HTTP 403: simulated login failure");
      process.exitCode = 1;
      return;
    }
    const claims = Buffer.from(JSON.stringify({ email: args.email, exp: 1893553445 })).toString("base64url");
    await writeCompleted(args.sub2apiOut, args.email, "quality", {
      accessToken: `eyJhbGciOiJub25lIn0.${claims}.signature`,
      planType: isRelogin && args.email.startsWith("quality-becomes-free") ? "free" : "self_serve_business_prolite",
    });
    return;
  }

  if (args.email?.startsWith("login-pool-")) {
    const rawProxy = process.env.CHATGPT_PROXY_URL || "";
    if (!rawProxy) {
      console.error("[error] missing CHATGPT_PROXY_URL for login-pool test");
      process.exitCode = 1;
      return;
    }
    const parsedProxy = new URL(rawProxy);
    if (!parsedProxy.username || !parsedProxy.password) {
      console.error("[error] missing proxy credentials in CHATGPT_PROXY_URL");
      process.exitCode = 1;
      return;
    }
    console.log(`[mock-login-proxy] protocol=${parsedProxy.protocol} host=${parsedProxy.host}`);
    if (parsedProxy.hostname.startsWith("10.9.")) {
      console.error("[proxy-risk-retry] PROXY_CHECK_FAILED: 代理检测失败：HTTP 403");
      process.exitCode = 1;
      return;
    }
    if (args.email.startsWith("login-pool-slow-")) await new Promise((resolve) => setTimeout(resolve, 1_000));
    if (args.email === "login-pool-failover@example.com") {
      const attemptPath = `${args.sub2apiOut}.pool-failover-attempt`;
      let attempt = 0;
      try {
        attempt = Number(await fs.readFile(attemptPath, "utf8")) || 0;
      } catch {}
      attempt += 1;
      await fs.writeFile(attemptPath, String(attempt));
      if (attempt === 1) {
        console.error("[proxy-risk-retry] PROXY_RISK_CONTROL: simulated pool node risk");
        process.exitCode = 1;
        return;
      }
    }
    await writeCompleted(args.sub2apiOut, args.email, `pool-${parsedProxy.hostname}`);
    return;
  }

  await writeCompleted(args.sub2apiOut, args.email);
} finally {
  rl.close();
}
}

// 2FA 自动通过后又要求邮箱验证码，日志顺序与真实登录一致。
async function askExtraEmailOtp() {
  console.log("[3/5] Password login page reached.");
  console.log("[ok] Password accepted");
  console.log("[mfa] TOTP 2FA challenge reached.");
  console.log("[mfa] Generated a 6-digit code from the configured 2FA key.");
  console.log("[ok] 2FA verification accepted");
  console.log(`[email-otp-requested-at] ${new Date().toISOString()}`);
  console.log("[3/5] Extra email verification required after sign-in. Enter code, or type r to resend.");
  const code = await rl.question("Email OTP (r=resend, q=quit): ");
  if (code !== "123456") throw new Error(`unexpected email code ${code}`);
}

async function writeCompleted(outputPath, email, tokenPrefix = "test", options = {}) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const account = {
    name: `oauth---${email}`,
    platform: "openai",
    type: "oauth",
    credentials: {
      // 与真实令牌一样自带过期时间；不写 expires_at，相当于旧版本生成的文件。
      access_token: options.accessToken || `${tokenPrefix}-access-${email.replaceAll(".", "_")}.${Buffer.from('{"exp":1893553445}').toString("base64url")}.signature`,
      chatgpt_account_id: `test-account-${email}`,
      email,
      id_token: `${tokenPrefix}-id-${email}`,
      ...(options.planType ? { plan_type: options.planType } : {}),
      refresh_token: `${tokenPrefix}-refresh-${email}`,
    },
    extra: { email },
    concurrency: 10,
    priority: 1,
    rate_multiplier: 1,
    auto_pause_on_expired: true,
  };
  await fs.writeFile(outputPath, `${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: [],
    accounts: [account],
  }, null, 2)}\n`);
  // 与真实登录一样，每次登录随机更换会话编号，再把实际使用的代理告诉控制台。
  const proxyTemplate = process.env.CHATGPT_PROXY_URL;
  process.send?.({ type: "login-proxy", proxyUrl: proxyTemplate ? rotateProxySession(proxyTemplate) : null });
  console.log(`[ok] Saved sub2api import: ${outputPath}`);
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--email") parsed.email = argv[++index];
    else if (argv[index] === "--sub2api-out") parsed.sub2apiOut = argv[++index];
    else if (argv[index] === "--refresh-sub2api") parsed.refreshSub2api = argv[++index];
    else if (argv[index] === "--checkpoint") parsed.checkpoint = argv[++index];
    else if (argv[index] === "--resume-checkpoint") parsed.resumeCheckpoint = argv[++index];
    else if (argv[index] === "--setup-totp") parsed.setupTotp = true;
    else if (argv[index] === "--reset-totp") parsed.resetTotp = true;
    else if (argv[index] === "--logout-all") parsed.logoutAll = true;
    else if (argv[index] === "--totp-result") parsed.totpResult = argv[++index];
    else if (argv[index] === "--add-password") parsed.addPassword = true;
    else if (argv[index] === "--password-add-result") parsed.passwordAddResult = argv[++index];
  }
  return parsed;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function removeCheckpoint(filePath) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
