#!/usr/bin/env node
import crypto from "node:crypto";
import http from "node:http";

const port = Number(process.argv[2] || 4494);
const base = `http://127.0.0.1:${port}`;
const factorId = "0123456789abcdef0123456789abcdef";
const password = "local-test-password";
const totpSecret = "JBSWY3DPEHPK3PXP";
const organizationWorkspaceId = "workspace-organization";
const businessWorkspaceId = "workspace-business";
const personalWorkspaceId = "workspace-personal";
let chatgptWorkspaceSelected = false;
let chatgptLoginComplete = false;
let workspaceSelectionCount = 0;
let selectedEmail = "mfa-test@example.com";
let totpEnabled = false;
let disabledFactorIds = [];
let logoutAllCount = 0;
let passwordVerifySentinelCount = 0;
let extraEmailCheckPending = false;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", base);
  const body = await readBody(req);

  if (req.method === "GET" && url.pathname === "/" && url.searchParams.get("action") === "enable") {
    res.setHeader("set-cookie", [
      "__Secure-next-auth.session-token=mock-session; Path=/",
    ]);
    return sendText(res, 200, '<html><script>window.__INITIAL_STATE__={"accessToken":"mock-chatgpt-access-token-1234567890"}</script></html>', "text/html");
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.setHeader("set-cookie", [
      "__Host-next-auth.csrf-token=mock-csrf; Path=/",
      "__Secure-next-auth.session-token=mock-session; Path=/",
    ]);
    return sendText(res, 200, "ok");
  }
  if (req.method === "GET" && url.pathname === "/api/auth/providers") return sendJson(res, 200, {});
  if (req.method === "GET" && url.pathname === "/api/auth/csrf") return sendJson(res, 200, { csrfToken: "mock-csrf" });
  if (req.method === "GET" && url.pathname === "/__test/state") {
    return sendJson(res, 200, {
      chatgptLoginComplete,
      chatgptWorkspaceSelected,
      workspaceSelectionCount,
      passwordVerifySentinelCount,
      totpEnabled,
      disabledFactorIds,
      logoutAllCount,
    });
  }
  if (req.method === "POST" && url.pathname === "/api/auth/signin/openai") {
    chatgptWorkspaceSelected = false;
    chatgptLoginComplete = false;
    extraEmailCheckPending = false;
    selectedEmail = url.searchParams.get("login_hint") || selectedEmail;
    const passwordMode = !["email-mfa@example.com", "extra-email@example.com", "extra-email-loop@example.com"].includes(selectedEmail);
    return sendJson(res, 200, { url: `${base}/api/accounts/authorize?mode=${passwordMode ? "password" : "email"}` });
  }
  if (req.method === "GET" && url.pathname === "/api/accounts/authorize") {
    return redirect(res, `${base}${url.searchParams.get("mode") === "email" ? "/email-verification" : "/log-in/password"}`);
  }
  if (req.method === "GET" && ["/log-in/password", "/email-verification"].includes(url.pathname)) {
    return sendText(res, 200, `<html><title>${url.pathname === "/log-in/password" ? "Enter password" : "Check inbox"}</title></html>`, "text/html");
  }
  if (req.method === "POST" && url.pathname === "/backend-api/sentinel/req") {
    const payload = parseJson(body);
    if (payload.flow !== "password_verify" || typeof payload.id !== "string" || !payload.id) {
      return sendJson(res, 400, { error: { message: "invalid sentinel request" } });
    }
    passwordVerifySentinelCount += 1;
    return sendJson(res, 200, {
      token: "mock-password-verify-challenge",
      proofofwork: { required: false },
      turnstile: { required: false },
    });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/password/verify") {
    const payload = parseJson(body);
    if (!hasPasswordVerifySentinel(req) || payload.password !== password || Object.keys(payload).length !== 1) {
      return sendJson(res, 401, { error: { message: "invalid password" } });
    }
    if (selectedEmail === "setup-totp@example.com") return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "external_url" } });
    return sendJson(res, 200, mfaPayload());
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/email-otp/validate") {
    const payload = parseJson(body);
    if (payload.code !== "123456" || Object.keys(payload).length !== 1) {
      return sendJson(res, 400, { error: { message: "invalid email code" } });
    }
    if (selectedEmail === "extra-email-loop@example.com") return sendJson(res, 200, extraEmailPayload());
    if (extraEmailCheckPending) {
      extraEmailCheckPending = false;
      return sendJson(res, 200, workspacePayload());
    }
    return sendJson(res, 200, mfaPayload());
  }
  if (req.method === "GET" && url.pathname === "/backend-api/accounts/mfa_info") {
    if (selectedEmail === "setup-totp@example.com" && totpEnabled) {
      return sendJson(res, 503, { error: { message: "simulated confirmation failure" } });
    }
    const enabledForAccount = selectedEmail === "reset-totp@example.com" ? totpEnabled : totpEnabled;
    return sendJson(res, 200, {
      mfa_enabled: enabledForAccount,
      mfa_enabled_v2: enabledForAccount,
      factors: {
        totp: enabledForAccount
          ? [{ id: selectedEmail === "reset-totp@example.com" ? "existing-totp-factor" : "setup-factor", factor_type: "totp" }]
          : [],
        push_auth: null,
        passkeys: [],
        sms: [],
      },
    });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/mfa/user/disable_in_house") {
    const payload = parseJson(body);
    if (!payload.factor_id || !totpEnabled) {
      return sendJson(res, 400, { error: { message: "invalid factor_id" } });
    }
    disabledFactorIds.push(payload.factor_id);
    totpEnabled = false;
    return sendJson(res, 200, { success: true });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/logout_all") {
    logoutAllCount += 1;
    return sendJson(res, 200, {});
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/mfa/enroll") {
    if (!["setup-totp@example.com", "reset-totp@example.com"].includes(selectedEmail) || totpEnabled) {
      return sendJson(res, 409, { error: { message: "already enabled" } });
    }
    const nextSecret = selectedEmail === "reset-totp@example.com" ? "ONSWG4TFOQQHEZLTMV2A" : "NB2W45DFOIZAQWER";
    return sendJson(res, 200, {
      secret: nextSecret,
      session_id: selectedEmail === "reset-totp@example.com" ? "mock-reset-session" : "mock-enroll-session",
      factor: { id: "setup-factor", factor_type: "totp", is_recovery: false },
    });
  }
  if (req.method === "POST" && url.pathname === "/backend-api/accounts/mfa/user/activate_enrollment") {
    const payload = parseJson(body);
    const expectedSecret = selectedEmail === "reset-totp@example.com" ? "ONSWG4TFOQQHEZLTMV2A" : "NB2W45DFOIZAQWER";
    const expectedSession = selectedEmail === "reset-totp@example.com" ? "mock-reset-session" : "mock-enroll-session";
    const acceptedCodes = [-1, 0, 1].map((offset) => generateTotp(expectedSecret, Date.now() + offset * 30_000));
    if (!acceptedCodes.includes(payload.code) || payload.factor_type !== "totp" || payload.session_id !== expectedSession) {
      return sendJson(res, 400, { error: { message: "invalid setup code" } });
    }
    totpEnabled = true;
    return sendJson(res, 200, { success: true });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/mfa/issue_challenge") {
    const payload = parseJson(body);
    if (payload.type !== "totp" || payload.id !== factorId || payload.force_fresh_challenge !== false) {
      return sendJson(res, 400, { error: { message: "invalid challenge request" } });
    }
    return sendJson(res, 200, { "oai-client-auth-session": mfaSession() });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/mfa/verify") {
    const payload = parseJson(body);
    const acceptedCodes = [-1, 0, 1].map((offset) => generateTotp(totpSecret, Date.now() + offset * 30_000));
    if (!hasPasswordVerifySentinel(req) || payload.type !== "totp" || payload.id !== factorId || !acceptedCodes.includes(payload.code)) {
      return sendJson(res, 400, { error: { message: "invalid totp" } });
    }
    if (selectedEmail === "skip-workspace@example.com" || selectedEmail === "reset-totp@example.com") {
      return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "workspace" } });
    }
    if (selectedEmail === "business-workspace@example.com") {
      const cookiePayload = Buffer.from(JSON.stringify({
        workspaces: [
          { id: personalWorkspaceId, kind: "personal" },
          { id: businessWorkspaceId, kind: "business", structure: "workspace", title: "Acme Biz" },
        ],
      })).toString("base64url");
      res.setHeader("set-cookie", `oai-client-auth-session=${cookiePayload}.sig; Path=/`);
      return sendJson(res, 200, {
        continue_url: `${base}/workspace`,
        page: { type: "workspace" },
      });
    }
    if (["extra-email@example.com", "extra-email-loop@example.com"].includes(selectedEmail)) {
      extraEmailCheckPending = true;
      return sendJson(res, 200, extraEmailPayload());
    }
    return sendJson(res, 200, workspacePayload());
  }
  if (req.method === "GET" && url.pathname === "/workspace") {
    return sendText(res, 200, "<html><title>Select workspace</title></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/web-callback") {
    chatgptLoginComplete = true;
    return redirect(res, `${base}/`);
  }
  if (req.method === "GET" && url.pathname === "/oauth/authorize") {
    return redirect(res, `${base}${chatgptLoginComplete ? "/choose-an-account" : "/log-in"}`);
  }
  if (req.method === "GET" && url.pathname === "/log-in") {
    return sendText(res, 200, "<html><title>Log in</title></html>", "text/html");
  }
  if (req.method === "GET" && url.pathname === "/choose-an-account") {
    return sendText(res, 200, '<html><input name="session_id" value="us_1234567890abcdef"></html>', "text/html");
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/session/select") {
    if (selectedEmail === "direct-codex-callback@example.com") {
      return sendJson(res, 200, {
        continue_url: "http://localhost:1455/auth/callback?code=mock-code&state=mock-state",
        page: { type: "external_url" },
      });
    }
    if (selectedEmail === "business-workspace@example.com") {
      return sendJson(res, 200, {
        "oai-client-auth-session": {
          workspaces: [
            { id: personalWorkspaceId, kind: "personal" },
            { id: businessWorkspaceId, kind: "team", plan_type: "business", title: "Acme Biz" },
          ],
        },
      });
    }
    return sendJson(res, 200, {
      "oai-client-auth-session": {
        workspaces: [
          { id: personalWorkspaceId, kind: "personal" },
          { id: organizationWorkspaceId, kind: "organization" },
        ],
      },
    });
  }
  if (req.method === "POST" && url.pathname === "/api/accounts/workspace/select") {
    const payload = parseJson(body);
    const expectedWorkspaceId = selectedEmail === "business-workspace@example.com"
      ? businessWorkspaceId
      : organizationWorkspaceId;
    if (!chatgptWorkspaceSelected && selectedEmail !== "skip-workspace@example.com") {
      if (payload.workspace_id !== expectedWorkspaceId) {
        return sendJson(res, 400, { error: { message: "unexpected ChatGPT workspace" } });
      }
      chatgptWorkspaceSelected = true;
      workspaceSelectionCount += 1;
      return sendJson(res, 200, { continue_url: `${base}/web-callback`, page: { type: "external_url" } });
    }
    if (payload.workspace_id !== expectedWorkspaceId) {
      return sendJson(res, 400, { error: { message: "unexpected Codex workspace" } });
    }
    workspaceSelectionCount += 1;
    return sendJson(res, 200, { continue_url: "http://localhost:1455/auth/callback?code=mock-code&state=mock-state" });
  }
  if (req.method === "POST" && url.pathname === "/oauth/token") {
    const idTokenPayload = Buffer.from(JSON.stringify({
      email: selectedEmail,
      sid: "mock-account-id",
      sub: "mock-user-id",
    })).toString("base64url");
    return sendJson(res, 200, {
      access_token: "mock-access-token",
      refresh_token: "mock-refresh-token",
      id_token: `e30.${idTokenPayload}.signature`,
    });
  }
  return sendJson(res, 404, { error: "not found" });
});

