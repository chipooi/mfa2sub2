import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { SUB2API_DEFAULT_MODELS } from "../src/sub2api-defaults.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-console-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const sub2apiPort = await findAvailablePort();
const sub2apiUrl = `http://127.0.0.1:${sub2apiPort}`;
let uploadedAccounts = [];
const uploadedAccountsByEmail = new Map();
const mailCodeMock = createMailCodeMock();
let remoteErrorAccounts = [];
const accountSearchFailures = new Map();
const accountCreateFailures = new Set();
const accountLookups = { list: 0, search: 0 };
let batchCreateSizes = [];
let rateLimitedRequests = 0;
let mockSub2ApiProxies = [
  { id: 3, name: "测试代理", protocol: "http", host: "proxy.example", port: 8080, ip_address: "203.0.113.10", status: "active" },
];
let mockSub2ApiFailProxies = false;
let mockSub2ApiPaginatedGroupsOnly = false;
const updatedRemoteAccounts = new Map();
const defaultModelMapping = Object.fromEntries(SUB2API_DEFAULT_MODELS.map((model) => [model, model]));
// 对应 mock-protocol-login.mjs 里 access_token 的 exp。
const mockTokenExpiresAt = "2030-01-02T03:04:05Z";
const clearedRemoteAccountIds = new Set();
const scheduledRemoteAccounts = new Map();
const clearRemoteCounts = new Map();
const failClearOnce = new Set();
const sub2api = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.startsWith("/mail/getcode?")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(mailCodeMock(new URL(req.url, sub2apiUrl).searchParams.get("id"))));
    return;
  }
  if (req.headers["x-api-key"] !== "test-admin-key") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "invalid admin key" }));
    return;
  }
  if (req.method === "GET" && req.url === "/api/v1/admin/groups/all?platform=openai") {
    if (mockSub2ApiPaginatedGroupsOnly) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([
      { id: 7, name: "测试号池", status: "active" },
      { id: 8, name: "备用号池", status: "active" },
    ]));
    return;
  }
  if (req.method === "GET" && req.url === "/api/v1/admin/groups?platform=openai&page=1&page_size=200") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      code: 0,
      data: {
        items: [{ id: 19, name: "分页号池", status: "active", platform: "openai" }],
      },
    }));
    return;
  }
  if (req.method === "GET" && (req.url === "/api/v1/admin/proxies/all" || req.url === "/api/v1/admin/proxies?page=1&page_size=200")) {
    if (mockSub2ApiFailProxies) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "proxy endpoint unavailable" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(mockSub2ApiProxies));
    return;
  }
  if (rateLimitedRequests > 0 && req.url?.startsWith("/api/v1/admin/accounts")) {
    rateLimitedRequests -= 1;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
    res.end(JSON.stringify({ code: 429, message: "Too many requests, please slow down and try again later" }));
    return;
  }
  if (req.method === "POST" && req.url === "/api/v1/admin/accounts/batch") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    uploadedAccounts = body.accounts || [];
    batchCreateSizes.push(uploadedAccounts.length);
    const results = uploadedAccounts.map((account) => {
      const email = String(account?.credentials?.email || account?.extra?.email || "").trim().toLowerCase();
      if (accountCreateFailures.has(email)) return { name: account.name, success: false, error: "account create rejected" };
      if (email) uploadedAccountsByEmail.set(email, account);
      return { name: account.name, id: 1, success: true };
    });
    const failed = results.filter((item) => !item.success).length;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, message: "success", data: { success: results.length - failed, failed, results } }));
    return;
  }
  if (req.method === "GET" && req.url?.startsWith("/api/v1/admin/accounts?")) {
    const requestUrl = new URL(req.url, sub2apiUrl);
    const status = requestUrl.searchParams.get("status");
    if (requestUrl.searchParams.has("search")) accountLookups.search += 1;
    else if (!status) accountLookups.list += 1;
    const searchFailure = accountSearchFailures.get(requestUrl.searchParams.get("search"));
    if (searchFailure) {
      res.writeHead(searchFailure === "malformed" ? 200 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify(searchFailure === "malformed" ? { code: 0, data: { ok: true } } : { message: "account search unavailable" }));
      return;
    }
    const isCoolingDown = (account) => account.status === "active" && Date.parse(account.temp_unschedulable_until || "") > Date.now();
    const items = remoteErrorAccounts.filter((account) => (
      !status || (status === "temp_unschedulable" ? isCoolingDown(account) : account.status === status)
    ));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      code: 0,
      message: "success",
      data: { items, total: items.length, page: 1, page_size: 100, pages: 1 },
    }));
    return;
  }
  const detailMatch = /^\/api\/v1\/admin\/accounts\/(\d+)$/.exec(req.url || "");
  if (req.method === "GET" && detailMatch) {
    const accountId = Number(detailMatch[1]);
    const account = remoteErrorAccounts.find((item) => Number(item.id) === accountId);
    if (!account) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "account not found" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, message: "success", data: account }));
    return;
  }
  const updateMatch = /^\/api\/v1\/admin\/accounts\/(\d+)$/.exec(req.url || "");
  if (req.method === "PUT" && updateMatch) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const accountId = Number(updateMatch[1]);
    updatedRemoteAccounts.set(accountId, body);
    remoteErrorAccounts = remoteErrorAccounts.map((account) => (
      Number(account.id) === accountId ? { ...account, ...body } : account
    ));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, message: "success", data: { id: accountId } }));
    return;
  }
  const clearMatch = /^\/api\/v1\/admin\/accounts\/(\d+)\/clear-error$/.exec(req.url || "");
  if (req.method === "POST" && clearMatch) {
    const accountId = Number(clearMatch[1]);
    clearedRemoteAccountIds.add(accountId);
    clearRemoteCounts.set(accountId, (clearRemoteCounts.get(accountId) || 0) + 1);
    remoteErrorAccounts = remoteErrorAccounts.map((account) => (
      Number(account.id) === accountId
        ? { ...account, status: "active", error_message: "", temp_unschedulable_until: null, temp_unschedulable_reason: "" }
        : account
    ));
    if (failClearOnce.delete(accountId)) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "rate-limit cleanup failed after status recovery" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, message: "success", data: { id: accountId, status: "active" } }));
    return;
  }
  const schedulableMatch = /^\/api\/v1\/admin\/accounts\/(\d+)\/schedulable$/.exec(req.url || "");
  if (req.method === "POST" && schedulableMatch) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const accountId = Number(schedulableMatch[1]);
    scheduledRemoteAccounts.set(accountId, body.schedulable);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, message: "success", data: { id: accountId, schedulable: body.schedulable } }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ message: "not found" }));
});
await new Promise((resolve) => sub2api.listen(sub2apiPort, "127.0.0.1", resolve));
const child = spawn(process.execPath, [
  path.join(projectRoot, "src", "console-server.mjs"),
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    ONBOARDING_PROTOCOL_SCRIPT: path.join(projectRoot, "test", "mock-protocol-login.mjs"),
    TOSUB2_TLS_PROFILE: "chrome142",
    PROXY_CONNECTION_RETRY_BASE_MS: "1",
    SUB2API_AUTO_REPAIR_COOLDOWN_MS: "0",
    TOSUB2_MAC_CREDENTIAL_ROOT: path.join(outputRoot, "test-mac-credentials"),
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let logs = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => { logs = `${logs}${chunk}`.slice(-20_000); });
child.stderr.on("data", (chunk) => { logs = `${logs}${chunk}`.slice(-20_000); });
const childExit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

try {
  const bootstrap = await waitForJson(`${baseUrl}/api/bootstrap`);
  assert.equal(typeof bootstrap.token, "string");
  const headers = { "content-type": "application/json", "x-console-token": bootstrap.token };

  const pageResponse = await fetch(`${baseUrl}/`);
  assert.equal(pageResponse.status, 200);
  assert.match(pageResponse.headers.get("content-type") || "", /text\/html;\s*charset=utf-8/i);

  const mailRequestConfigResponse = await fetch(`${baseUrl}/api/mail-request-config`, {
    method: "POST",
    headers,
    body: JSON.stringify({ config: {
      method: "POST",
      url: `${baseUrl}/api/bootstrap`,
      headers: { Authorization: "Bearer private-mail-token", Referer: "https://mail.example/private" },
    } }),
  });
  const mailRequestConfigText = await mailRequestConfigResponse.text();
  assert.equal(mailRequestConfigResponse.status, 200, mailRequestConfigText);
  assert.deepEqual(JSON.parse(mailRequestConfigText).config, {
    method: "POST",
    urlConfigured: true,
    headerCount: 2,
  });

  const postMailSourceLines = [
    "post-body@example.com----eyJtYWlsYm94X2lkIjoiaWQtYSJ9",
    "post-password@example.com-----test-password-----opaque-account-body",
    '{"mailbox_id":"id-c"}----post-unordered@example.com----test-password-c',
  ];
  const postMailBatchResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: postMailSourceLines.join("\n") }),
  });
  const postMailBatchText = await postMailBatchResponse.text();
  assert.equal(postMailBatchResponse.status, 201, postMailBatchText);
  const postMailBatch = JSON.parse(postMailBatchText);
  assert.equal(postMailBatch.jobs.length, 3);
  assert.equal(postMailBatch.jobs.find((job) => job.email === "post-body@example.com").loginMode, "email_otp");
  assert.equal(postMailBatch.jobs.find((job) => job.email === "post-password@example.com").loginMode, "password");
  assert.equal(postMailBatch.jobs.find((job) => job.email === "post-unordered@example.com").loginMode, "password");
  postMailBatch.jobs.forEach((job) => assert.equal(job.autoEmailOtp, true));

  const postMailSourceResponse = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: postMailBatch.jobs.map((job) => job.id) }),
  });
  const postMailSourceText = await postMailSourceResponse.text();
  assert.equal(postMailSourceResponse.status, 200, postMailSourceText);
  const postMailSourceExport = postMailSourceText.replace(/^\uFEFF/, "").trim().split("\n").sort();
  assert.deepEqual(postMailSourceExport, [
    "post-body@example.com----eyJtYWlsYm94X2lkIjoiaWQtYSJ9",
    "post-password@example.com-----test-password-----opaque-account-body",
    'post-unordered@example.com----test-password-c----{"mailbox_id":"id-c"}',
  ].sort());

  const deletePostMailJobsResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: postMailBatch.jobs.map((job) => job.id) }),
  });
  assert.equal(deletePostMailJobsResponse.status, 200, await deletePostMailJobsResponse.text());

  const forbiddenMailHeaderResponse = await fetch(`${baseUrl}/api/mail-request-config`, {
    method: "POST",
    headers,
    body: JSON.stringify({ config: { method: "GET", headers: { Host: "mail.example" } } }),
  });
  assert.equal(forbiddenMailHeaderResponse.status, 400, await forbiddenMailHeaderResponse.text());

  const resetMailRequestConfigResponse = await fetch(`${baseUrl}/api/mail-request-config`, {
    method: "POST",
    headers,
    body: JSON.stringify({ config: { method: "GET", headers: {} } }),
  });
  assert.equal(resetMailRequestConfigResponse.status, 200, await resetMailRequestConfigResponse.text());

  const createdResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "cross-platform@example.com" }),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.created, true);
  assert.equal(created.job.lastOperationType, "initial_authorization");
  assert.ok(Date.parse(created.job.lastOperationAt));
  const jobId = created.job.id;

  let job = await waitForJob(headers, jobId, (value) => value.status === "completed");
  assert.equal(job.canDownload, true);

  const downloadResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/download`, { headers });
  assert.equal(downloadResponse.status, 200);
  const download = await downloadResponse.json();
  assert.equal(download.type, "sub2api-data");
  assert.equal(download.accounts?.[0]?.credentials?.email, "cross-platform@example.com");

  const regenerateResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/regenerate`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(regenerateResponse.status, 200);
  job = await waitForJob(headers, jobId, (value) => value.status === "completed" && value.attempt >= 2);
  assert.equal(job.canDownload, true);
  assert.equal(job.lastOperationType, "reauthorize");

  const refreshedResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/download`, { headers });
  const refreshed = await refreshedResponse.json();
  assert.match(refreshed.accounts?.[0]?.credentials?.access_token || "", /^refreshed-access-/);
  assert.equal(refreshed.accounts[0].credentials.expires_at, mockTokenExpiresAt, "下载旧导入文件时应补上令牌过期时间");

  const profileResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "account-profile@example.com" }),
  });
  assert.equal(profileResponse.status, 201);
  const profileCreated = await profileResponse.json();
  const profileJob = await waitForJob(headers, profileCreated.job.id, (value) => value.status === "completed");
  assert.equal(profileJob.canDownload, true);

  const setupTotpResponse = await fetch(`${baseUrl}/api/jobs/${profileJob.id}/setup-2fa`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(setupTotpResponse.status, 200, await setupTotpResponse.text());
  const totpCompleted = await waitForJob(
    headers,
    profileJob.id,
    (value) => value.status === "completed" && value.hasTotpKey,
  );
  assert.equal(totpCompleted.canDownload, true);
  assert.equal(totpCompleted.lastOperationType, "setup_2fa");
  assert.equal(totpCompleted.totpSetupSecret, null);
  const setupLogs = await fetch(`${baseUrl}/api/jobs/${profileJob.id}/logs`, { headers }).then((response) => response.json());
  assert.match(setupLogs.logs, /Generated a current 6-digit activation code/);
  assert.doesNotMatch(setupLogs.logs, /NB2W45DFOIZAQWER/);
  const downloadAfterTotp = await fetch(`${baseUrl}/api/jobs/${profileJob.id}/download`, { headers });
  assert.equal(downloadAfterTotp.status, 200);

  const batchTotpResponse = await fetch(`${baseUrl}/api/jobs/setup-2fa-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [jobId, profileJob.id] }),
  });
  const batchTotpText = await batchTotpResponse.text();
  assert.equal(batchTotpResponse.status, 200, batchTotpText);
  const batchTotp = JSON.parse(batchTotpText);
  assert.equal(batchTotp.started, 1);
  assert.equal(batchTotp.skipped, 1);
  await waitForJob(headers, jobId, (value) => value.status === "completed" && value.hasTotpKey);
  const updatedSourceResponse = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [jobId] }),
  });
  assert.equal(updatedSourceResponse.status, 200);
  assert.equal(
    (await updatedSourceResponse.text()).replace(/^\uFEFF/, "").trim(),
    "cross-platform@example.com--------NB2W45DFOIZAQWER",
  );
  const reimportUpdatedSourceResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "cross-platform@example.com--------NB2W45DFOIZAQWER" }),
  });
  const reimportUpdatedSourceText = await reimportUpdatedSourceResponse.text();
  assert.equal(reimportUpdatedSourceResponse.status, 201, reimportUpdatedSourceText);
  const reimportUpdatedSource = JSON.parse(reimportUpdatedSourceText);
  assert.equal(reimportUpdatedSource.jobs[0].email, "cross-platform@example.com");
  assert.equal(reimportUpdatedSource.created, 0);
  assert.equal(reimportUpdatedSource.updated, 1);
  assert.equal(reimportUpdatedSource.jobs[0].hasTotpKey, true);

  const reloginResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/relogin`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(reloginResponse.status, 200, await reloginResponse.text());
  const reloggedJob = await waitForJob(
    headers,
    jobId,
    (value) => value.status === "completed" && value.canForceRelogin,
  );
  assert.equal(reloggedJob.hasTotpKey, true);
  assert.equal(reloggedJob.lastOperationType, "relogin");
  const reloginLogs = await fetch(`${baseUrl}/api/jobs/${jobId}/logs`, { headers }).then((response) => response.json());
  assert.match(reloginLogs.logs, /\[relogin\].*跳过刷新令牌并强制重新登录/);

  const mfaPromptResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "mfa-prompt@example.com" }),
  });
  assert.equal(mfaPromptResponse.status, 201);
  const mfaPromptJobId = (await mfaPromptResponse.json()).job.id;
  const mfaPromptJob = await waitForJob(headers, mfaPromptJobId, (value) => value.status === "mfa_otp");
  assert.equal(mfaPromptJob.prompt, "请输入 6 位 2FA 验证码");
  const mfaInputResponse = await fetch(`${baseUrl}/api/jobs/${mfaPromptJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "mfa_otp", value: "123456" }),
  });
  assert.equal(mfaInputResponse.status, 200, await mfaInputResponse.text());
  await waitForJob(headers, mfaPromptJobId, (value) => value.status === "completed");

  const wrongEmailOtpResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "wrong-email-otp-console@example.com" }),
  });
  assert.equal(wrongEmailOtpResponse.status, 201);
  const wrongEmailOtpJobId = (await wrongEmailOtpResponse.json()).job.id;
  await waitForJob(headers, wrongEmailOtpJobId, (value) => value.status === "email_otp");
  const wrongEmailOtpInput = await fetch(`${baseUrl}/api/jobs/${wrongEmailOtpJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "email_otp", value: "000000" }),
  });
  assert.equal(wrongEmailOtpInput.status, 200, await wrongEmailOtpInput.text());
  const retryEmailOtpJob = await waitForJob(
    headers,
    wrongEmailOtpJobId,
    (value) => value.status === "email_otp" && /验证码错误/.test(value.prompt || ""),
  );
  assert.equal(retryEmailOtpJob.prompt, "邮箱验证码错误，请重新输入或重新发送");
  const correctEmailOtpInput = await fetch(`${baseUrl}/api/jobs/${wrongEmailOtpJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "email_otp", value: "123456" }),
  });
  assert.equal(correctEmailOtpInput.status, 200, await correctEmailOtpInput.text());
  const manuallyVerifiedJob = await waitForJob(headers, wrongEmailOtpJobId, (value) => value.status === "completed");
  assert.equal(manuallyVerifiedJob.autoRepairEligible, false);
  assert.match(manuallyVerifiedJob.autoRepairEligibilityReason, /手动输入/);

  // 密码和 2FA 自动通过后又要求邮箱验证码：必须停在可以输入的状态。
  const extraEmailResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "extra-email-console@example.com",
      password: "saved-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    }),
  });
  const extraEmailText = await extraEmailResponse.text();
  assert.equal(extraEmailResponse.status, 201, extraEmailText);
  const extraEmailJobId = JSON.parse(extraEmailText).job.id;
  const extraEmailJob = await waitForJob(headers, extraEmailJobId, (value) => value.status === "email_otp");
  assert.equal(extraEmailJob.prompt, "登录还需要邮箱验证码，请输入邮箱里最新收到的一封");
  const extraEmailInput = await fetch(`${baseUrl}/api/jobs/${extraEmailJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "email_otp", value: "123456" }),
  });
  assert.equal(extraEmailInput.status, 200, await extraEmailInput.text());
  const extraEmailDone = await waitForJob(headers, extraEmailJobId, (value) => value.status === "completed");
  assert.equal(extraEmailDone.autoRepairEligible, true, "只有邮箱验证码是手动填的，密码和 2FA 仍可自动登录");
  assert.match(extraEmailDone.autoRepairEligibilityReason, /需要邮箱验证码时等待用户填写/);
  const deleteExtraEmailResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [extraEmailJobId] }),
  });
  assert.equal(deleteExtraEmailResponse.status, 200, await deleteExtraEmailResponse.text());

  // 导入时带收码地址：同样的验证码步骤要自动完成，不能停下来等人填，也不能误用更早那封。
  const mailCodeUrl = `${sub2apiUrl}/mail/getcode?id=extra-email-console@example.com`;
  const invalidMailUrlResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "extra-email-console@example.com", password: "saved-test-password", mailApiUrl: "mail.example" }),
  });
  assert.equal(invalidMailUrlResponse.status, 400);
  assert.match((await invalidMailUrlResponse.json()).error, /收码地址必须是有效的/);
  const autoMailResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: `extra-email-console@example.com----saved-test-password----JBSWY3DPEHPK3PXP----${mailCodeUrl}` }),
  });
  const autoMailText = await autoMailResponse.text();
  assert.equal(autoMailResponse.status, 201, autoMailText);
  const autoMailJobId = JSON.parse(autoMailText).jobs[0].id;
  assert.equal(JSON.parse(autoMailText).jobs[0].autoEmailOtp, true);
  const autoMailDone = await waitForJob(headers, autoMailJobId, (value) => value.status === "completed");
  assert.equal(autoMailDone.autoRepairEligible, true);
  assert.match(autoMailDone.autoRepairEligibilityReason, /全自动完成/);
  const autoMailLogs = (await (await fetch(`${baseUrl}/api/jobs/${autoMailJobId}/logs`, { headers })).json()).logs;
  assert.match(autoMailLogs, /已从收码接口自动取得新验证码并提交/);
  assert.equal(autoMailLogs.includes("/mail/getcode"), false, "日志不应包含收码地址");
  const reimportWithoutMailUrl = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "extra-email-console@example.com----changed-test-password----JBSWY3DPEHPK3PXP" }),
  });
  const reimportWithoutMailText = await reimportWithoutMailUrl.text();
  assert.equal(reimportWithoutMailUrl.status, 201, reimportWithoutMailText);
  const reimportedMailJob = JSON.parse(reimportWithoutMailText).jobs[0];
  assert.deepEqual([reimportedMailJob.id, reimportedMailJob.autoEmailOtp], [autoMailJobId, true], "没写收码地址时应保留原来的");
  assert.equal(reimportedMailJob.status, "completed", "更新已完成账号的资料不应重新登录");
  const deleteAutoMailResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [autoMailJobId] }),
  });
  assert.equal(deleteAutoMailResponse.status, 200, await deleteAutoMailResponse.text());

  const phoneFallbackResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "phone@example.com" }),
  });
  const phoneFallbackText = await phoneFallbackResponse.text();
  assert.equal(phoneFallbackResponse.status, 201, phoneFallbackText);
  const phoneFallbackJobId = JSON.parse(phoneFallbackText).job.id;
  await waitForJob(headers, phoneFallbackJobId, (value) => value.status === "phone");
  const firstPhoneInput = await fetch(`${baseUrl}/api/jobs/${phoneFallbackJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone", value: "+60111111111" }),
  });
  assert.equal(firstPhoneInput.status, 200, await firstPhoneInput.text());
  const changePhoneJob = await waitForJob(
    headers,
    phoneFallbackJobId,
    (value) => value.status === "phone" && /更换手机号/.test(value.prompt || ""),
  );
  assert.equal(changePhoneJob.attempt, 1, "a phone-specific fallback error must not restart account login");
  assert.equal(changePhoneJob.restartRequired, false);
  assert.match(changePhoneJob.phoneError || "", /手机号触发了风控/);
  const secondPhoneInput = await fetch(`${baseUrl}/api/jobs/${phoneFallbackJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone", value: "+60122222222" }),
  });
  assert.equal(secondPhoneInput.status, 200, await secondPhoneInput.text());
  await waitForJob(headers, phoneFallbackJobId, (value) => value.status === "phone_otp");
  const phoneOtpInput = await fetch(`${baseUrl}/api/jobs/${phoneFallbackJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone_otp", value: "123456" }),
  });
  assert.equal(phoneOtpInput.status, 200, await phoneOtpInput.text());
  await waitForJob(headers, phoneFallbackJobId, (value) => value.status === "completed");

  const batchReloginResponse = await fetch(`${baseUrl}/api/jobs/relogin-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [jobId, profileJob.id] }),
  });
  const batchReloginText = await batchReloginResponse.text();
  assert.equal(batchReloginResponse.status, 200, batchReloginText);
  const batchRelogin = JSON.parse(batchReloginText);
  assert.equal(batchRelogin.started, 2);
  assert.equal(batchRelogin.skipped, 0);
  await Promise.all([jobId, profileJob.id].map((id) => (
    waitForJob(headers, id, (value) => value.status === "completed" && value.canForceRelogin)
  )));

  const addPasswordResponse = await fetch(`${baseUrl}/api/jobs/${jobId}/add-password`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(addPasswordResponse.status, 200, await addPasswordResponse.text());
  await submitEmailOtp(headers, jobId);
  await submitEmailOtp(headers, jobId);
  const passwordAddedJob = await waitForJob(
    headers,
    jobId,
    (value) => value.status === "completed" && value.passwordAddedAt,
  );
  assert.equal(passwordAddedJob.lastOperationType, "add_password");
  assert.equal(passwordAddedJob.passwordAddError, null);
  assert.equal(passwordAddedJob.canAddPassword, false);

  const passwordSourceResponse = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [jobId] }),
  });
  const passwordSourceText = await passwordSourceResponse.text();
  assert.equal(passwordSourceResponse.status, 200, passwordSourceText);
  const passwordSourceParts = passwordSourceText.replace(/^\uFEFF/, "").trim().split("----");
  assert.equal(passwordSourceParts[0], "cross-platform@example.com");
  assert.equal(passwordSourceParts[2], "NB2W45DFOIZAQWER");
  assert.equal(passwordSourceParts[1].length, 18);
  assert.match(passwordSourceParts[1], /[a-z]/);
  assert.match(passwordSourceParts[1], /[A-Z]/);
  assert.match(passwordSourceParts[1], /\d/);
  assert.match(passwordSourceParts[1], /[^A-Za-z0-9]/);

  const batchPasswordResponse = await fetch(`${baseUrl}/api/jobs/add-password-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [jobId, profileJob.id] }),
  });
  const batchPasswordText = await batchPasswordResponse.text();
  assert.equal(batchPasswordResponse.status, 200, batchPasswordText);
  const batchPassword = JSON.parse(batchPasswordText);
  assert.equal(batchPassword.started, 1);
  assert.equal(batchPassword.skipped, 1);
  await submitEmailOtp(headers, profileJob.id);
  await submitEmailOtp(headers, profileJob.id);
  const profilePasswordAdded = await waitForJob(
    headers,
    profileJob.id,
    (value) => value.status === "completed" && value.passwordAddedAt,
  );
  assert.equal(profilePasswordAdded.passwordAddError, null);
  assert.equal(profilePasswordAdded.canAddPassword, false);

  const incompleteAuthorizationResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "resume@example.com" }),
  });
  const incompleteAuthorizationText = await incompleteAuthorizationResponse.text();
  assert.equal(incompleteAuthorizationResponse.status, 201, incompleteAuthorizationText);
  const incompleteAuthorizationId = JSON.parse(incompleteAuthorizationText).job.id;
  const loginCompletedJob = await waitForJob(
    headers,
    incompleteAuthorizationId,
    (value) => value.status === "phone" && value.canAddPassword,
  );
  assert.equal(loginCompletedJob.canDownload, false);

  const incompletePasswordResponse = await fetch(`${baseUrl}/api/jobs/${incompleteAuthorizationId}/add-password`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(incompletePasswordResponse.status, 200, await incompletePasswordResponse.text());
  await submitEmailOtp(headers, incompleteAuthorizationId);
  const incompletePasswordAdded = await waitForJob(
    headers,
    incompleteAuthorizationId,
    (value) => value.status === "resume_available" && value.passwordAddedAt,
  );
  assert.equal(incompletePasswordAdded.canDownload, false);
  assert.equal(incompletePasswordAdded.canRetry, true);
  assert.equal(incompletePasswordAdded.canAddPassword, false);
  assert.equal(incompletePasswordAdded.loginMode, "password");
  assert.match(incompletePasswordAdded.prompt, /可以继续未完成的 Codex 授权/);
  const incompletePasswordLogs = await fetch(`${baseUrl}/api/jobs/${incompleteAuthorizationId}/logs`, { headers })
    .then((response) => response.json());
  assert.match(incompletePasswordLogs.logs, /Reusing verified login checkpoint/);

  const continueAuthorizationResponse = await fetch(`${baseUrl}/api/jobs/${incompleteAuthorizationId}/retry`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(continueAuthorizationResponse.status, 200, await continueAuthorizationResponse.text());
  await waitForJob(headers, incompleteAuthorizationId, (value) => value.status === "phone");
  const continuedPhoneResponse = await fetch(`${baseUrl}/api/jobs/${incompleteAuthorizationId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone", value: "+60123450000" }),
  });
  assert.equal(continuedPhoneResponse.status, 200, await continuedPhoneResponse.text());
  await waitForJob(headers, incompleteAuthorizationId, (value) => value.status === "phone_otp");
  const continuedPhoneOtpResponse = await fetch(`${baseUrl}/api/jobs/${incompleteAuthorizationId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone_otp", value: "123456" }),
  });
  assert.equal(continuedPhoneOtpResponse.status, 200, await continuedPhoneOtpResponse.text());
  await waitForJob(headers, incompleteAuthorizationId, (value) => value.status === "completed");

  const incompleteTotpResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "resume-phone@example.com" }),
  });
  const incompleteTotpText = await incompleteTotpResponse.text();
  assert.equal(incompleteTotpResponse.status, 201, incompleteTotpText);
  const incompleteTotpId = JSON.parse(incompleteTotpText).job.id;
  const totpLoginCompleted = await waitForJob(
    headers,
    incompleteTotpId,
    (value) => value.status === "phone" && value.canSetupTotp,
  );
  assert.equal(totpLoginCompleted.canDownload, false);

  const incompleteTotpSetupResponse = await fetch(`${baseUrl}/api/jobs/${incompleteTotpId}/setup-2fa`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(incompleteTotpSetupResponse.status, 200, await incompleteTotpSetupResponse.text());
  const incompleteTotpCompleted = await waitForJob(
    headers,
    incompleteTotpId,
    (value) => value.status === "resume_available" && value.hasTotpKey,
  );
  assert.equal(incompleteTotpCompleted.canDownload, false);
  assert.equal(incompleteTotpCompleted.canRetry, true);
  assert.equal(incompleteTotpCompleted.canSetupTotp, false);
  assert.match(incompleteTotpCompleted.prompt, /2FA 已设置.*继续未完成的 Codex 授权/);
  const incompleteTotpLogs = await fetch(`${baseUrl}/api/jobs/${incompleteTotpId}/logs`, { headers })
    .then((response) => response.json());
  assert.match(incompleteTotpLogs.logs, /Reusing verified login checkpoint/);

  const continueTotpAuthorizationResponse = await fetch(`${baseUrl}/api/jobs/${incompleteTotpId}/retry`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(continueTotpAuthorizationResponse.status, 200, await continueTotpAuthorizationResponse.text());
  await waitForJob(headers, incompleteTotpId, (value) => value.status === "phone");
  const continuedTotpPhoneResponse = await fetch(`${baseUrl}/api/jobs/${incompleteTotpId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone", value: "+60123450001" }),
  });
  assert.equal(continuedTotpPhoneResponse.status, 200, await continuedTotpPhoneResponse.text());
  await waitForJob(headers, incompleteTotpId, (value) => value.status === "phone_otp");
  const continuedTotpPhoneOtpResponse = await fetch(`${baseUrl}/api/jobs/${incompleteTotpId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone_otp", value: "123456" }),
  });
  assert.equal(continuedTotpPhoneOtpResponse.status, 200, await continuedTotpPhoneOtpResponse.text());
  await waitForJob(headers, incompleteTotpId, (value) => value.status === "completed");

  const groupsResponse = await fetch(`${baseUrl}/api/sub2api/options`, {
    method: "POST",
    headers,
    body: JSON.stringify({ config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key" } }),
  });
  assert.equal(groupsResponse.status, 200);
  assert.deepEqual(await groupsResponse.json(), {
    groups: [
      { id: 7, name: "测试号池", status: "active" },
      { id: 8, name: "备用号池", status: "active" },
    ],
    proxies: [{ id: 3, name: "测试代理", protocol: "http", host: "proxy.example", port: 8080, ipAddress: "203.0.113.10", status: "active" }],
  });

  // Resilient options fetch: /admin suffix stripped, unrelated invalid draft fields ignored, proxy failure doesn't drop groups, paginated groups fallback works
  mockSub2ApiFailProxies = true;
  mockSub2ApiPaginatedGroupsOnly = true;
  const resilientOptionsRes = await fetch(`${baseUrl}/api/sub2api/options`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      config: {
        baseUrl: `${sub2apiUrl}/admin/groups`,
        adminApiKey: "test-admin-key",
        concurrency: "not-a-number-yet",
      },
    }),
  });
  const resilientOptionsText = await resilientOptionsRes.text();
  assert.equal(resilientOptionsRes.status, 200, resilientOptionsText);
  const resilientOptions = JSON.parse(resilientOptionsText);
  assert.deepEqual(resilientOptions.groups, [{ id: 19, name: "分页号池", status: "active", platform: "openai" }]);
  assert.deepEqual(resilientOptions.proxies, []);
  assert.ok(Array.isArray(resilientOptions.warnings) && resilientOptions.warnings.length === 1);
  mockSub2ApiFailProxies = false;
  mockSub2ApiPaginatedGroupsOnly = false;

  const uploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id, "missing-job-is-filtered-by-selection-limit"],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7", "8"], proxyId: "3", concurrency: "10", loadFactor: "100", priority: "1", modelWhitelist: "gpt-5\ngpt-5-mini", codexFingerprintMode: "full" },
    }),
  });
  assert.equal(uploadResponse.status, 404);

  const validUploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7", "8"], proxyId: "3", concurrency: "10", loadFactor: "100", priority: "1", modelWhitelist: "gpt-5\ngpt-5-mini", codexFingerprintMode: "full" },
    }),
  });
  const validUploadText = await validUploadResponse.text();
  assert.equal(validUploadResponse.status, 200, validUploadText);
  const uploadResult = JSON.parse(validUploadText);
  assert.equal(uploadResult.uploaded, 1);
  assert.equal(uploadResult.result.success, 1);
  assert.deepEqual(uploadedAccounts[0].group_ids, [7, 8]);
  assert.equal(uploadedAccounts[0].proxy_id, 3);
  assert.equal(uploadedAccounts[0].concurrency, 10);
  assert.equal(uploadedAccounts[0].load_factor, 100);
  assert.equal(uploadedAccounts[0].priority, 1);
  assert.equal(uploadedAccounts[0].status, "active");
  assert.equal(uploadedAccounts[0].schedulable, true);
  assert.equal(uploadedAccounts[0].extra.codex_fingerprint_mode, "full");
  assert.deepEqual(uploadedAccounts[0].credentials.model_mapping, { "gpt-5": "gpt-5", "gpt-5-mini": "gpt-5-mini" });
  assert.equal(uploadedAccounts[0].credentials.email, "account-profile@example.com");

  // Multi-proxy pool round-robin: 3 accounts across 2 proxies -> [11, 12, 11], then next single uploads -> 12, 11
  const poolBatchIds = [profileJob.id, incompleteTotpId, jobId];
  const poolConfig = { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"], proxyIds: ["11", "12"] };
  const poolUpload1 = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: poolBatchIds, config: poolConfig }),
  });
  assert.equal(poolUpload1.status, 200, await poolUpload1.text());
  assert.deepEqual(
    uploadedAccounts.map((account) => account.proxy_id),
    [11, 12, 11],
    "3 accounts over 2-proxy pool should assign 1 proxy per account and wrap around in order",
  );

  const poolUpload2 = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [profileJob.id], config: poolConfig }),
  });
  assert.equal(poolUpload2.status, 200, await poolUpload2.text());
  assert.equal(uploadedAccounts[0].proxy_id, 12, "next single upload should continue round-robin at index 1");

  const poolUpload3 = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [profileJob.id], config: poolConfig }),
  });
  assert.equal(poolUpload3.status, 200, await poolUpload3.text());
  assert.equal(uploadedAccounts[0].proxy_id, 11, "subsequent upload should wrap back to first proxy");

  // Dynamic auto_all proxy pool: fetches fresh pool at each batch start and adapts when Sub2API rotates proxies
  mockSub2ApiProxies = [
    { id: 21, name: "PoolA-1", protocol: "socks5", host: "10.0.0.21", port: 443, status: "active" },
    { id: 99, name: "Disabled", protocol: "socks5", host: "10.0.0.99", port: 443, status: "disabled" },
    { id: 22, name: "PoolA-2", protocol: "socks5", host: "10.0.0.22", port: 443, status: "active" },
  ];
  const autoPoolConfig = { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"], proxyPoolMode: "auto_all" };
  const autoPoolUpload1 = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: poolBatchIds, config: autoPoolConfig }),
  });
  const autoPoolData1 = await autoPoolUpload1.json();
  assert.equal(autoPoolUpload1.status, 200);
  assert.equal(autoPoolData1.proxyPoolRefreshed, true);
  assert.equal(autoPoolData1.proxyPoolCount, 2);
  assert.deepEqual(
    uploadedAccounts.map((account) => account.proxy_id),
    [21, 22, 21],
    "auto_all should fetch active proxies at start and skip disabled proxies",
  );

  // Simulate Sub2API swapping out the entire proxy pool before the next batch
  mockSub2ApiProxies = [
    { id: 31, name: "PoolB-1", protocol: "socks5", host: "10.0.0.31", port: 443, status: "active" },
    { id: 32, name: "PoolB-2", protocol: "socks5", host: "10.0.0.32", port: 443, status: "active" },
    { id: 33, name: "PoolB-3", protocol: "socks5", host: "10.0.0.33", port: 443, status: "active" },
  ];
  const autoPoolUpload2 = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: poolBatchIds, config: autoPoolConfig }),
  });
  const autoPoolData2 = await autoPoolUpload2.json();
  assert.equal(autoPoolUpload2.status, 200);
  assert.equal(autoPoolData2.proxyPoolRefreshed, true);
  assert.equal(autoPoolData2.proxyPoolCount, 3);
  assert.deepEqual(
    uploadedAccounts.map((account) => account.proxy_id),
    [31, 32, 33],
    "next batch should automatically pull the replaced proxy pool without reconfiguring",
  );

  const legacyUploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key" },
    }),
  });
  assert.equal(legacyUploadResponse.status, 200, await legacyUploadResponse.text());
  assert.equal(uploadedAccounts[0].extra.codex_fingerprint_mode, "off", "旧配置未填写时应默认关闭指纹收敛 off");
  assert.equal(uploadedAccounts[0].credentials.auth_mode, "oauth", "上传凭据应带有 auth_mode=oauth");
  assert.equal(Object.hasOwn(uploadedAccounts[0].credentials, "organization_id"), false, "上传凭据不应带多余的 organization_id");
  assert.equal(uploadedAccounts[0].concurrency, 30, "并发数留空时应使用默认值 30，而不是导入文件里的旧值");
  assert.equal(uploadedAccounts[0].priority, 1);
  assert.equal(uploadedAccounts[0].rate_multiplier, 1);
  assert.equal(uploadedAccounts[0].group_rate_multiplier, 1);
  assert.equal(uploadedAccounts[0].auto_pause_on_expired, true);
  assert.equal(Object.hasOwn(uploadedAccounts[0], "load_factor"), false, "负载因子留空时不应写入");
  assert.equal(uploadedAccounts[0].extra.openai_request_timezone, "America/Los_Angeles");
  assert.deepEqual(uploadedAccounts[0].extra.model_whitelist_auto_sync, { enabled: true }, "上传时应默认开启自动同步模型白名单");
  assert.equal(SUB2API_DEFAULT_MODELS.length, 22);
  assert.deepEqual(uploadedAccounts[0].credentials.model_mapping, defaultModelMapping, "模型白名单留空时应使用默认列表");
  assert.equal(Object.hasOwn(uploadedAccounts[0].extra, "privacy_mode"), false, "privacy_mode 是后端执行结果，不应由上传方预设");
  assert.equal(Object.hasOwn(uploadedAccounts[0].extra, "openai_oauth_responses_websockets_v2_mode"), false, "不应硬编码关闭 websockets_v2");
  assert.equal(Object.hasOwn(uploadedAccounts[0].extra, "openai_oauth_responses_websockets_v2_enabled"), false);
  assert.equal(uploadedAccounts[0].extra.openai_long_context_billing_enabled, false);

  const unrestrictedModelsUploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", modelWhitelist: "*" },
    }),
  });
  assert.equal(unrestrictedModelsUploadResponse.status, 200, await unrestrictedModelsUploadResponse.text());
  assert.equal(Object.hasOwn(uploadedAccounts[0].credentials, "model_mapping"), false, "填写 * 时不应限制模型");

  const disabledFingerprintUploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", codexFingerprintMode: "off" },
    }),
  });
  assert.equal(disabledFingerprintUploadResponse.status, 200, await disabledFingerprintUploadResponse.text());
  assert.equal(uploadedAccounts[0].extra.codex_fingerprint_mode, "off", "关闭模式必须显式写入，不能退回默认值");

  const invalidFingerprintUploadResponse = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [profileJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", codexFingerprintMode: "invalid" },
    }),
  });
  assert.equal(invalidFingerprintUploadResponse.status, 400, await invalidFingerprintUploadResponse.text());

  // 手动上传：已有同邮箱账号时更新，没有时新建，查询失败时不新建
  const manualSyncUpload = async (ids) => {
    uploadedAccounts = [];
    updatedRemoteAccounts.clear();
    const response = await fetch(`${baseUrl}/api/sub2api/upload`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ids,
        config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["8"], concurrency: "50" },
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const existingManualAccount = {
    id: 902,
    platform: "openai",
    status: "active",
    group_ids: [7],
    concurrency: 44,
    credentials: { email: "account-profile@example.com", access_token: "old-token", expires_at: "2020-01-01T00:00:00Z" },
    extra: { email: "account-profile@example.com", codex_7d_used_percent: 12 },
  };
  remoteErrorAccounts = [existingManualAccount];
  const mixedManualUpload = await manualSyncUpload([profileJob.id, jobId]);
  assert.equal(mixedManualUpload.status, 200, JSON.stringify(mixedManualUpload.body));
  assert.deepEqual(
    [mixedManualUpload.body.uploaded, mixedManualUpload.body.created, mixedManualUpload.body.updated, mixedManualUpload.body.failed],
    [2, 1, 1, 0],
  );
  assert.equal(uploadedAccounts.length, 1, "手动上传不应重复新建已有账号");
  assert.notEqual(uploadedAccounts[0].credentials.email, "account-profile@example.com");
  assert.equal(uploadedAccounts[0].concurrency, 50);
  assert.equal(uploadedAccounts[0].credentials.expires_at, mockTokenExpiresAt, "新建账号时应带上令牌过期时间");
  const manuallyUpdated = updatedRemoteAccounts.get(902);
  assert.ok(manuallyUpdated, "手动上传应更新已有账号");
  assert.notEqual(manuallyUpdated.credentials.access_token, "old-token");
  assert.equal(manuallyUpdated.credentials.expires_at, mockTokenExpiresAt, "更新已有账号时应换成新令牌的过期时间");
  assert.equal(Object.hasOwn(manuallyUpdated, "concurrency"), false, "手动上传更新已有账号时不应改动并发数");
  assert.equal(Object.hasOwn(manuallyUpdated, "group_ids"), false, "手动上传更新已有账号时不应改动分组");
  assert.equal(manuallyUpdated.extra.codex_7d_used_percent, 12);
  assert.deepEqual(manuallyUpdated.credentials.model_mapping, defaultModelMapping);

  accountSearchFailures.set("account-profile@example.com", "error");
  const partlyFailedUpload = await manualSyncUpload([profileJob.id, jobId]);
  assert.equal(partlyFailedUpload.status, 200, JSON.stringify(partlyFailedUpload.body));
  assert.deepEqual(
    [partlyFailedUpload.body.uploaded, partlyFailedUpload.body.created, partlyFailedUpload.body.updated, partlyFailedUpload.body.failed],
    [1, 1, 0, 1],
  );
  assert.match(partlyFailedUpload.body.result.results[0].error, /查询 Sub2API 已有账号失败，未新建账号/);
  assert.equal(uploadedAccounts.length, 1, "查询失败的账号不应新建，其余账号照常上传");
  for (const failure of ["error", "malformed"]) {
    accountSearchFailures.set("account-profile@example.com", failure);
    const failedUpload = await manualSyncUpload([profileJob.id]);
    assert.equal(failedUpload.status, 502, JSON.stringify(failedUpload.body));
    assert.match(failedUpload.body.error, /查询 Sub2API 已有账号失败，未新建账号/);
    assert.equal(uploadedAccounts.length + updatedRemoteAccounts.size, 0, "查询失败时不应新建或更新账号");
  }
  accountSearchFailures.clear();
  remoteErrorAccounts = [];
  updatedRemoteAccounts.clear();
  clearedRemoteAccountIds.clear();
  scheduledRemoteAccounts.clear();

  // 钥匙串出错只影响当前账号，其他账号照常处理（用损坏的凭据文件模拟，仅 macOS）
  if (process.platform === "darwin") {
    const credentialRoot = path.join(outputRoot, "test-mac-credentials");
    const credentialFile = (email) => path.join(credentialRoot, `${crypto.createHash("sha256").update(email).digest("hex")}.enc`);
    const postJson = async (pathname, body) => {
      const response = await fetch(`${baseUrl}${pathname}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    await fs.mkdir(credentialRoot, { recursive: true });
    await fs.writeFile(credentialFile("keychain-bad@example.com"), "{}");
    const partialImport = await postJson("/api/jobs/batch", {
      text: ["keychain-one", "keychain-bad", "keychain-two"].map((name) => `${name}@example.com----test-pass-123`).join("\n"),
    });
    assert.equal(partialImport.status, 201, JSON.stringify(partialImport.body));
    assert.equal(partialImport.body.created, 2);
    assert.deepEqual(partialImport.body.credentialFailures.map((item) => item.email), ["keychain-bad@example.com"]);
    assert.match(partialImport.body.credentialFailures[0].error, /加密密钥无法读取/);
    const failedImport = await postJson("/api/jobs/batch", { text: "keychain-bad@example.com----test-pass-123" });
    assert.equal(failedImport.status, 500, "没有任何账号成功时应整体报错");

    const [firstJob, secondJob] = partialImport.body.jobs;
    for (const job of [firstJob, secondJob]) {
      await waitForJob(headers, job.id, (value) => value.status === "completed", job.email);
    }
    await fs.rm(credentialFile(firstJob.email));
    await fs.mkdir(credentialFile(firstJob.email));
    const partialRelogin = await postJson("/api/jobs/relogin-batch", { ids: [firstJob.id, secondJob.id], proxyUrl: "" });
    assert.equal(partialRelogin.status, 200, JSON.stringify(partialRelogin.body));
    assert.deepEqual([partialRelogin.body.started, partialRelogin.body.skipped], [1, 0]);
    assert.deepEqual(partialRelogin.body.credentialFailures.map((item) => item.email), [firstJob.email]);
    await waitForJob(headers, secondJob.id, (value) => value.status === "completed" && value.attempt >= 2, secondJob.email);

    const partialDelete = await postJson("/api/jobs/delete-batch", { ids: [firstJob.id, secondJob.id] });
    assert.equal(partialDelete.status, 200, JSON.stringify(partialDelete.body));
    assert.equal(partialDelete.body.deleted, 2);
    assert.deepEqual(partialDelete.body.credentialFailures.map((item) => item.email), [firstJob.email]);
    assert.equal(child.exitCode, null, "钥匙串出错后服务应继续运行");
  }

  uploadedAccounts = [];
  const autoUploadBatchResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: "auto-upload-new@example.com----auto-pass-123----JBSWY3DPEHPK3PXP\naccount-profile@example.com",
      autoUploadSub2Api: true,
      sub2apiConfig: {
        baseUrl: sub2apiUrl,
        adminApiKey: "test-admin-key",
        groupIds: ["7"],
        codexFingerprintMode: "session",
      },
    }),
  });
  const autoUploadBatchText = await autoUploadBatchResponse.text();
  assert.equal(autoUploadBatchResponse.status, 201, autoUploadBatchText);
  const autoUploadBatch = JSON.parse(autoUploadBatchText);
  assert.equal(autoUploadBatch.created, 1);
  assert.equal(autoUploadBatch.updated, 1);
  const autoUploadNewJob = autoUploadBatch.jobs.find((item) => item.email === "auto-upload-new@example.com");
  const autoUploadExistingJob = autoUploadBatch.jobs.find((item) => item.email === "account-profile@example.com");
  assert.ok(autoUploadNewJob);
  assert.equal(autoUploadExistingJob.autoUploadSub2Api, false, "已有账号不应挂载新建自动上传");
  const autoUploadedJob = await waitForJob(
    headers,
    autoUploadNewJob.id,
    (value) => value.status === "completed" && value.autoUploadStatus === "uploaded",
  );
  assert.equal(autoUploadedJob.autoUploadSub2Api, false);
  assert.equal(autoUploadedJob.autoUploadError, null);
  assert.equal(uploadedAccounts.length, 1);
  assert.equal(uploadedAccounts[0].credentials.email, "auto-upload-new@example.com");
  assert.deepEqual(uploadedAccounts[0].group_ids, [7]);
  const autoUploadMetaText = await fs.readFile(path.join(outputRoot, autoUploadNewJob.id, "job-meta.json"), "utf8");
  assert.doesNotMatch(autoUploadMetaText, /test-admin-key/, "管理员 API Key 不得写入 job-meta.json");

  // Relogin auto-upload: when account already exists in Sub2API, update in-place instead of duplicating
  uploadedAccounts = [];
  updatedRemoteAccounts.clear();
  clearedRemoteAccountIds.clear();
  scheduledRemoteAccounts.clear();
  remoteErrorAccounts = [{
    id: 901,
    platform: "openai",
    status: "error",
    group_ids: [7],
    concurrency: 10,
    priority: 5,
    rate_multiplier: 2,
    credentials: { email: "auto-upload-new@example.com", access_token: "old-token" },
    extra: {
      email: "auto-upload-new@example.com",
      codex_7d_used_percent: 42,
      openai_long_context_billing_enabled: true,
      openai_request_timezone: "Asia/Tokyo",
      model_whitelist_auto_sync: { enabled: false },
      privacy_mode: "training_off",
    },
  }];
  const reloginAutoUploadResponse = await fetch(`${baseUrl}/api/jobs/${autoUploadNewJob.id}/relogin`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      autoUploadSub2Api: true,
      sub2apiConfig: {
        baseUrl: sub2apiUrl,
        adminApiKey: "test-admin-key",
        groupIds: ["7"],
        concurrency: "50",
        codexFingerprintMode: "session",
      },
    }),
  });
  assert.equal(reloginAutoUploadResponse.status, 200, await reloginAutoUploadResponse.text());
  const reloginAutoUploadedJob = await waitForJob(
    headers,
    autoUploadNewJob.id,
    (value) => value.status === "completed" && value.attempt >= 2 && value.autoUploadStatus === "uploaded",
  );
  assert.equal(reloginAutoUploadedJob.autoUploadSub2Api, false);
  assert.equal(uploadedAccounts.length, 0, "Sub2API 已有该账号时重登应走覆盖更新而非重复新建");
  assert.equal(updatedRemoteAccounts.has(901), true);
  const autoUpdatedRemote = updatedRemoteAccounts.get(901);
  assert.equal(autoUpdatedRemote.extra.codex_7d_used_percent, 42, "覆盖更新应保留原有远程用量字段");
  assert.equal(autoUpdatedRemote.extra.privacy_mode, "training_off", "覆盖更新应保留后端写回的隐私状态");
  assert.equal(Object.hasOwn(autoUpdatedRemote, "group_ids"), false, "覆盖更新不应改动远程分组");
  assert.equal(Object.hasOwn(autoUpdatedRemote, "concurrency"), false, "自动上传更新已有账号时不应改动并发数，即使设置里填写了并发数");
  assert.deepEqual(autoUpdatedRemote.credentials.model_mapping, defaultModelMapping, "自动上传应给已有账号套用默认模型白名单");
  assert.equal(autoUpdatedRemote.priority, 1);
  assert.equal(autoUpdatedRemote.rate_multiplier, 1);
  assert.equal(autoUpdatedRemote.group_rate_multiplier, 1);
  assert.equal(autoUpdatedRemote.auto_pause_on_expired, true);
  assert.equal(Object.hasOwn(autoUpdatedRemote, "load_factor"), false, "负载因子留空时不应写入");
  assert.equal(autoUpdatedRemote.extra.openai_long_context_billing_enabled, false);
  assert.equal(autoUpdatedRemote.extra.openai_request_timezone, "America/Los_Angeles");
  assert.deepEqual(autoUpdatedRemote.extra.model_whitelist_auto_sync, { enabled: true }, "自动上传应给已有账号开启自动同步模型白名单");
  assert.equal(autoUpdatedRemote.extra.codex_fingerprint_mode, "session", "设置里填写的值应优先于默认值");
  assert.equal(clearedRemoteAccountIds.has(901), true);
  assert.equal(scheduledRemoteAccounts.get(901), true);

  updatedRemoteAccounts.clear();
  accountSearchFailures.set("auto-upload-new@example.com", "error");
  const searchFailedReloginResponse = await fetch(`${baseUrl}/api/jobs/${autoUploadNewJob.id}/relogin`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      autoUploadSub2Api: true,
      sub2apiConfig: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"] },
    }),
  });
  assert.equal(searchFailedReloginResponse.status, 200, await searchFailedReloginResponse.text());
  const searchFailedJob = await waitForJob(
    headers,
    autoUploadNewJob.id,
    (value) => value.status === "completed" && value.attempt >= 3 && value.autoUploadStatus === "failed",
  );
  assert.match(searchFailedJob.autoUploadError, /查询 Sub2API 已有账号失败，未新建账号/);
  assert.equal(uploadedAccounts.length, 0, "自动上传查询已有账号失败时不应新建");
  assert.equal(updatedRemoteAccounts.size, 0);
  accountSearchFailures.clear();
  remoteErrorAccounts = [];

  // 自动上传失败后，手动上传成功应变回已上传，并离开失败列表
  const failedListIds = async () => {
    const response = await fetch(`${baseUrl}/api/jobs?statusFilter=failed`, { headers });
    return (await response.json()).jobs.map((item) => item.id);
  };
  const readJob = (id, email) => waitForJob(headers, id, () => true, email);
  assert.ok((await failedListIds()).includes(autoUploadNewJob.id));
  accountCreateFailures.add("auto-upload-new@example.com");
  const rejectedManualUpload = await manualSyncUpload([autoUploadNewJob.id, profileJob.id]);
  assert.deepEqual([rejectedManualUpload.body.uploaded, rejectedManualUpload.body.failed], [1, 1], "单个账号新建失败不应算作成功");
  assert.match(rejectedManualUpload.body.result.results[0].error, /account create rejected/);
  assert.equal((await readJob(autoUploadNewJob.id, "auto-upload-new@example.com")).autoUploadStatus, "failed");
  assert.equal((await readJob(profileJob.id, "account-profile@example.com")).autoUploadStatus, "uploaded");
  accountCreateFailures.clear();
  assert.equal((await manualSyncUpload([autoUploadNewJob.id])).body.uploaded, 1);
  const manuallyUploadedJob = await readJob(autoUploadNewJob.id, "auto-upload-new@example.com");
  assert.deepEqual(
    [manuallyUploadedJob.autoUploadStatus, manuallyUploadedJob.autoUploadError, manuallyUploadedJob.prompt],
    ["uploaded", null, "授权完成，已手动上传到 Sub2API"],
  );
  assert.ok(manuallyUploadedJob.autoUploadedAt);
  assert.equal((await failedListIds()).includes(autoUploadNewJob.id), false, "手动上传成功后不应留在失败列表");
  const manualUploadMeta = JSON.parse(await fs.readFile(path.join(outputRoot, autoUploadNewJob.id, "job-meta.json"), "utf8"));
  assert.deepEqual([manualUploadMeta.auto_upload_status, manualUploadMeta.auto_upload_error], ["uploaded", null]);

  // 批量自动上传：等同批账号都登录完，只读一次列表、只发一个新建请求；遇到 429 时等待后重试
  const batchUploadEmail = (name) => `${name}@example.com`;
  const slowBatchEmail = batchUploadEmail("slow-login-batch");
  const batchUploadEmails = [
    ...Array.from({ length: 6 }, (_, index) => batchUploadEmail(`batch-upload-${index + 1}`)),
    slowBatchEmail,
  ];
  remoteErrorAccounts = [{
    id: 903,
    platform: "openai",
    status: "active",
    group_ids: [7],
    credentials: { email: batchUploadEmails[1], access_token: "old-token" },
    extra: {},
  }];
  updatedRemoteAccounts.clear();
  uploadedAccounts = [];
  batchCreateSizes = [];
  accountLookups.list = 0;
  accountLookups.search = 0;
  accountCreateFailures.add(batchUploadEmails[2]);
  const batchUploadResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: [
        ...batchUploadEmails.map((email) => `${email}----pass-123----JBSWY3DPEHPK3PXP`),
        "batch-mfa-prompt@example.com----pass-123",
      ].join("\n"),
      autoUploadSub2Api: true,
      sub2apiConfig: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"] },
    }),
  });
  const batchUploadJobs = (await batchUploadResponse.json()).jobs;
  assert.equal(batchUploadJobs.length, 8);
  const batchJobByEmail = new Map(batchUploadJobs.map((item) => [item.email, item]));
  const batchJob = (email, predicate) => waitForJob(headers, batchJobByEmail.get(email).id, predicate, email);
  rateLimitedRequests = 2;
  const waitingUploadJob = await batchJob(batchUploadEmails[0], (value) => value.autoUploadWaiting);
  assert.match(waitingUploadJob.prompt, /等同批账号登录完后一起上传/);
  assert.equal(batchCreateSizes.length, 0, "同批账号还在登录时不应开始上传");
  await batchJob("batch-mfa-prompt@example.com", (value) => value.status === "mfa_otp");
  for (const email of batchUploadEmails) {
    const expected = email === batchUploadEmails[2] ? "failed" : "uploaded";
    await batchJob(email, (value) => value.status === "completed" && value.autoUploadStatus === expected);
  }
  assert.deepEqual(batchCreateSizes, [6], "同批新账号应合并成一个新建请求，等待输入的账号不应挡住上传");
  assert.deepEqual([accountLookups.list, accountLookups.search], [1, 0], "批量上传只应读取一次账号列表");
  assert.equal(rateLimitedRequests, 0, "遇到 429 后应自动重试");
  assert.ok(updatedRemoteAccounts.has(903), "已有账号应更新而不是新建");
  assert.match((await batchJob(batchUploadEmails[1], () => true)).prompt, /已自动更新到 Sub2API/);
  assert.match((await batchJob(batchUploadEmails[2], () => true)).autoUploadError, /account create rejected/);
  accountCreateFailures.clear();
  remoteErrorAccounts = [];
  const deleteBatchUploadResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: batchUploadJobs.map((item) => item.id) }),
  });
  assert.equal(deleteBatchUploadResponse.status, 200, await deleteBatchUploadResponse.text());
  updatedRemoteAccounts.clear();
  clearedRemoteAccountIds.clear();
  scheduledRemoteAccounts.clear();

  const deleteAutoUploadResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [autoUploadNewJob.id] }),
  });
  assert.equal(deleteAutoUploadResponse.status, 200, await deleteAutoUploadResponse.text());

  // Free plan guard: relogin automatically up to 3 times; upload once non-free, skip if still free after 3 relogins
  uploadedAccounts = [];
  const freeBatchResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: [
        "free-then-business@example.com----pass-123----JBSWY3DPEHPK3PXP",
        "always-free@example.com----pass-456----JBSWY3DPEHPK3PXP",
      ].join("\n"),
      autoUploadSub2Api: true,
      sub2apiConfig: {
        baseUrl: sub2apiUrl,
        adminApiKey: "test-admin-key",
        groupIds: ["7"],
        codexFingerprintMode: "session",
      },
    }),
  });
  const freeBatchText = await freeBatchResponse.text();
  assert.equal(freeBatchResponse.status, 201, freeBatchText);
  const freeBatch = JSON.parse(freeBatchText);
  const freeThenBizJob = freeBatch.jobs.find((item) => item.email === "free-then-business@example.com");
  const alwaysFreeJob = freeBatch.jobs.find((item) => item.email === "always-free@example.com");
  assert.ok(freeThenBizJob);
  assert.ok(alwaysFreeJob);

  const freeThenBizDone = await waitForJob(
    headers,
    freeThenBizJob.id,
    (value) => value.status === "completed" && value.autoUploadStatus === "uploaded",
  );
  assert.equal(freeThenBizDone.attempt, 3, "首次登录前两次 free 应触发 2 次自动重登，第 3 次变回付费后上传");
  assert.equal(freeThenBizDone.planType, "self_serve_business_prolite");

  const alwaysFreeDone = await waitForJob(
    headers,
    alwaysFreeJob.id,
    (value) => value.status === "completed" && value.autoUploadStatus === "skipped",
  );
  assert.equal(alwaysFreeDone.attempt, 4, "首次登录 1 次 + 最多自动重登 3 次 = 总计 4 次");
  assert.equal(alwaysFreeDone.planType, "free");
  assert.match(alwaysFreeDone.prompt, /账号为 free，不再自动重登/);
  assert.equal(uploadedAccounts.length, 1, "只应上传拿到 business 的账号，不应上传 always-free");
  assert.equal(uploadedAccounts[0].credentials.email, "free-then-business@example.com");

  const manualUploadAlwaysFree = await fetch(`${baseUrl}/api/sub2api/upload`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [alwaysFreeJob.id],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"] },
    }),
  });
  assert.equal(manualUploadAlwaysFree.status, 409, "free 账号应阻止手动直接上传");

  const deleteFreeBatchResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [freeThenBizJob.id, alwaysFreeJob.id] }),
  });
  assert.equal(deleteFreeBatchResponse.status, 200, await deleteFreeBatchResponse.text());

  // Direct Sub2API proxy-pool login: round-robin 1-to-1 proxy assignment at login + exact same proxy_id on upload + failover
  uploadedAccounts = [];
  uploadedAccountsByEmail.clear();
  mockSub2ApiProxies = [
    { id: 51, name: "10.0.0.51", protocol: "socks5", host: "10.0.0.51", port: 443, username: "pooluser51", password: "secret-pool-password-51", status: "active" },
    { id: 52, name: "10.0.0.52", protocol: "socks5", host: "10.0.0.52", port: 443, username: "pooluser52", password: "secret-pool-password-52", status: "active" },
  ];
  const loginPoolConfig = {
    baseUrl: sub2apiUrl,
    adminApiKey: "test-admin-key",
    groupIds: ["7"],
    proxyPoolMode: "auto_all",
    useProxyPoolForLogin: true,
    codexFingerprintMode: "session",
  };
  const loginPoolBatchRes = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      text: [
        "login-pool-1@example.com----pass-1----JBSWY3DPEHPK3PXP",
        "login-pool-2@example.com----pass-2----JBSWY3DPEHPK3PXP",
        "login-pool-3@example.com----pass-3----JBSWY3DPEHPK3PXP",
      ].join("\n"),
      autoUploadSub2Api: true,
      sub2apiConfig: loginPoolConfig,
    }),
  });
  const loginPoolBatchText = await loginPoolBatchRes.text();
  assert.equal(loginPoolBatchRes.status, 201, loginPoolBatchText);
  const loginPoolBatch = JSON.parse(loginPoolBatchText);
  assert.equal(loginPoolBatch.proxyPoolRefreshed, true);
  assert.equal(loginPoolBatch.proxyPoolCount, 2);
  assert.equal(loginPoolBatch.proxyPoolLoginEnabled, true);
  const poolLoginJobs = [
    "login-pool-1@example.com",
    "login-pool-2@example.com",
    "login-pool-3@example.com",
  ].map((email) => loginPoolBatch.jobs.find((item) => item.email === email));
  const poolLoginDone = await Promise.all(
    poolLoginJobs.map((item) => waitForJob(
      headers,
      item.id,
      (value) => value.status === "completed" && value.autoUploadStatus === "uploaded",
    )),
  );
  const expectedPoolOrder = [
    { id: 51, label: "10.0.0.51", host: "10.0.0.51:443" },
    { id: 52, label: "10.0.0.52", host: "10.0.0.52:443" },
    { id: 51, label: "10.0.0.51", host: "10.0.0.51:443" },
  ];
  for (let i = 0; i < poolLoginDone.length; i += 1) {
    const doneJob = poolLoginDone[i];
    const expected = expectedPoolOrder[i];
    assert.equal(doneJob.sub2apiProxyId, expected.id, `账号 #${i + 1} 应按序分配到代理 #${expected.id}`);
    assert.equal(doneJob.sub2apiProxyLabel, expected.label);
    const jobLogsPayload = await fetch(`${baseUrl}/api/jobs/${doneJob.id}/logs`, { headers }).then((res) => res.json());
    assert.match(jobLogsPayload.logs, new RegExp(`\\[mock-login-proxy\\] protocol=socks5h: host=${expected.host.replace(/\./g, "\\.")}`));
    assert.doesNotMatch(jobLogsPayload.logs, /secret-pool-password-/, "代理密码不得泄露到任务日志");
    assert.doesNotMatch(JSON.stringify(doneJob), /secret-pool-password-/, "代理密码不得泄露到任务接口");
    const metaText = await fs.readFile(path.join(outputRoot, doneJob.id, "job-meta.json"), "utf8");
    assert.doesNotMatch(metaText, /secret-pool-password-/, "代理密码不得写入 job-meta.json");
    const uploaded = uploadedAccountsByEmail.get(doneJob.email);
    assert.ok(uploaded, `${doneJob.email} 应已自动上传至 Sub2API`);
    assert.equal(uploaded.proxy_id, expected.id, "上传 Sub2API 时必须绑定与登录阶段完全一致的 proxy_id");
  }

  // Sticky IP on relogin: relogging accounts whose assigned proxy is still active must keep their original IP
  uploadedAccountsByEmail.clear();
  const stickyReloginRes = await fetch(`${baseUrl}/api/jobs/relogin-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ids: [poolLoginDone[0].id, poolLoginDone[1].id],
      proxyUrl: "",
      autoUploadSub2Api: true,
      sub2apiConfig: loginPoolConfig,
    }),
  });
  assert.equal(stickyReloginRes.status, 200, await stickyReloginRes.text());
  const [stickyDone1, stickyDone2] = await Promise.all([
    waitForJob(headers, poolLoginDone[0].id, (v) => v.status === "completed" && v.attempt >= 2 && v.autoUploadStatus === "uploaded"),
    waitForJob(headers, poolLoginDone[1].id, (v) => v.status === "completed" && v.attempt >= 2 && v.autoUploadStatus === "uploaded"),
  ]);
  assert.equal(stickyDone1.sub2apiProxyId, 51, "重登时原代理仍在线，必须沿用原代理 #51，不能重新分配");
  assert.equal(stickyDone2.sub2apiProxyId, 52, "重登时原代理仍在线，必须沿用原代理 #52，不能重新分配");
  assert.equal(uploadedAccountsByEmail.get("login-pool-1@example.com")?.proxy_id, 51);
  assert.equal(uploadedAccountsByEmail.get("login-pool-2@example.com")?.proxy_id, 52);
  const stickyLog1 = await fetch(`${baseUrl}/api/jobs/${stickyDone1.id}/logs`, { headers }).then((res) => res.json());
  assert.match(stickyLog1.logs, /沿用原 Sub2API 代理 10\.0\.0\.51 \/ #51/);

  // Relogin when old proxy was removed from Sub2API pool: automatically allocates a new live proxy
  uploadedAccountsByEmail.clear();
  mockSub2ApiProxies = [
    { id: 61, name: "10.0.0.61", protocol: "socks5", host: "10.0.0.61", port: 443, username: "pooluser61", password: "secret-pool-password-61", status: "active" },
    { id: 62, name: "10.0.0.62", protocol: "socks5", host: "10.0.0.62", port: 443, username: "pooluser62", password: "secret-pool-password-62", status: "active" },
  ];
  const rotatedPoolReloginRes = await fetch(`${baseUrl}/api/jobs/${poolLoginDone[0].id}/relogin`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      proxyUrl: "",
      autoUploadSub2Api: true,
      sub2apiConfig: loginPoolConfig,
    }),
  });
  assert.equal(rotatedPoolReloginRes.status, 200, await rotatedPoolReloginRes.text());
  const rotatedDone = await waitForJob(
    headers,
    poolLoginDone[0].id,
    (v) => v.status === "completed" && v.attempt >= 3 && v.autoUploadStatus === "uploaded",
  );
  assert.equal(rotatedDone.sub2apiProxyId, 61, "原代理已从代理池下线后，重登应自动分配新池节点 #61");
  assert.equal(uploadedAccountsByEmail.get("login-pool-1@example.com")?.proxy_id, 61);
  mockSub2ApiProxies = [
    { id: 51, name: "10.0.0.51", protocol: "socks5", host: "10.0.0.51", port: 443, username: "pooluser51", password: "secret-pool-password-51", status: "active" },
    { id: 52, name: "10.0.0.52", protocol: "socks5", host: "10.0.0.52", port: 443, username: "pooluser52", password: "secret-pool-password-52", status: "active" },
  ];

  // Proxy-pool failover: when assigned pool node hits risk control, automatically switch to next node and bind the working node
  // 使用独立节点，避免风控后的暂停状态影响后面沿用 #51/#52 的断言。
  const stickyPoolProxies = mockSub2ApiProxies;
  mockSub2ApiProxies = [poolProxy(71, "10.0.0.71"), poolProxy(72, "10.0.0.72")];
  const failoverRes = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "login-pool-failover@example.com",
      password: "pass-failover",
      totpSecret: "JBSWY3DPEHPK3PXP",
      autoUploadSub2Api: true,
      sub2apiConfig: loginPoolConfig,
    }),
  });
  const failoverText = await failoverRes.text();
  assert.equal(failoverRes.status, 201, failoverText);
  const failoverCreated = JSON.parse(failoverText).job;
  const initialProxyId = failoverCreated.sub2apiProxyId;
  assert.ok([71, 72].includes(initialProxyId));
  const failoverDone = await waitForJob(
    headers,
    failoverCreated.id,
    (value) => value.status === "completed" && value.autoUploadStatus === "uploaded",
  );
  const switchedProxyId = initialProxyId === 71 ? 72 : 71;
  assert.equal(failoverDone.sub2apiProxyId, switchedProxyId, "触发风控后应自动切换至代理池下一个节点完成登录");
  assert.equal(
    uploadedAccountsByEmail.get("login-pool-failover@example.com")?.proxy_id,
    switchedProxyId,
    "切换节点成功后上传 Sub2API 应绑定最终登录成功的 proxy_id",
  );

  // 代理检测失败：自动换新代理，并在暂停期内不再分配失败节点（10.9.* 在 mock 中一律检测失败）
  const poolCheckJobIds = [];
  const createPoolJobs = async (emails, extra = {}) => {
    const response = await fetch(`${baseUrl}/api/jobs/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: emails.map((email) => `${email}----pass-check----JBSWY3DPEHPK3PXP`).join("\n"),
        autoUploadSub2Api: true,
        sub2apiConfig: loginPoolConfig,
        ...extra,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const created = JSON.parse(text).jobs;
    poolCheckJobIds.push(...created.map((item) => item.id));
    return emails.map((email) => created.find((item) => item.email === email));
  };
  const readJobLogs = async (id) => (await fetch(`${baseUrl}/api/jobs/${id}/logs`, { headers }).then((res) => res.json())).logs;
  const poolUploaded = (value) => value.status === "completed" && value.autoUploadStatus === "uploaded";

  mockSub2ApiProxies = [poolProxy(81, "10.9.0.81"), poolProxy(82, "10.0.0.82"), poolProxy(83, "10.0.0.83")];
  const [checkFailCreated] = await createPoolJobs(["login-pool-check@example.com"]);
  assert.equal(checkFailCreated.sub2apiProxyId, 81);
  const checkFailDone = await waitForJob(headers, checkFailCreated.id, poolUploaded);
  assert.equal(checkFailDone.sub2apiProxyId, 82, "检测失败后应换用代理池中的下一个代理");
  assert.equal(uploadedAccountsByEmail.get("login-pool-check@example.com")?.proxy_id, 82);
  assert.match(await readJobLogs(checkFailCreated.id), /10\.9\.0\.81 \(#81\) 检测失败，已排到队尾并暂停使用 10 分钟；已自动切换至 10\.0\.0\.82 \(#82\)/);

  const afterPause = await createPoolJobs([1, 2, 3, 4].map((n) => `login-pool-after-${n}@example.com`));
  assert.deepEqual(afterPause.map((item) => item.sub2apiProxyId), [83, 82, 83, 82], "暂停期内新任务应跳过失败代理");
  await Promise.all(afterPause.map((item) => waitForJob(headers, item.id, poolUploaded)));

  remoteErrorAccounts = [{
    id: 953,
    platform: "openai",
    status: "active",
    proxy_id: 81,
    credentials: { email: "login-pool-bound@example.com" },
    extra: { email: "login-pool-bound@example.com" },
  }];
  const [boundCreated] = await createPoolJobs(["login-pool-bound@example.com"]);
  assert.ok([82, 83].includes(boundCreated.sub2apiProxyId), "账号原本绑定的代理处于暂停期时也应换用其他代理");
  await waitForJob(headers, boundCreated.id, poolUploaded);
  assert.equal(updatedRemoteAccounts.get(953).proxy_id, boundCreated.sub2apiProxyId, "Sub2API 绑定应同步为实际登录代理");
  remoteErrorAccounts = [];
  updatedRemoteAccounts.clear();
  clearedRemoteAccountIds.clear();
  scheduledRemoteAccounts.clear();

  // 前 20 个任务占满并发，第 21 个在排队期间其代理被测出故障，启动前就应换掉
  mockSub2ApiProxies = [poolProxy(91, "10.9.0.91"), poolProxy(92, "10.0.0.92")];
  const queuedPoolJobs = await createPoolJobs(
    Array.from({ length: 21 }, (_, index) => `login-pool-slow-${index + 1}@example.com`),
  );
  const waitingJob = queuedPoolJobs[20];
  const waitingDone = await waitForJob(headers, waitingJob.id, poolUploaded, waitingJob.email);
  assert.equal(waitingDone.sub2apiProxyId, 92);
  const waitingLogs = await readJobLogs(waitingJob.id);
  assert.match(waitingLogs, /原分配代理 10\.9\.0\.91 \(#91\) 近期检测失败，暂停使用中；启动前已换为 10\.0\.0\.92 \(#92\)/);
  assert.doesNotMatch(waitingLogs, /host=10\.9\.0\.91/, "排队任务不应再用已暂停的代理启动");
  await Promise.all(queuedPoolJobs.map((item) => waitForJob(headers, item.id, poolUploaded, item.email)));

  mockSub2ApiProxies = [poolProxy(94, "10.9.0.94"), poolProxy(95, "10.9.0.95")];
  const [allBadCreated] = await createPoolJobs(["login-pool-all-bad@example.com"]);
  const allBadFailed = await waitForJob(headers, allBadCreated.id, (value) => value.status === "failed");
  assert.match(allBadFailed.lastError, /代理检测失败：HTTP 403；Sub2API 代理池中没有其他可用的代理节点/);
  assert.equal(
    ((await readJobLogs(allBadCreated.id)).match(/\[mock-login-proxy\]/g) || []).length,
    2,
    "代理全部检测失败时每个代理只试一次，不应反复循环",
  );

  const [manualProxyCreated] = await createPoolJobs(["login-pool-manual@example.com"], {
    autoUploadSub2Api: false,
    sub2apiConfig: null,
    proxyUrl: "http://user:secret-pool-password-manual@10.9.0.99:8080",
  });
  const manualProxyFailed = await waitForJob(headers, manualProxyCreated.id, (value) => value.status === "failed");
  assert.match(manualProxyFailed.lastError, /代理检测失败：HTTP 403；.*请更换代理配置后重试/);

  const deletePoolCheckResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: poolCheckJobIds }),
  });
  assert.equal(deletePoolCheckResponse.status, 200, await deletePoolCheckResponse.text());
  mockSub2ApiProxies = stickyPoolProxies;

  // Strict IP consistency: fail fast (HTTP 502) instead of silently falling back to local direct IP when proxy pool is empty
  const savedProxies = mockSub2ApiProxies;
  mockSub2ApiProxies = [];
  const emptyPoolRes = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "login-pool-empty@example.com",
      password: "pass-empty",
      sub2apiConfig: loginPoolConfig,
    }),
  });
  assert.equal(emptyPoolRes.status, 502, "代理池为空时应阻止静默直连登录并返回 502");
  assert.match(await emptyPoolRes.text(), /已阻止直连登录/);
  mockSub2ApiProxies = savedProxies;

  // Remote Sub2API proxy_id lookup: even if local job has no sub2apiProxyId, relogin reuses the remote proxy_id already bound on Sub2API
  remoteErrorAccounts = [{
    id: 952,
    platform: "openai",
    status: "active",
    proxy_id: 52,
    group_ids: [7],
    credentials: { email: "login-pool-remote-sticky@example.com" },
    extra: { email: "login-pool-remote-sticky@example.com" },
  }];
  const remoteStickyRes = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "login-pool-remote-sticky@example.com",
      password: "pass-remote",
      totpSecret: "JBSWY3DPEHPK3PXP",
      autoUploadSub2Api: true,
      sub2apiConfig: loginPoolConfig,
    }),
  });
  const remoteStickyText = await remoteStickyRes.text();
  assert.equal(remoteStickyRes.status, 201, remoteStickyText);
  const remoteStickyCreated = JSON.parse(remoteStickyText).job;
  assert.equal(remoteStickyCreated.sub2apiProxyId, 52, "应优先沿用 Sub2API 远程已绑定的 proxy_id #52");
  await waitForJob(
    headers,
    remoteStickyCreated.id,
    (value) => value.status === "completed" && value.autoUploadStatus === "uploaded",
  );
  const remoteStickyLogs = await fetch(`${baseUrl}/api/jobs/${remoteStickyCreated.id}/logs`, { headers }).then((r) => r.json());
  assert.match(remoteStickyLogs.logs, /\[mock-login-proxy\] protocol=socks5h: host=10\.0\.0\.52:443/);
  remoteErrorAccounts = [];
  updatedRemoteAccounts.clear();
  clearedRemoteAccountIds.clear();
  scheduledRemoteAccounts.clear();

  const deleteLoginPoolResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [...poolLoginJobs.map((item) => item.id), failoverCreated.id, remoteStickyCreated.id] }),
  });
  assert.equal(deleteLoginPoolResponse.status, 200, await deleteLoginPoolResponse.text());

  const mailApiUrl = `${baseUrl}/api/bootstrap`;
  const sourceLines = [
    `password-mail@example.com---test-password----${mailApiUrl}`,
    `password-mail-totp@example.com----test-password-2----${mailApiUrl}----JBSWY3DPEHPK3PXP`,
    `${mailApiUrl}|JBSWY3DPEHPK3PXP|unordered-password|smart.user-name@sub.example.co.uk`,
    `pipe-password@example.dev|part-one|part-two|${mailApiUrl}|NB2W45DFOIZAQWER`,
    `MFRGGZDFMZTWQ2LK::colon-password::name+tag@sub-domain.example.cloud`,
    `${mailApiUrl},reverse.api-order@example.xyz`,
    `manual-totp@example.net--------ONSWG4TFOQXXXXXX======`,
    `user---tag@example.com----hyphen-email-password`,
    `password-empty-field@example.org----plain-password--------GEZDGNBVGY3TQOJQ`,
    `space-group@example.org  grouped-password  JBSW  Y3DP  EHPK  3PXP`,
    `base32-password@example.org----ABCDEFGHIJKLMNOP----${mailApiUrl}`,
    "biers.ellipse.case@icloud.com----aBCD2345eFGH6723----JBSWY3DPEHPK3PXPNB2W45DFOIZAQWER",
    "dot-password@example.com----r7.UjRUWVVS----JBSWY3DPEHPK3PXP",
  ];
  const batchResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: sourceLines.join("\n") }),
  });
  const batchText = await batchResponse.text();
  assert.equal(batchResponse.status, 201, batchText);
  const batch = JSON.parse(batchText);
  assert.equal(batch.jobs.length, 13);
  batch.jobs
    .filter((item) => !["manual-totp@example.net", "reverse.api-order@example.xyz"].includes(item.email))
    .forEach((item) => assert.equal(item.loginMode, "password"));
  batch.jobs
    .filter((item) => [
      "password-mail@example.com",
      "password-mail-totp@example.com",
      "smart.user-name@sub.example.co.uk",
      "pipe-password@example.dev",
      "reverse.api-order@example.xyz",
    ].includes(item.email))
    .forEach((item) => assert.equal(item.autoEmailOtp, true));
  assert.equal(batch.jobs[0].hasTotpKey, false);
  assert.equal(batch.jobs.find((item) => item.email === "password-mail-totp@example.com").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "smart.user-name@sub.example.co.uk").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "pipe-password@example.dev").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "name+tag@sub-domain.example.cloud").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "manual-totp@example.net").loginMode, "email_otp");
  assert.equal(batch.jobs.find((item) => item.email === "user---tag@example.com").loginMode, "password");
  assert.equal(batch.jobs.find((item) => item.email === "password-empty-field@example.org").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "space-group@example.org").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "base32-password@example.org").hasTotpKey, false);
  assert.equal(batch.jobs.find((item) => item.email === "base32-password@example.org").loginMode, "password");
  assert.equal(batch.jobs.find((item) => item.email === "biers.ellipse.case@icloud.com").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "biers.ellipse.case@icloud.com").loginMode, "password");
  assert.equal(batch.jobs.find((item) => item.email === "dot-password@example.com").hasTotpKey, true);
  assert.equal(batch.jobs.find((item) => item.email === "dot-password@example.com").loginMode, "password");
  await Promise.all(batch.jobs.map((item) => waitForJob(headers, item.id, (value) => value.status === "completed")));

  const sourceResponse = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: batch.jobs.map((item) => item.id) }),
  });
  assert.equal(sourceResponse.status, 200);
  const sourceExport = (await sourceResponse.text()).replace(/^\uFEFF/, "").trim().split("\n").sort();
  assert.deepEqual(sourceExport, [
    `manual-totp@example.net--------ONSWG4TFOQXXXXXX`,
    `name+tag@sub-domain.example.cloud----colon-password----MFRGGZDFMZTWQ2LK`,
    `password-mail-totp@example.com----test-password-2----${mailApiUrl}----JBSWY3DPEHPK3PXP`,
    `password-mail@example.com----test-password----${mailApiUrl}`,
    `pipe-password@example.dev----part-one|part-two----${mailApiUrl}----NB2W45DFOIZAQWER`,
    `reverse.api-order@example.xyz----${mailApiUrl}`,
    `smart.user-name@sub.example.co.uk----unordered-password----${mailApiUrl}----JBSWY3DPEHPK3PXP`,
    `space-group@example.org----grouped-password----JBSWY3DPEHPK3PXP`,
    `password-empty-field@example.org----plain-password----GEZDGNBVGY3TQOJQ`,
    `user---tag@example.com----hyphen-email-password`,
    `base32-password@example.org----ABCDEFGHIJKLMNOP----${mailApiUrl}`,
    "biers.ellipse.case@icloud.com----aBCD2345eFGH6723----JBSWY3DPEHPK3PXPNB2W45DFOIZAQWER",
    "dot-password@example.com----r7.UjRUWVVS----JBSWY3DPEHPK3PXP",
  ].sort());

  // 密码开头或结尾带短横线，与 ---- 连在一起也要完整保留，导出后再导入结果不变
  const hyphenTotp = "NB2W45DFOIZAQWER";
  const hyphenPasswordLines = [
    ["hyphen-lead@example.com", "-Aa^1Test"],
    ["hyphen-lead-totp-mail@example.com", "-Aa^1Test", hyphenTotp, mailApiUrl],
    ["hyphen-lead-two@example.com", "--Aa^1Test", hyphenTotp],
    ["hyphen-lead-three@example.com", "---Aa^1Test", mailApiUrl],
    ["hyphen-tail@example.com", "Aa^1Test-"],
    ["hyphen-tail-totp@example.com", "Aa^1Test-", hyphenTotp],
    ["hyphen-tail-two-mail@example.com", "Aa^1Test--", mailApiUrl],
    ["hyphen-tail-three@example.com", "Aa^1Test---"],
    ["hyphen-both@example.com", "-Aa---1-----Test-", hyphenTotp, mailApiUrl],
    ["hyphen-base32@example.com", "-ABCDEFGHIJKLMNOP", hyphenTotp],
  ];
  const importAndExport = async (lines) => {
    const response = await fetch(`${baseUrl}/api/jobs/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: lines.join("\n") }),
    });
    const text = await response.text();
    assert.equal(response.status, 201, text);
    const ids = JSON.parse(text).jobs.map((item) => item.id);
    const exported = await fetch(`${baseUrl}/api/jobs/export-source`, { method: "POST", headers, body: JSON.stringify({ ids }) });
    assert.equal(exported.status, 200);
    return { ids, lines: (await exported.text()).replace(/^\uFEFF/, "").trim().split("\n").sort() };
  };
  const hyphenImport = await importAndExport(hyphenPasswordLines.map((fields) => fields.join("----")));
  const expectedHyphenLines = hyphenPasswordLines.map(([email, password, ...rest]) => [
    email,
    password,
    ...(rest.includes(mailApiUrl) ? [mailApiUrl] : []),
    ...(rest.includes(hyphenTotp) ? [hyphenTotp] : []),
  ].join("----")).sort();
  assert.deepEqual(hyphenImport.lines, expectedHyphenLines);
  await Promise.all(hyphenImport.ids.map((id) => waitForJob(headers, id, (value) => value.status === "completed")));
  const hyphenReimport = await importAndExport(hyphenImport.lines);
  assert.deepEqual(hyphenReimport.lines, expectedHyphenLines);
  assert.deepEqual([...hyphenReimport.ids].sort(), [...hyphenImport.ids].sort());
  await Promise.all(hyphenImport.ids.map((id) => waitForJob(headers, id, (value) => value.status === "completed")));
  const deleteHyphenResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: hyphenImport.ids }),
  });
  assert.equal(deleteHyphenResponse.status, 200, await deleteHyphenResponse.text());

  const ambiguousBatchLines = [
    `two-emails@example.com----second@example.net----${mailApiUrl}`,
    `comma-url@example.com,${mailApiUrl}?a=1,b=2`,
    "odd-hyphen@example.com-----JBSWY3DPEHPK3PXP",
    `mixed-delimiter@example.com----password|${mailApiUrl}|JBSWY3DPEHPK3PXP`,
    `hyphen-after-url@example.com----${mailApiUrl}-----password`,
    "long-hyphen@example.com----password---------JBSWY3DPEHPK3PXP",
  ];
  for (const text of ambiguousBatchLines) {
    const response = await fetch(`${baseUrl}/api/jobs/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text }),
    });
    const responseText = await response.text();
    assert.equal(response.status, 400, `${text}: ${responseText}`);
  }

  const preserveCredentialsResponse = await fetch(`${baseUrl}/api/jobs/batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "password-mail-totp@example.com" }),
  });
  assert.equal(preserveCredentialsResponse.status, 201, await preserveCredentialsResponse.text());
  const preservedSourceResponse = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [batch.jobs[1].id] }),
  });
  assert.equal(preservedSourceResponse.status, 200);
  assert.match(
    (await preservedSourceResponse.text()).replace(/^\uFEFF/, ""),
    new RegExp(`password-mail-totp@example\\.com----test-password-2----.*----JBSWY3DPEHPK3PXP`),
  );

  const manualPhoneResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "manual-phone-automation@example.com", password: "saved-phone-password" }),
  });
  const manualPhoneText = await manualPhoneResponse.text();
  assert.equal(manualPhoneResponse.status, 201, manualPhoneText);
  const manualPhoneJobId = JSON.parse(manualPhoneText).job.id;
  await waitForJob(headers, manualPhoneJobId, (value) => value.status === "phone");
  const manualPhoneInput = await fetch(`${baseUrl}/api/jobs/${manualPhoneJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone", value: "+60123456789" }),
  });
  assert.equal(manualPhoneInput.status, 200, await manualPhoneInput.text());
  await waitForJob(headers, manualPhoneJobId, (value) => value.status === "phone_otp");
  const manualPhoneOtpInput = await fetch(`${baseUrl}/api/jobs/${manualPhoneJobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "phone_otp", value: "123456" }),
  });
  assert.equal(manualPhoneOtpInput.status, 200, await manualPhoneOtpInput.text());
  const manualPhoneCompleted = await waitForJob(
    headers,
    manualPhoneJobId,
    (value) => value.status === "completed",
  );
  assert.equal(manualPhoneCompleted.autoRepairEligible, true);

  const monitorJob = await waitForJob(
    headers,
    batch.jobs.find((item) => item.email === "password-mail@example.com").id,
    (value) => value.status === "completed" && value.autoRepairEligible,
  );
  const monitorConfig = {
    baseUrl: sub2apiUrl,
    adminApiKey: "test-admin-key",
    groupIds: ["7"],
    codexFingerprintMode: "device",
  };
  const monitorSaveResponse = await fetch(`${baseUrl}/api/sub2api/monitor`, {
    method: "POST",
    headers,
    body: JSON.stringify({ enabled: true, config: monitorConfig }),
  });
  const monitorSaveText = await monitorSaveResponse.text();
  assert.equal(monitorSaveResponse.status, 200, monitorSaveText);
  const monitorSaved = JSON.parse(monitorSaveText);
  assert.equal(monitorSaved.enabled, true);
  assert.equal(monitorSaved.configured, true);

  remoteErrorAccounts = [{
    id: 91,
    name: "oauth---password-mail@example.com",
    platform: "openai",
    type: "oauth",
    status: "error",
    error_message: "refresh token expired",
    credentials: { email: "password-mail@example.com", model_mapping: { "gpt-5": "gpt-5" } },
    extra: { existing_setting: "preserved", codex_fingerprint_mode: "off" },
    group_ids: [7],
  }];
  failClearOnce.add(91);
  const monitorCheckResponse = await fetch(`${baseUrl}/api/sub2api/monitor/check`, {
    method: "POST",
    headers,
  });
  const monitorCheckText = await monitorCheckResponse.text();
  assert.equal(monitorCheckResponse.status, 200, monitorCheckText);
  const monitorCheck = JSON.parse(monitorCheckText);
  assert.equal(monitorCheck.result.checked, 1);
  assert.equal(monitorCheck.result.started, 1);
  const firstRepair = await waitForJob(
    headers,
    monitorJob.id,
    (value) => value.status === "completed" && value.attempt > monitorJob.attempt && value.autoRepairLastError,
  );
  assert.equal(Object.hasOwn(updatedRemoteAccounts.get(91), "status"), false);
  assert.equal(Object.hasOwn(updatedRemoteAccounts.get(91), "concurrency"), false, "巡检自动修复不应改动账号的并发数");
  assert.equal(remoteErrorAccounts[0].status, "active", "the mock simulates clear-error partially restoring status before failing");
  assert.equal(scheduledRemoteAccounts.has(91), false, "scheduling must remain disabled until error cleanup succeeds");

  const pendingRetryResponse = await fetch(`${baseUrl}/api/sub2api/monitor/check`, {
    method: "POST",
    headers,
  });
  const pendingRetryText = await pendingRetryResponse.text();
  assert.equal(pendingRetryResponse.status, 200, pendingRetryText);
  const pendingRetry = JSON.parse(pendingRetryText);
  assert.equal(pendingRetry.result.checked, 0, "an active account no longer appears in the error-only list");
  assert.equal(pendingRetry.result.updated, 1, "persisted pending IDs must still be retried directly");
  const repairedJob = await waitForJob(headers, monitorJob.id, (value) => value.autoRepairLastSuccessAt && !value.autoRepairLastError);
  assert.equal(repairedJob.attempt, firstRepair.attempt, "retrying the remote update must not repeat account login");
  assert.equal(clearRemoteCounts.get(91), 2);
  assert.equal(scheduledRemoteAccounts.get(91), true);
  assert.match(updatedRemoteAccounts.get(91).credentials.access_token, /^test-access-password-mail@example_com\./);
  assert.deepEqual(updatedRemoteAccounts.get(91).credentials.model_mapping, { "gpt-5": "gpt-5" });
  assert.deepEqual(updatedRemoteAccounts.get(91).extra, {
    existing_setting: "preserved",
    codex_fingerprint_mode: "device",
  });

  // 401 冷却中的账号状态仍是 active，也要重新登录；其他原因的冷却不处理。
  const coolingAccount = (id, reason, overrides = {}) => ({
    id,
    name: "oauth---password-mail@example.com",
    platform: "openai",
    type: "oauth",
    status: "active",
    schedulable: true,
    temp_unschedulable_until: new Date(Date.now() + 5 * 60_000).toISOString(),
    temp_unschedulable_reason: reason,
    credentials: { email: "password-mail@example.com" },
    extra: {},
    group_ids: [7],
    ...overrides,
  });
  const expiredTokenReason = "OAuth 401: Your authentication token has expired. Please try refreshing it.";
  remoteErrorAccounts = [
    coolingAccount(94, expiredTokenReason),
    coolingAccount(95, "Authentication failed (401): invalid or expired credentials"),
    coolingAccount(96, "Upstream overloaded (529)"),
    coolingAccount(97, "OAuth 401: Your IP is not authorized to make this request."),
    coolingAccount(98, expiredTokenReason, { schedulable: false }),
    coolingAccount(99, expiredTokenReason, { group_ids: [8] }),
  ];
  const coolingCheckResponse = await fetch(`${baseUrl}/api/sub2api/monitor/check`, { method: "POST", headers });
  const coolingCheckText = await coolingCheckResponse.text();
  assert.equal(coolingCheckResponse.status, 200, coolingCheckText);
  const coolingCheck = JSON.parse(coolingCheckText).result;
  assert.deepEqual([coolingCheck.checked, coolingCheck.started, coolingCheck.outsideGroups], [3, 2, 1]);
  const unauthorizedRepairedJob = await waitForJob(headers, monitorJob.id, (value) => (
    value.status === "completed"
    && value.attempt > repairedJob.attempt
    && value.autoRepairLastSuccessAt !== repairedJob.autoRepairLastSuccessAt
  ));
  assert.equal(unauthorizedRepairedJob.autoRepairLastError, null);
  assert.equal(unauthorizedRepairedJob.lastOperationType, "automatic_relogin", "401 应重新登录，而不是只刷新令牌");
  for (const id of [94, 95]) {
    assert.match(updatedRemoteAccounts.get(id).credentials.access_token, /^test-access-password-mail@example_com\./);
    assert.equal(clearRemoteCounts.get(id), 1, "更新后应解除冷却");
    assert.equal(scheduledRemoteAccounts.get(id), true);
  }
  for (const id of [96, 97, 98, 99]) assert.equal(updatedRemoteAccounts.has(id), false, `不应改动账号 #${id}`);

  // 上次手动填过邮箱验证码的账号报 401 后也要重新登录，停在输入框等用户填写，填完再更新后台。
  const manualOtpResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "extra-email-console@example.com",
      password: "saved-test-password",
      totpSecret: "JBSWY3DPEHPK3PXP",
    }),
  });
  const manualOtpText = await manualOtpResponse.text();
  assert.equal(manualOtpResponse.status, 201, manualOtpText);
  const manualOtpJobId = JSON.parse(manualOtpText).job.id;
  const submitManualOtp = async () => {
    await waitForJob(headers, manualOtpJobId, (value) => value.status === "email_otp");
    const response = await fetch(`${baseUrl}/api/jobs/${manualOtpJobId}/input`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "email_otp", value: "123456" }),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await submitManualOtp();
  const manualOtpJob = await waitForJob(headers, manualOtpJobId, (value) => value.status === "completed");
  remoteErrorAccounts = [{
    id: 89,
    name: "oauth---extra-email-console@example.com",
    platform: "openai",
    type: "oauth",
    status: "error",
    error_message: "Authentication failed (401): invalid or expired credentials",
    credentials: { email: "extra-email-console@example.com" },
    group_ids: [7],
  }];
  const checkManualOtpAccount = async () => {
    const response = await fetch(`${baseUrl}/api/sub2api/monitor/check`, { method: "POST", headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text).result;
  };
  const manualOtpCheck = await checkManualOtpAccount();
  assert.deepEqual([manualOtpCheck.checked, manualOtpCheck.started, manualOtpCheck.ineligible], [1, 1, 0]);
  await waitForJob(headers, manualOtpJobId, (value) => value.status === "email_otp" && value.attempt > manualOtpJob.attempt);
  const waitingCheck = await checkManualOtpAccount();
  assert.deepEqual([waitingCheck.started, waitingCheck.busy], [0, 1], "等待填写期间不应重复登录");
  assert.equal(updatedRemoteAccounts.has(89), false);
  await submitManualOtp();
  const manualOtpRepaired = await waitForJob(headers, manualOtpJobId, (value) => value.autoRepairLastSuccessAt);
  assert.equal(manualOtpRepaired.attempt, manualOtpJob.attempt + 1);
  assert.equal(manualOtpRepaired.autoRepairEligible, true, "下次失效时仍可自动重登");
  assert.match(updatedRemoteAccounts.get(89).credentials.access_token, /^extra-email-login-access-extra-email-console@example_com\./);
  assert.equal(remoteErrorAccounts[0].status, "active");
  assert.equal(scheduledRemoteAccounts.get(89), true);
  const deleteManualOtpResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [manualOtpJobId] }),
  });
  assert.equal(deleteManualOtpResponse.status, 200, await deleteManualOtpResponse.text());

  // 已确认是 free 的账号不再由巡检登录，手动重新登录仍可用。
  const monitorFreeResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "always-free@example.com", password: "saved-test-password" }),
  });
  const monitorFreeText = await monitorFreeResponse.text();
  assert.equal(monitorFreeResponse.status, 201, monitorFreeText);
  const monitorFreeJobId = JSON.parse(monitorFreeText).job.id;
  // 首次登录的 3 次重试之间也会短暂显示已完成，要等最终结论出现才算确认。
  const isFreePlanConfirmed = (value) => value.status === "completed" && /账号为 free，不再自动重登/.test(value.prompt || "");
  const confirmedFreeJob = await waitForJob(headers, monitorFreeJobId, isFreePlanConfirmed);
  assert.equal(confirmedFreeJob.attempt, 4);
  remoteErrorAccounts = [{
    id: 90,
    name: "oauth---always-free@example.com",
    platform: "openai",
    type: "oauth",
    status: "error",
    error_message: "token expired",
    credentials: { email: "always-free@example.com" },
    group_ids: [7],
  }];
  const checkFreeAccountSkipped = async (expectedAttempt) => {
    const response = await fetch(`${baseUrl}/api/sub2api/monitor/check`, { method: "POST", headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const { result } = JSON.parse(text);
    assert.deepEqual([result.checked, result.freePlan, result.started], [1, 1, 0], "巡检应跳过已确认的 free 账号");
    const job = await waitForJob(headers, monitorFreeJobId, (value) => value.status === "completed");
    assert.equal(job.attempt, expectedAttempt, "巡检不应再登录 free 账号");
  };
  await checkFreeAccountSkipped(confirmedFreeJob.attempt);
  const manualFreeRelogin = await fetch(`${baseUrl}/api/jobs/${monitorFreeJobId}/relogin`, { method: "POST", headers, body: "{}" });
  assert.equal(manualFreeRelogin.status, 200, await manualFreeRelogin.text());
  await waitForJob(headers, monitorFreeJobId, (value) => (
    isFreePlanConfirmed(value) && value.attempt === confirmedFreeJob.attempt + 1
  ));
  // 手动重新登录不算首次登录，仍是 free 时只登录这一次。
  await checkFreeAccountSkipped(confirmedFreeJob.attempt + 1);
  const deleteMonitorFreeResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [monitorFreeJobId] }),
  });
  assert.equal(deleteMonitorFreeResponse.status, 200, await deleteMonitorFreeResponse.text());

  // 付费号上传后失效，巡检重登一次变成 free 就停，不再重试。
  const downgradedResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "business-then-free@example.com", password: "saved-test-password" }),
  });
  const downgradedText = await downgradedResponse.text();
  assert.equal(downgradedResponse.status, 201, downgradedText);
  const downgradedJobId = JSON.parse(downgradedText).job.id;
  const paidJob = await waitForJob(headers, downgradedJobId, (value) => value.status === "completed" && value.autoRepairEligible);
  assert.deepEqual([paidJob.attempt, paidJob.planType], [1, "self_serve_business_prolite"]);
  remoteErrorAccounts = [{
    id: 91,
    name: "oauth---business-then-free@example.com",
    platform: "openai",
    type: "oauth",
    status: "error",
    error_message: "OAuth 401: Your authentication token has expired.",
    credentials: { email: "business-then-free@example.com" },
    group_ids: [7],
  }];
  const checkDowngraded = async () => {
    const response = await fetch(`${baseUrl}/api/sub2api/monitor/check`, { method: "POST", headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const { result } = JSON.parse(text);
    return [result.started, result.freePlan];
  };
  assert.deepEqual(await checkDowngraded(), [1, 0], "付费号失效后应由巡检重登");
  const downgradedJob = await waitForJob(headers, downgradedJobId, isFreePlanConfirmed);
  assert.deepEqual([downgradedJob.attempt, downgradedJob.planType, downgradedJob.autoUploadStatus], [2, "free", "skipped"]);
  assert.deepEqual(await checkDowngraded(), [0, 1], "重登变成 free 后巡检应跳过");
  const downgradedSettled = await waitForJob(headers, downgradedJobId, (value) => value.status === "completed");
  assert.equal(downgradedSettled.attempt, 2, "重登变成 free 后不应再重试");
  const deleteDowngradedResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [downgradedJobId] }),
  });
  assert.equal(deleteDowngradedResponse.status, 200, await deleteDowngradedResponse.text());

  const bannedCreateResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "monitor-banned@example.com", password: "saved-test-password" }),
  });
  const bannedCreateText = await bannedCreateResponse.text();
  assert.equal(bannedCreateResponse.status, 201, bannedCreateText);
  const bannedJobId = JSON.parse(bannedCreateText).job.id;
  await waitForJob(headers, bannedJobId, (value) => value.status === "completed" && value.autoRepairEligible);
  remoteErrorAccounts = [{
    id: 92,
    name: "oauth---monitor-banned@example.com",
    platform: "openai",
    type: "oauth",
    status: "error",
    error_message: "token invalid",
    credentials: { email: "monitor-banned@example.com" },
    group_ids: [7],
  }];
  const bannedMonitorResponse = await fetch(`${baseUrl}/api/sub2api/monitor/check`, {
    method: "POST",
    headers,
  });
  const bannedMonitorText = await bannedMonitorResponse.text();
  assert.equal(bannedMonitorResponse.status, 200, bannedMonitorText);
  assert.equal(JSON.parse(bannedMonitorText).result.started, 1);
  const blockedJob = await waitForJob(
    headers,
    bannedJobId,
    (value) => value.status === "failed" && value.autoRepairBlocked,
  );
  assert.match(blockedJob.autoRepairBlockedReason, /deactivated/i);
  const blockedCheckResponse = await fetch(`${baseUrl}/api/sub2api/monitor/check`, {
    method: "POST",
    headers,
  });
  const blockedCheckText = await blockedCheckResponse.text();
  assert.equal(blockedCheckResponse.status, 200, blockedCheckText);
  const blockedCheck = JSON.parse(blockedCheckText);
  assert.equal(blockedCheck.result.started, 0);
  assert.equal(blockedCheck.result.blocked, 1);

  // Multi-pool Sub2API monitor: configure multiple named pools and inspect across all enabled pools
  const multiMonitorSaveRes = await fetch(`${baseUrl}/api/sub2api/monitor`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      profiles: [
        {
          id: "pool-a",
          name: "主力池",
          enabled: true,
          config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"], codexFingerprintMode: "off" },
        },
        {
          id: "pool-b",
          name: "备用池",
          enabled: true,
          config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["8"], codexFingerprintMode: "device" },
        },
        {
          id: "pool-disabled",
          name: "未启用池",
          enabled: false,
          config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["8"] },
        },
      ],
      config: { baseUrl: sub2apiUrl, adminApiKey: "test-admin-key", groupIds: ["7"] },
    }),
  });
  const multiMonitorText = await multiMonitorSaveRes.text();
  assert.equal(multiMonitorSaveRes.status, 200, multiMonitorText);
  const multiMonitorSaved = JSON.parse(multiMonitorText);
  assert.equal(multiMonitorSaved.enabled, true);
  assert.equal(multiMonitorSaved.poolCount, 2);
  assert.deepEqual(multiMonitorSaved.pools.map((p) => p.id), ["pool-a", "pool-b"]);
  assert.deepEqual(multiMonitorSaved.pools.map((p) => p.name), ["主力池", "备用池"]);

  const multiMonitorGetRes = await fetch(`${baseUrl}/api/sub2api/monitor`, { headers });
  const multiMonitorGet = await multiMonitorGetRes.json();
  assert.equal(multiMonitorGet.poolCount, 2);
  assert.equal(multiMonitorGet.pools.length, 2);

  remoteErrorAccounts = [
    {
      id: 92,
      name: "oauth---monitor-banned@example.com",
      platform: "openai",
      type: "oauth",
      status: "error",
      error_message: "token invalid",
      credentials: { email: "monitor-banned@example.com" },
      group_ids: [7],
    },
    {
      id: 93,
      name: "oauth---pool-b-missing@example.com",
      platform: "openai",
      type: "oauth",
      status: "error",
      error_message: "token expired",
      credentials: { email: "pool-b-missing@example.com" },
      group_ids: [8],
    },
  ];
  const multiCheckRes = await fetch(`${baseUrl}/api/sub2api/monitor/check`, {
    method: "POST",
    headers,
  });
  const multiCheckText = await multiCheckRes.text();
  assert.equal(multiCheckRes.status, 200, multiCheckText);
  const multiCheck = JSON.parse(multiCheckText);
  assert.equal(multiCheck.result.pools, 2);
  assert.equal(multiCheck.result.blocked, 1, "主力池应匹配并跳过已阻断账号 #92");
  assert.equal(multiCheck.result.missingTask, 1, "备用池应巡检到分组 8 中本地无任务的账号 #93");
  remoteErrorAccounts = [];

  const directRiskResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "direct-risk-retry@example.com" }),
  });
  assert.equal(directRiskResponse.status, 201);
  const directRiskCreated = await directRiskResponse.json();
  const directRiskFailed = await waitForJob(
    headers,
    directRiskCreated.job.id,
    (value) => value.status === "failed",
  );
  assert.match(directRiskFailed.lastError || "", /直连 TLS 指纹筛选已经使用过/);
  const directRiskReloginResponse = await fetch(`${baseUrl}/api/jobs/${directRiskCreated.job.id}/relogin`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(directRiskReloginResponse.status, 200, await directRiskReloginResponse.text());
  await waitForJob(headers, directRiskCreated.job.id, (value) => value.status === "completed");

  const rotatingProxy = "socks5h://account-region-JP-sid-initial-t-20:password@proxy.example:5000";
  const proxyRetryResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "proxy-risk-retry@example.com", proxyUrl: rotatingProxy }),
  });
  assert.equal(proxyRetryResponse.status, 201);
  const proxyRetryCreated = await proxyRetryResponse.json();
  const proxyRetryCompleted = await waitForJob(
    headers,
    proxyRetryCreated.job.id,
    (value) => value.status === "completed",
  );
  assert.equal(proxyRetryCompleted.canDownload, true);
  const proxyRetryLogs = await fetch(`${baseUrl}/api/jobs/${proxyRetryCreated.job.id}/logs`, { headers }).then((response) => response.json());
  assert.match(proxyRetryLogs.logs, /正在检测第 1\/10 个新代理会话/);
  assert.match(proxyRetryLogs.logs, /正在检测第 3\/10 个新代理会话/);

  const proxyAlwaysResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "proxy-risk-always@example.com", proxyUrl: rotatingProxy }),
  });
  assert.equal(proxyAlwaysResponse.status, 201);
  const proxyAlwaysCreated = await proxyAlwaysResponse.json();
  const proxyAlwaysFailed = await waitForJob(
    headers,
    proxyAlwaysCreated.job.id,
    (value) => value.status === "failed",
  );
  assert.match(proxyAlwaysFailed.lastError || "", /自动更换 10 次/);
  const proxyAlwaysLogs = await fetch(`${baseUrl}/api/jobs/${proxyAlwaysCreated.job.id}/logs`, { headers }).then((response) => response.json());
  assert.equal((proxyAlwaysLogs.logs.match(/个新代理会话/g) || []).length, 10);
  assert.doesNotMatch(proxyAlwaysLogs.logs, /正在检测第 11\//);

  const proxyConnectionResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "proxy-connection-retry@example.com", proxyUrl: rotatingProxy }),
  });
  assert.equal(proxyConnectionResponse.status, 201);
  const proxyConnectionCreated = await proxyConnectionResponse.json();
  await waitForJob(headers, proxyConnectionCreated.job.id, (value) => value.status === "completed");
  const proxyConnectionLogs = await fetch(`${baseUrl}/api/jobs/${proxyConnectionCreated.job.id}/logs`, { headers })
    .then((response) => response.json());
  assert.match(proxyConnectionLogs.logs, /HTTP 检测次数仍为 0\/10；连接失败 1\/20/);
  assert.equal((proxyConnectionLogs.logs.match(/个新代理会话/g) || []).length, 1);

  const proxyConnectionAlwaysResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "proxy-connection-always@example.com", proxyUrl: rotatingProxy }),
  });
  assert.equal(proxyConnectionAlwaysResponse.status, 201);
  const proxyConnectionAlwaysCreated = await proxyConnectionAlwaysResponse.json();
  const proxyConnectionAlwaysFailed = await waitForJob(
    headers,
    proxyConnectionAlwaysCreated.job.id,
    (value) => value.status === "failed",
  );
  assert.match(proxyConnectionAlwaysFailed.lastError || "", /连续失败 20 次/);

  // Cross-page failed filter & delete-failed in Auth workspace
  const authFailedPage = await (await fetch(`${baseUrl}/api/jobs?page=1&statusFilter=failed`, { headers })).json();
  assert.ok(authFailedPage.filterCounts.all === 27, `expected 27 total auth jobs, got ${authFailedPage.filterCounts.all}`);
  assert.ok(authFailedPage.filterCounts.failed >= 3, "跨页筛选失败应统计全部页的失败/阻断任务");
  assert.equal(authFailedPage.pagination.total, authFailedPage.filterCounts.failed);
  const failedEmailSet = new Set(authFailedPage.selection.map((item) => item.email));
  assert.equal(failedEmailSet.has("proxy-risk-always@example.com"), true);
  assert.equal(failedEmailSet.has("proxy-connection-always@example.com"), true);
  assert.equal(failedEmailSet.has("monitor-banned@example.com"), true);

  // “正常运行”只包含已完成、已上传到 Sub2API、不是 free 且未被永久跳过的账号，计数跨页统计
  const listAuthJobs = async (statusFilter) => {
    const items = [];
    for (let page = 1, totalPages = 1; page <= totalPages; page += 1) {
      const data = await (await fetch(`${baseUrl}/api/jobs?page=${page}&statusFilter=${statusFilter}`, { headers })).json();
      assert.equal(data.filter.statusFilter, statusFilter);
      assert.equal(data.pagination.total, data.filterCounts[statusFilter]);
      totalPages = data.pagination.totalPages;
      items.push(...data.jobs);
    }
    return items;
  };
  const expectedHealthyIds = (await listAuthJobs("all"))
    .filter((item) => item.status === "completed" && item.autoUploadStatus === "uploaded")
    .map((item) => item.id);
  assert.ok(expectedHealthyIds.length >= 1);
  assert.deepEqual((await listAuthJobs("healthy")).map((item) => item.id), expectedHealthyIds);

  const authDeleteFailedRes = await fetch(`${baseUrl}/api/jobs/delete-failed`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      emails: [
        "proxy-risk-always@example.com",
        "proxy-connection-always@example.com",
        "proxy-risk-retry@example.com",
      ],
    }),
  });
  const authDeleteFailed = await authDeleteFailedRes.json();
  assert.equal(authDeleteFailedRes.status, 200);
  assert.equal(authDeleteFailed.deleted, 2, "一键清理失败应只删除失败账号，保留已完成的 proxy-risk-retry");

  const deleteResponse = await fetch(`${baseUrl}/api/jobs/delete-batch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [
      jobId,
      profileJob.id,
      mfaPromptJobId,
      wrongEmailOtpJobId,
      ...batch.jobs.map((item) => item.id),
      proxyRetryCreated.job.id,
      proxyConnectionCreated.job.id,
      directRiskCreated.job.id,
      bannedJobId,
      manualPhoneJobId,
      phoneFallbackJobId,
      incompleteAuthorizationId,
      incompleteTotpId,
    ] }),
  });
  if (!deleteResponse.ok) {
    throw new Error(`delete request failed with HTTP ${deleteResponse.status}: ${await deleteResponse.text()}`);
  }
  const deleted = await deleteResponse.json();
  assert.equal(deleted.deleted, 25);

  const finalPage = await (await fetch(`${baseUrl}/api/jobs`, { headers })).json();
  assert.equal(finalPage.pagination.total, 0);
  console.log("console smoke tests passed");
} catch (error) {
  error.message = `${error.message}\nConsole output:\n${logs}`;
  throw error;
} finally {
  if (isRunning(child)) child.kill("SIGKILL");
  await Promise.race([childExit, delay(2_000)]);
  await new Promise((resolve) => sub2api.close(resolve));
  await fs.rm(outputRoot, { recursive: true, force: true });
}

async function waitForJson(url) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`console exited before startup with code ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {}
    await delay(100);
  }
  throw new Error(`console did not start at ${url}`);
}

