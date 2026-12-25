import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-mfa-workspace-"));
const outputRoot = path.join(tempRoot, "console-output");
const macCredentialRoot = path.join(tempRoot, "mac-credentials");
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;

const server = spawn(process.execPath, [
  path.join(projectRoot, "src", "console-server.mjs"),
  "--port", String(port),
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    ONBOARDING_PROTOCOL_SCRIPT: path.join(projectRoot, "test", "mock-protocol-login.mjs"),
    TOSUB2_MAC_CREDENTIAL_ROOT: macCredentialRoot,
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let serverLogs = "";
server.stdout.setEncoding("utf8");
server.stderr.setEncoding("utf8");
server.stdout.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
server.stderr.on("data", (chunk) => { serverLogs = `${serverLogs}${chunk}`.slice(-20_000); });
const serverExit = new Promise((resolve) => server.once("exit", resolve));

try {
  const bootstrap = await waitForBootstrap();
  const token = bootstrap.token;
  assert.equal(bootstrap.features.mfaIsolatedWorkspace, true);
  assert.equal(bootstrap.features.totpReset, true);
  assert.equal(bootstrap.features.logoutAllAfterTotpReset, true);

  const sharedEmail = "isolated-user@example.com";
  const oldSecret = "JBSWY3DPEHPK3PXP";
  const newSecret = "ONSWG4TFOQQHEZLTMV2A";

  // 1. Add account to Auth workspace
  const authBatch = await apiJson(token, "/api/jobs/batch", {
    method: "POST",
    body: JSON.stringify({
      text: `${sharedEmail}----AuthPass123!----${oldSecret}`,
    }),
  });
  assert.equal(authBatch.created, 1);
  const authJobId = authBatch.jobs[0].id;
  await waitForCondition(async () => {
    const page = await apiJson(token, "/api/jobs?page=1");
    return page.jobs.find((job) => job.id === authJobId)?.status === "completed";
  });

  // 2. Verify MFA workspace is completely empty (data does NOT leak from Auth!)
  const mfaBefore = await apiJson(token, "/api/mfa/jobs?page=1");
  assert.equal(mfaBefore.jobs.length, 0, "MFA workspace must not contain Auth jobs");
  assert.equal(mfaBefore.stats.total, 0);

  // 3. Batch import same email + another email into MFA workspace with reset_2fa + logoutAll
  const mfaOnlyEmail = "mfa-only@example.com";
  const mfaBatch = await apiJson(token, "/api/mfa/jobs/batch", {
    method: "POST",
    body: JSON.stringify({
      text: [
        `${sharedEmail}----MfaPass456!----${oldSecret}`,
        `${mfaOnlyEmail}----MfaPass789!----${oldSecret}`,
      ].join("\n"),
      action: "reset_2fa",
      logoutAll: true,
    }),
  });
  assert.equal(mfaBatch.created, 2);
  assert.equal(mfaBatch.started, 2);
  assert.equal(mfaBatch.logoutAll, true);
  const mfaSharedId = mfaBatch.jobs.find((job) => job.email === sharedEmail).id;
  const mfaOnlyId = mfaBatch.jobs.find((job) => job.email === mfaOnlyEmail).id;
  assert.notEqual(mfaSharedId, authJobId);

  // 4. Wait for both MFA resets to finish
  const mfaDonePage = await waitForCondition(async () => {
    const page = await apiJson(token, "/api/mfa/jobs?page=1");
    const done = page.jobs.filter((job) => job.status === "completed");
    return done.length === 2 ? page : null;
  });
  assert.equal(mfaDonePage.stats.resetDone, 2);
  assert.equal(mfaDonePage.stats.loggedOutAll, 2);
  for (const job of mfaDonePage.jobs) {
    assert.equal(job.totpResetCount, 1);
    assert.equal(job.logoutAllSucceeded, true);
    assert.ok(job.loggedOutAllAt);
  }

  // 5. Verify Auth workspace still has ONLY 1 job and was NEVER touched by MFA reset!
  const authAfterMfa = await apiJson(token, "/api/jobs?page=1");
  assert.equal(authAfterMfa.jobs.length, 1, "Auth workspace must not contain MFA-only jobs");
  assert.equal(authAfterMfa.jobs[0].id, authJobId);
  const authSourceRes = await fetch(`${baseUrl}/api/jobs/export-source`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-console-token": token },
    body: JSON.stringify({ ids: [authJobId] }),
  });
  const authSourceText = (await authSourceRes.text()).replace(/^\uFEFF/, "").trim();
  assert.equal(
    authSourceText,
    `${sharedEmail}----AuthPass123!----${oldSecret}`,
    "Auth credentials must remain completely isolated from MFA reset",
  );

  // 6. Verify MFA credential copy & export return the NEW 2FA secret
  const mfaCred = await apiJson(token, `/api/mfa/jobs/${mfaSharedId}/credential`);
  assert.equal(mfaCred.totpSecret, newSecret);
  assert.equal(mfaCred.line, `${sharedEmail}----MfaPass456!----${newSecret}`);

  const mfaExportText = await apiJson(token, "/api/mfa/jobs/export-text", {
    method: "POST",
    body: JSON.stringify({ ids: [mfaSharedId, mfaOnlyId] }),
  });
  assert.equal(mfaExportText.count, 2);
  assert.match(mfaExportText.text, new RegExp(`${sharedEmail}----MfaPass456!----${newSecret}`));
  assert.match(mfaExportText.text, new RegExp(`${mfaOnlyEmail}----MfaPass789!----${newSecret}`));

  // 7. Delete shared email from MFA workspace -> Auth workspace job & credentials MUST remain intact!
  await apiJson(token, "/api/mfa/jobs/delete-batch", {
    method: "POST",
    body: JSON.stringify({ ids: [mfaSharedId] }),
  });
  const mfaAfterDelete = await apiJson(token, "/api/mfa/jobs?page=1");
  assert.equal(mfaAfterDelete.jobs.length, 1);
  assert.equal(mfaAfterDelete.jobs[0].id, mfaOnlyId);

  const authAfterMfaDelete = await apiJson(token, "/api/jobs?page=1");
  assert.equal(authAfterMfaDelete.jobs.length, 1);
  assert.equal(authAfterMfaDelete.jobs[0].id, authJobId);

  // 8. Delete shared email from Auth workspace -> MFA workspace MUST remain intact!
  await apiJson(token, "/api/jobs/delete-batch", {
    method: "POST",
    body: JSON.stringify({ ids: [authJobId] }),
  });
  const authAfterSelfDelete = await apiJson(token, "/api/jobs?page=1");
  assert.equal(authAfterSelfDelete.jobs.length, 0);
  const mfaStillIntact = await apiJson(token, "/api/mfa/jobs?page=1");
  assert.equal(mfaStillIntact.jobs.length, 1);
  assert.equal(mfaStillIntact.jobs[0].id, mfaOnlyId);

  // 钥匙串出错只影响当前账号（用没有对应密钥的凭据文件模拟，仅 macOS）
  if (process.platform === "darwin") {
    const badId = crypto.createHash("sha256").update("mfa::mfa-keychain-bad@example.com").digest("hex");
    await fs.mkdir(macCredentialRoot, { recursive: true });
    await fs.writeFile(path.join(macCredentialRoot, `${badId}.enc`), "{}");
    const partialImport = await apiJson(token, "/api/mfa/jobs/batch", {
      method: "POST",
      body: JSON.stringify({
        text: "mfa-keychain-bad@example.com----MfaPass000!\nmfa-keychain-ok@example.com----MfaPass000!",
        action: "idle",
      }),
    });
    assert.equal(partialImport.created, 1);
    assert.deepEqual(partialImport.credentialFailures.map((item) => item.email), ["mfa-keychain-bad@example.com"]);
    const afterPartialImport = await apiJson(token, "/api/mfa/jobs?page=1");
    assert.equal(afterPartialImport.jobs.some((job) => job.email === "mfa-keychain-bad@example.com"), false, "凭据保存失败的账号不应留在列表里");
    const cleanup = await apiJson(token, "/api/mfa/jobs/delete-batch", {
      method: "POST",
      body: JSON.stringify({ ids: partialImport.jobs.map((job) => job.id) }),
    });
    assert.deepEqual(cleanup.credentialFailures, []);
    assert.equal(server.exitCode, null, "钥匙串出错后服务应继续运行");
  }

  // 旧 2FA 自动通过后又要求邮箱验证码：必须停在可以输入的状态。
  const extraEmailBatch = await apiJson(token, "/api/mfa/jobs/batch", {
    method: "POST",
    body: JSON.stringify({
      text: `mfa-extra-email@example.com----MfaPass321!----${oldSecret}`,
      action: "reset_2fa",
    }),
  });
  const extraEmailId = extraEmailBatch.jobs[0].id;
  const findExtraEmailJob = async (status) => {
    const page = await apiJson(token, "/api/mfa/jobs?page=1");
    const job = page.jobs.find((item) => item.id === extraEmailId);
    return job?.status === status ? job : null;
  };
  const extraEmailJob = await waitForCondition(() => findExtraEmailJob("email_otp"));
  assert.equal(extraEmailJob.prompt, "登录还需要邮箱验证码，请输入邮箱里最新收到的一封");
  await apiJson(token, `/api/mfa/jobs/${extraEmailId}/input`, {
    method: "POST",
    body: JSON.stringify({ action: "email_otp", value: "123456" }),
  });
  await waitForCondition(() => findExtraEmailJob("completed"));
  await apiJson(token, "/api/mfa/jobs/delete-batch", {
    method: "POST",
    body: JSON.stringify({ ids: [extraEmailId] }),
  });

  // 导入时带收码地址：自动取码完成，不停下来等人填，也不误用更早那封。
  const mailCodeMock = createMailCodeMock();
  const mailServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(mailCodeMock(new URL(req.url, "http://127.0.0.1").searchParams.get("id"))));
  });
  await new Promise((resolve) => mailServer.listen(0, "127.0.0.1", resolve));
  try {
    const autoMailBatch = await apiJson(token, "/api/mfa/jobs/batch", {
      method: "POST",
      body: JSON.stringify({
        text: `mfa-extra-email@example.com----MfaPass321!----${oldSecret}----http://127.0.0.1:${mailServer.address().port}/getcode?id=mfa-extra-email@example.com`,
        action: "reset_2fa",
      }),
    });
    const autoMailId = autoMailBatch.jobs[0].id;
    assert.equal(autoMailBatch.jobs[0].autoEmailOtp, true);
    const autoMailJob = await waitForCondition(async () => {
      const page = await apiJson(token, "/api/mfa/jobs?page=1");
      const job = page.jobs.find((item) => item.id === autoMailId);
      return ["completed", "failed"].includes(job?.status) ? job : null;
    });
    assert.equal(autoMailJob.status, "completed", autoMailJob.lastError || autoMailJob.totpSetupError || "");
    await apiJson(token, "/api/mfa/jobs/delete-batch", {
      method: "POST",
      body: JSON.stringify({ ids: [autoMailId] }),
    });
  } finally {
    await new Promise((resolve) => mailServer.close(resolve));
  }

  // Cross-page failed filter + one-click delete-failed test:
  // Create 2 failing accounts first, then 21 newer idle accounts so the 2 failed accounts sit on Page 2.
  const failedBatch = await apiJson(token, "/api/mfa/jobs/batch", {
    method: "POST",
    body: JSON.stringify({
      text: [
        "mfa-deactivated-1@example.com----pass1----JBSWY3DPEHPK3PXP",
        "mfa-deactivated-2@example.com----pass2----JBSWY3DPEHPK3PXP",
      ].join("\n"),
      action: "reset_2fa",
      logoutAll: true,
    }),
  });
  assert.equal(failedBatch.created, 2);
  await waitForCondition(async () => {
    const page = await apiJson(token, "/api/mfa/jobs?page=1&statusFilter=failed");
    return page.pagination.total === 2 ? page : null;
  });

  await delay(20);
  const fillerLines = Array.from(
    { length: 21 },
    (_, i) => `mfa-filler-${String(i + 1).padStart(2, "0")}@example.com----pass-filler----JBSWY3DPEHPK3PXP`,
  );
  const fillerBatch = await apiJson(token, "/api/mfa/jobs/batch", {
    method: "POST",
    body: JSON.stringify({ text: fillerLines.join("\n"), action: "idle" }),
  });
  assert.equal(fillerBatch.created, 21);

  const page1All = await apiJson(token, "/api/mfa/jobs?page=1");
  assert.equal(page1All.jobs.length, 20);
  assert.equal(page1All.filterCounts.all, 24, "全部计数必须跨分页统计");
  assert.equal(page1All.filterCounts.failed, 2, "即使失败账号在第二页，第一页的失败计数也必须准确显示 2");
  assert.equal(page1All.jobs.filter((job) => job.status === "failed").length, 0, "确认两个失败账号确实已被挤到第二页");

  const filteredFailed = await apiJson(token, "/api/mfa/jobs?page=1&statusFilter=failed");
  assert.equal(filteredFailed.jobs.length, 2, "筛选失败应直接跨分页返回全部 2 个失败账号");
  assert.equal(filteredFailed.pagination.total, 2);
  assert.equal(filteredFailed.selection.length, 2);
  assert.equal(filteredFailed.trackerIndex.length, 24, "trackerIndex 应保留全部账号状态用于批次进度追踪");

  const crossPageSearch = await apiJson(token, "/api/mfa/jobs?page=1&search=deactivated-2");
  assert.equal(crossPageSearch.jobs.length, 1, "跨页搜索应直接命中第二页账号");
  assert.equal(crossPageSearch.jobs[0].email, "mfa-deactivated-2@example.com");

  const deleteFailedRes = await apiJson(token, "/api/mfa/jobs/delete-failed", {
    method: "POST",
    body: JSON.stringify({}),
  });
  assert.equal(deleteFailedRes.deleted, 2, "一键清理失败应直接删除全部 2 个失败账号");

  const afterDeleteFailed = await apiJson(token, "/api/mfa/jobs?page=1&statusFilter=failed");
  assert.equal(afterDeleteFailed.jobs.length, 0);
  assert.equal(afterDeleteFailed.filterCounts.failed, 0);
  assert.equal(afterDeleteFailed.filterCounts.all, 22, "一键清理失败不得误删正常或已完成账号");

  console.log("isolated MFA workspace smoke tests passed");
} catch (error) {
  error.message = `${error.message}\nServer output:\n${serverLogs}`;
  throw error;
} finally {
  if (server.exitCode === null) server.kill("SIGTERM");
  await Promise.race([serverExit, delay(3_000)]);
  if (server.exitCode === null) server.kill("SIGKILL");
  await fs.rm(tempRoot, { recursive: true, force: true });
}

async function waitForBootstrap() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`server exited early with code ${server.exitCode}`);
    try {
      const res = await fetch(`${baseUrl}/api/bootstrap`);
      if (res.ok) return res.json();
    } catch {}
    await delay(150);
  }
  throw new Error("console server bootstrap timed out");
}

async function apiJson(token, endpoint, options = {}) {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-console-token": token,
      ...(options.headers || {}),
    },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${endpoint} failed with HTTP ${res.status}: ${data.error || JSON.stringify(data)}`);
  return data;
}

async function waitForCondition(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(120);
  }
  throw new Error("Timed out waiting for condition");
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      srv.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