server.listen(port, "127.0.0.1", () => console.log(`[ok] Mock password/MFA server: ${base}`));

function extraEmailPayload() {
  return {
    continue_url: `${base}/email-verification?auth_page=mock`,
    page: { type: "email_otp_verification" },
  };
}

function workspacePayload() {
  return {
    continue_url: `${base}/workspace`,
    page: { type: "workspace" },
    "oai-client-auth-session": {
      workspaces: [
        { id: organizationWorkspaceId, kind: "organization" },
        { id: personalWorkspaceId, kind: "personal" },
      ],
    },
  };
}

function mfaPayload() {
  return {
    continue_url: `${base}/mfa-challenge/${factorId}`,
    page: { type: "mfa_challenge" },
    "oai-client-auth-session": mfaSession(),
  };
}

function mfaSession() {
  if (selectedEmail === "skip-workspace@example.com") {
    return {
      mfa_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
      mfa_challenge_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    };
  }
  return {
    mfa_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    mfa_challenge_factors: [{ factor_type: "totp", id: factorId, metadata: {} }],
    workspaces: [
      { id: organizationWorkspaceId, kind: "organization" },
      { id: personalWorkspaceId, kind: "personal" },
    ],
  };
}

function generateTotp(secret, timestamp) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30_000)));
  const digest = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = digest.at(-1) & 0x0f;
  const number = ((digest[offset] & 0x7f) << 24)
    | (digest[offset + 1] << 16)
    | (digest[offset + 2] << 8)
    | digest[offset + 3];
  return String(number % 1_000_000).padStart(6, "0");
}

function parseJson(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

function hasPasswordVerifySentinel(req) {
  const sentinel = parseJson(req.headers["openai-sentinel-token"]);
  return sentinel.flow === "password_verify"
    && sentinel.c === "mock-password-verify-challenge"
    && typeof sentinel.id === "string"
    && Boolean(sentinel.id);
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text, contentType = "text/plain") {
  res.writeHead(status, { "content-type": contentType });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