function poolProxy(id, host) {
  return { id, name: host, protocol: "socks5", host, port: 443, username: `pooluser${id}`, password: `secret-pool-password-${id}`, status: "active" };
}

// 任务超过一页（20 条）时传入 email，按邮箱查询，避免目标落在后面的页。
async function waitForJob(headers, jobId, predicate, email = "") {
  const deadline = Date.now() + 10_000;
  let job = null;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/jobs?search=${encodeURIComponent(email)}`, { headers });
    assert.equal(response.status, 200);
    const page = await response.json();
    job = page.jobs.find((item) => item.id === jobId) || null;
    if (job && predicate(job)) return job;
    await delay(100);
  }
  const state = job && { status: job.status, prompt: job.prompt, attempt: job.attempt, mailStatus: job.mailStatus, mailApiError: job.mailApiError, lastError: job.lastError };
  throw new Error(`job ${jobId} did not reach the expected state: ${JSON.stringify(state)}`);
}

async function submitEmailOtp(headers, jobId) {
  await waitForJob(headers, jobId, (value) => value.status === "email_otp");
  const response = await fetch(`${baseUrl}/api/jobs/${jobId}/input`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "email_otp", value: "123456" }),
  });
  assert.equal(response.status, 200, await response.text());
  await waitForJob(headers, jobId, (value) => value.status !== "working");
}

async function waitFor(predicate) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(50);
  }
  throw new Error("condition did not become true before timeout");
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRunning(processHandle) {
  return processHandle.exitCode === null && processHandle.signalCode === null;
}

// 模拟只返回最新一封的收码接口：登录前没有验证码，登录后先出现更早那封，再出现真正需要的一封。
function createMailCodeMock() {
  const requests = new Map();
  return (id) => {
    const count = (requests.get(id) || 0) + 1;
    requests.set(id, count);
    if (count === 1) return { code: "no_code", message: "暂未收到验证码", retryable: true, success: false };
    const receivedAt = new Date(count === 2 ? Date.now() - 60_000 : Date.now()).toISOString().replace(/\.\d+Z$/, "+00:00");
    return { code: count === 2 ? "999999" : "123456", email: id, message_id: String(1_000_000 + count), received_at: receivedAt, success: true };
  };
}
