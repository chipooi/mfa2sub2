import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createQualityChecker } from "../src/quality-check.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-quality-"));
const SAFETY = { "x-codex-safety-buffering-enabled": "true" };

// 模拟 Codex 接口：按邮箱取预设行为，每个邮箱的请求都记录下来。
// 它同时充当 HTTP 代理，用代理用户名区分不同的代理。
const upstreamReplies = new Map();
const upstreamRequests = [];
const activeByProxy = new Map();
let maxPerProxy = 0;
let maxProxies = 0;
const upstream = await listen(async (req, res) => {
  const body = JSON.parse(await readBody(req));
  const claims = JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url").toString("utf8"));
  const wav = Buffer.from(body.input[0].content[0].audio_url.replace("data:audio/wav;base64,", ""), "base64");
  assert.equal(req.url, `${upstream.url}/backend-api/codex/responses`, "请求必须经过账号的代理");
  const proxy = req.headers["proxy-authorization"];
  activeByProxy.set(proxy, (activeByProxy.get(proxy) || 0) + 1);
  maxPerProxy = Math.max(maxPerProxy, activeByProxy.get(proxy));
  maxProxies = Math.max(maxProxies, activeByProxy.size);
  assert.equal(wav.toString("latin1", 0, 4) + wav.toString("latin1", 8, 12), "RIFFWAVE");
  assert.equal(wav.readUInt32LE(40), wav.length - 44, "音频长度应与文件头一致");
  const kind = wav.length > 1_000 ? "beep" : "silent";
  upstreamRequests.push({ email: claims.email, kind, model: body.model, accountId: req.headers["chatgpt-account-id"], proxy: proxyUser(proxy) });
  const reply = upstreamReplies.get(claims.email)({
    kind,
    count: upstreamRequests.filter((item) => item.email === claims.email).length,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (activeByProxy.get(proxy) === 1) activeByProxy.delete(proxy);
  else activeByProxy.set(proxy, activeByProxy.get(proxy) - 1);
  res.writeHead(reply.status || 200, { "content-type": "text/event-stream", ...reply.headers });
  res.end(reply.body);
});
const streamReply = (text) => [
  { type: "response.created" },
  { type: "response.output_text.delta", delta: text },
  { type: "response.completed" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const errorBody = (error) => JSON.stringify({ error });
const full = () => ({ headers: SAFETY, body: streamReply("ok") });
const degraded = ({ kind }) => ({ body: streamReply(kind === "beep" ? "NO_AUDIO" : "I can't hear any audio.") });
const requestsFor = (email) => upstreamRequests.filter((item) => item.email === email);
const proxyUser = (header) => Buffer.from(header.replace("Basic ", ""), "base64").toString("utf8").split(":")[0];
const lastProxyOf = (email) => requestsFor(email).at(-1).proxy;
const proxyFor = (name) => upstream.url.replace("http://", `http://${name}:pass@`);
const tokenFor = (email) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.signature`;

// 1. 判定规则
const checker = createQualityChecker({ baseUrl: upstream.url, retryDelayMs: 1 });
const cases = [
  ["带处理标记", full, "full", 1],
  ["提示音频太短", () => ({ status: 400, body: errorBody({ code: "audio_too_short" }) }), "full", 1],
  ["两次都忽略音频", degraded, "degraded", 2],
  ["复验时恢复正常", ({ kind }) => (kind === "beep" ? { headers: SAFETY, body: streamReply("BEEP") } : degraded({ kind })), "full", 2],
  ["复验失败时保留第一次结果", ({ kind }) => (kind === "beep" ? { status: 429, body: errorBody({ code: "usage_limit_reached" }) } : degraded({ kind })), "degraded", 5],
  ["不支持音频", () => ({ status: 400, body: errorBody({ message: "Audio input is not supported" }) }), "degraded", 2],
  ["令牌失效", () => ({ status: 401, body: errorBody({ code: "token_expired" }) }), null, 1, /需要重新登录$/],
  ["限流", () => ({ status: 429, body: errorBody({ code: "usage_limit_reached" }) }), null, 4, /限流/],
  ["工作区停用", () => ({ status: 403, body: errorBody({ code: "workspace_deactivated" }) }), null, 4, /停用/],
  ["没有模型权限", () => ({ status: 400, body: errorBody({ code: "model_not_found" }) }), null, 4, /gpt-6\.3-astra/],
  ["一直报 502", () => ({ status: 502, body: "<html>bad gateway</html>" }), null, 4, /HTTP 502/],
  ["网页拦截", () => ({ status: 403, body: "<html>blocked</html>" }), null, 4, /HTTP 403/],
  ["流中途报错", () => ({ body: `data: ${JSON.stringify({ type: "response.created" })}\n\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { message: "overloaded" } } })}\n\n` }), null, 4, /overloaded/],
  ["流被截断", () => ({ body: `data: ${JSON.stringify({ type: "response.created" })}\n\n` }), null, 4, /完整结果/],
  ["重试一次后成功", ({ count }) => (count === 1 ? { status: 500, body: "" } : full()), "full", 2],
  ["第 3 次重试成功", ({ count }) => (count <= 3 ? { status: 429, body: errorBody({ code: "rate_limit_exceeded" }) } : full()), "full", 4],
];
await Promise.all(cases.map(async ([name, reply, status, requestCount, reason], index) => {
  const email = `case-${index}@example.com`;
  upstreamReplies.set(email, reply);
  const result = await checker.check({ accessToken: tokenFor(email), accountId: `account-${index}`, proxyUrl: proxyFor(`proxy-${index}`) });
  assert.equal(result.status, status, `${name}：${result.reason}`);
  if (reason) assert.match(result.reason, reason, name);
  assert.equal(requestsFor(email).length, requestCount, `${name}：请求次数`);
  assert.deepEqual([requestsFor(email)[0].model, requestsFor(email)[0].accountId], ["gpt-6.3-astra", `account-${index}`]);
}));
const DEAD_PROXY = "socks5h://user:secret-proxy-pass@127.0.0.1:1";
const deadProxy = await checker.check({ accessToken: tokenFor("case-0@example.com"), proxyUrl: DEAD_PROXY });
assert.deepEqual(deadProxy, { status: null, kind: "network", reason: "代理连接失败，已重试 3 次" }, "代理故障不能算降智，也不能改用本机网络");
assert.equal(requestsFor("case-0@example.com").length, 1);
// 连不上时换下一个代理；都连不上时最多换 3 次
const spareProxies = [DEAD_PROXY, proxyFor("spare")];
const switched = await checker.check(
  { accessToken: tokenFor("case-0@example.com"), proxyUrl: DEAD_PROXY },
  { switchProxy: async () => spareProxies.shift() },
);
assert.deepEqual([switched.status, lastProxyOf("case-0@example.com")], ["full", "spare"]);
let switchCount = 0;
const allDead = await checker.check(
  { accessToken: tokenFor("case-0@example.com"), proxyUrl: DEAD_PROXY },
  { switchProxy: async () => { switchCount += 1; return DEAD_PROXY; } },
);
assert.deepEqual([allDead.reason, switchCount], ["代理连接失败，已换 3 个代理重试 3 次", 3]);
upstreamReplies.set("limited@example.com", () => ({ status: 429, body: errorBody({ code: "usage_limit_reached" }) }));
assert.equal((await checker.check({ accessToken: tokenFor("limited@example.com"), proxyUrl: proxyFor("limited") })).kind, "limited");
assert.equal((await checker.check({ accessToken: "not-a-token" })).status, null);
assert.match((await checker.check({ accessToken: tokenFor("case-0@example.com") })).reason, /没有配置代理/);
assert.equal(requestsFor("case-0@example.com").length, 2, "没有代理时不能用本机网络测试");
assert.match((await createQualityChecker({ curlCommand: "tosub2-missing-curl" }).check({ accessToken: tokenFor("x"), proxyUrl: proxyFor("x") })).reason, /curl/);

// 同一个代理一次只测一个账号，不同代理同时测
maxPerProxy = 0;
maxProxies = 0;
const sharedResults = await Promise.all(Array.from({ length: 12 }, (_, index) => {
  const email = `shared-${index}@example.com`;
  upstreamReplies.set(email, full);
  return checker.check({ accessToken: tokenFor(email), proxyUrl: proxyFor(`shared-${index % 3}`) });
}));
assert.ok(sharedResults.every(({ status }) => status === "full"));
assert.deepEqual([maxPerProxy, maxProxies], [1, 3]);

// 2. 控制台：登录后自动测试、降智不自动上传、一键测试、筛选、巡检
const created = [];
const remoteUpdates = [];
let remoteErrorAccounts = [];
const sub2api = await listen(async (req, res) => {
  const body = await readBody(req);
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  let data = {};
  if (req.method === "POST" && pathname === "/api/v1/admin/accounts/batch") {
    const accounts = JSON.parse(body).accounts;
    created.push(...accounts.map((account) => account.credentials.email));
    data = { success: accounts.length, failed: 0, results: accounts.map(({ name }) => ({ name, success: true })) };
  } else if (req.method === "GET" && pathname === "/api/v1/admin/accounts") {
    const items = searchParams.get("status") === "error" ? remoteErrorAccounts : [];
    data = { items, total: items.length, page: 1, page_size: 100, pages: 1 };
  } else if (req.method === "PUT") {
    remoteUpdates.push(pathname);
  } else if (req.method === "GET" && pathname === "/api/v1/admin/proxies/all") {
    const { port } = new URL(upstream.url);
    data = [
      { id: 1, name: "dead", protocol: "http", host: "127.0.0.1", port: 1, status: "active" },
      { id: 2, name: "alive", protocol: "http", host: "127.0.0.1", port: Number(port), username: "pool-alive", password: "pass", status: "active" },
    ];
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 0, message: "success", data }));
});
const sub2apiConfig = { baseUrl: sub2api.url, adminApiKey: "test-admin-key", groupIds: [] };

const FULL = "quality-full@example.com";
const DEGRADED = "quality-degraded@example.com";
const UNKNOWN = "quality-unknown@example.com";
const FREE = "quality-free@example.com";
const BECOMES_FREE = "quality-becomes-free@example.com";
const LOGIN_FAILS = "quality-login-fails@example.com";
const DEAD_POOL = "quality-dead-pool@example.com";
const freeId = "11111111-1111-4111-8111-111111111111";
const BUSY_FREE = "login-hang-free@example.com";
const busyFreeId = "22222222-2222-4222-8222-222222222222";
for (const [id, email] of [[freeId, FREE], [busyFreeId, BUSY_FREE]]) {
  await fs.mkdir(path.join(outputRoot, id));
  await fs.writeFile(path.join(outputRoot, id, "sub2api-import-oauth.json"), JSON.stringify({
    type: "sub2api-data",
    version: 1,
    accounts: [{ name: `oauth---${email}`, credentials: { email, access_token: tokenFor(email), plan_type: "free" } }],
  }));
  await fs.writeFile(path.join(outputRoot, id, "job-meta.json"), JSON.stringify({
    version: 1, email, status: "completed", result_saved: true, plan_type: "free",
  }));
}
upstreamReplies.set(FULL, full);
upstreamReplies.set(DEGRADED, degraded);
upstreamReplies.set(UNKNOWN, () => ({ status: 401, body: errorBody({ code: "token_expired" }) }));
upstreamReplies.set(FREE, full);

const portProbe = await listen(() => {});
const consolePort = new URL(portProbe.url).port;
await portProbe.close();
const baseUrl = `http://127.0.0.1:${consolePort}`;
const child = spawn(process.execPath, [
  path.join(projectRoot, "src", "console-server.mjs"), "--host", "127.0.0.1", "--port", consolePort,
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    CHATGPT_BASE: upstream.url,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    ONBOARDING_PROTOCOL_SCRIPT: path.join(projectRoot, "test", "mock-protocol-login.mjs"),
    SUB2API_AUTO_REPAIR_COOLDOWN_MS: "0",
    TOSUB2_MAC_CREDENTIAL_ROOT: path.join(outputRoot, "test-mac-credentials"),
    TOSUB2_TLS_PROFILE: "chrome142",
    QUALITY_CHECK_RETRY_DELAY_MS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let logs = "";
child.stdout.on("data", (chunk) => { logs += chunk; });
child.stderr.on("data", (chunk) => { logs += chunk; });
const childExit = new Promise((resolve) => child.once("exit", resolve));

let headers = {};
try {
  const bootstrap = await waitFor("控制台启动", () => api("/api/bootstrap").catch(() => null));
  headers = { "content-type": "application/json", "x-console-token": bootstrap.token };

  await api("/api/jobs/batch", {
    text: [FULL, DEGRADED, UNKNOWN].map((email) => `${email}----saved-test-password`).join("\n"),
    proxyUrl: proxyFor("console-sid-template"),
    autoUploadSub2Api: true,
    sub2apiConfig,
  });
  await waitFor("满血和未测出的账号上传", async () => (await findJob(FULL)).autoUploadStatus === "uploaded"
    && (await findJob(UNKNOWN)).autoUploadStatus === "uploaded"
    && (await findJob(DEGRADED)).autoUploadStatus === "skipped");
  assert.deepEqual([...created].sort(), [FULL, UNKNOWN], "降智账号不应自动上传");
  const degradedJob = await findJob(DEGRADED);
  assert.deepEqual([degradedJob.quality, degradedJob.autoUploadError], ["degraded", "账号降智，未自动上传 Sub2API"]);
  assert.equal((await findJob(FULL)).quality, "full");
  const unknownJob = await findJob(UNKNOWN);
  assert.equal(unknownJob.quality, "untested");
  assert.match(unknownJob.qualityError, /需要重新登录/);
  assert.deepEqual([unknownJob.attempt, requestsFor(UNKNOWN).length], [1, 1], "刚登录完就失效时不自动重登，避免反复登录");
  assert.equal((await findJob(FREE)).quality, null);

  // 每次登录都会换会话编号，测试必须用登录时那个会话，而不是账号配置里的原始代理。
  const loginProxy = lastProxyOf(FULL);
  assert.match(loginProxy, /^console-sid-\w+$/);
  assert.notEqual(loginProxy, "console-sid-template");
  assert.notEqual(loginProxy, lastProxyOf(DEGRADED), "不同账号登录时的会话不同");
  assert.ok(requestsFor(DEGRADED).every(({ proxy }) => proxy === lastProxyOf(DEGRADED)), "复验也用同一个代理");
  // 之后只改代理、不重新登录，令牌仍来自原来的代理，继续用它测试。
  await api("/api/jobs/batch", { text: `${FULL}----saved-test-password`, proxyUrl: proxyFor("changed"), autoUploadSub2Api: false });
  const requestCount = requestsFor(FULL).length;
  await api("/api/jobs/quality-check", { emails: [FULL] });
  await waitFor("更换代理后重新测试", async () => requestsFor(FULL).length > requestCount && (await api("/api/jobs")).stats.qualityChecking === 0);
  assert.equal(lastProxyOf(FULL), loginProxy);

  const { filterCounts } = await api("/api/jobs");
  assert.deepEqual([filterCounts.full, filterCounts.degraded, filterCounts.untested], [1, 1, 1]);
  assert.deepEqual(await emailsIn("full"), [FULL]);
  assert.deepEqual(await emailsIn("degraded"), [DEGRADED]);
  assert.deepEqual(await emailsIn("untested"), [UNKNOWN]);

  // 巡检：降智账号不重登；满血账号重登后变成降智，也不更新 Sub2API。
  const checkMonitor = async (email) => {
    remoteErrorAccounts = [{ id: 91, name: `oauth---${email}`, platform: "openai", status: "error", credentials: { email } }];
    return (await api("/api/sub2api/monitor/check", {})).result;
  };
  await api("/api/sub2api/monitor", { enabled: true, config: sub2apiConfig });
  const skipped = await checkMonitor(DEGRADED);
  assert.deepEqual([skipped.degraded, skipped.started], [1, 0], JSON.stringify(skipped));
  upstreamReplies.set(FULL, degraded);
  const repaired = await checkMonitor(FULL);
  assert.deepEqual([repaired.degraded, repaired.started], [0, 1], JSON.stringify(repaired));
  await waitFor("重登后标记为降智", async () => (await findJob(FULL)).quality === "degraded" && (await findJob(FULL)).autoUploadStatus === "skipped");
  assert.equal(lastProxyOf(FULL), "changed", "重新登录后改用新登录的代理");
  assert.deepEqual(remoteUpdates, [], "重登后降智的账号不应更新到 Sub2API");
  assert.equal((await checkMonitor(FULL)).degraded, 1, "之后的巡检应跳过它");
  remoteErrorAccounts = [];

  // 一键测试：跳过 free；恢复满血后清掉“未上传”的提示。
  upstreamReplies.set(FULL, full);
  upstreamReplies.set(DEGRADED, full);
  assert.deepEqual(await api("/api/jobs/quality-check", {}), { started: 3, skippedFree: 2, skipped: 0 });
  await waitFor("一键测试完成", async () => (await api("/api/jobs")).stats.qualityChecking === 0
    && (await findJob(UNKNOWN)).attempt === 2 && (await findJob(UNKNOWN)).autoUploadStatus === "uploaded");
  assert.deepEqual((await emailsIn("full")).sort(), [DEGRADED, FULL]);
  const recovered = await findJob(DEGRADED);
  assert.deepEqual([recovered.autoUploadStatus, recovered.autoUploadError], ["idle", null]);
  assert.equal(requestsFor(FREE).length, 0, "free 账号不应发起测试");

  // 令牌失效：重新登录一次再测，仍失效就不再重登；恢复后标记并更新到 Sub2API。
  const stillExpired = await findJob(UNKNOWN);
  assert.deepEqual([stillExpired.attempt, stillExpired.quality], [2, "untested"]);
  assert.match(stillExpired.qualityError, /需要重新登录/);
  created.length = 0;
  let expiredReplies = 1;
  upstreamReplies.set(UNKNOWN, () => (expiredReplies-- > 0 ? { status: 401, body: "" } : full()));
  await api("/api/jobs/quality-check", { emails: [UNKNOWN] });
  await waitFor("重登后测出满血并上传", async () => (await findJob(UNKNOWN)).quality === "full" && created.includes(UNKNOWN));
  assert.equal((await findJob(UNKNOWN)).attempt, 3);

  // 重登后变成 free 或登录失败的，不再处理。
  for (const email of [BECOMES_FREE, LOGIN_FAILS]) upstreamReplies.set(email, full);
  await api("/api/jobs/batch", {
    text: `${BECOMES_FREE}----saved-test-password\n${LOGIN_FAILS}----saved-test-password`,
    proxyUrl: proxyFor("console-sid-template"),
  });
  await waitFor("付费账号登录并测试完", async () => (await findJob(BECOMES_FREE)).quality === "full" && (await findJob(LOGIN_FAILS)).quality === "full");
  for (const email of [BECOMES_FREE, LOGIN_FAILS]) upstreamReplies.set(email, () => ({ status: 401, body: "" }));
  await api("/api/jobs/quality-check", { emails: [BECOMES_FREE, LOGIN_FAILS] });
  await waitFor("重登结束", async () => (await findJob(BECOMES_FREE)).planType === "free" && (await findJob(LOGIN_FAILS)).status === "failed");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual([(await findJob(BECOMES_FREE)).attempt, (await findJob(LOGIN_FAILS)).attempt], [2, 2], "异常后不应再次登录");
  assert.deepEqual([requestsFor(BECOMES_FREE).length, requestsFor(LOGIN_FAILS).length], [2, 2], "异常后不应再测试");
  const abnormalIds = [(await findJob(BECOMES_FREE)).id, (await findJob(LOGIN_FAILS)).id];

  // 账号绑定的代理连不上时，换用代理池里的其他代理测试，绑定关系不变。
  upstreamReplies.set(DEAD_POOL, full);
  await api("/api/jobs/batch", {
    text: `${DEAD_POOL}----saved-test-password`,
    autoUploadSub2Api: true,
    sub2apiConfig: { ...sub2apiConfig, proxyPoolMode: "selected", proxyIds: [1, 2], useProxyPoolForLogin: true },
  });
  await waitFor("换代理后测出满血", async () => (await findJob(DEAD_POOL)).quality === "full");
  assert.deepEqual([lastProxyOf(DEAD_POOL), (await findJob(DEAD_POOL)).sub2apiProxyId], ["pool-alive", 1]);
  await waitFor("上传完成", async () => (await findJob(DEAD_POOL)).autoUploadStatus === "uploaded");
  await api("/api/jobs/delete-batch", { ids: [...abnormalIds, (await findJob(DEAD_POOL)).id] });

  // 只测当前筛选结果或选中的账号；降智账号仍可手动上传。
  upstreamReplies.set(DEGRADED, degraded);
  assert.equal((await api("/api/jobs/quality-check", { statusFilter: "full", search: "quality-degraded" })).started, 1);
  await waitFor("重新标记为降智", async () => (await findJob(DEGRADED)).quality === "degraded");
  await assert.rejects(api("/api/jobs/quality-check", { ids: [freeId] }), /没有可以测试的账号/);
  created.length = 0;
  await api("/api/sub2api/upload", { ids: [degradedJob.id], config: sub2apiConfig });
  assert.deepEqual([created, (await findJob(DEGRADED)).autoUploadStatus], [[DEGRADED], "uploaded"]);

  // 没测出来时保留上一次的标记；标记写入任务记录，重启后仍在。
  upstreamReplies.set(DEGRADED, () => ({ status: 429, body: errorBody({ code: "usage_limit_reached" }) }));
  await api("/api/jobs/quality-check", { ids: [degradedJob.id] });
  await waitFor("记录没测出来的原因", async () => (await findJob(DEGRADED)).qualityError);
  assert.deepEqual([(await findJob(DEGRADED)).quality, (await findJob(DEGRADED)).qualityLimited], ["degraded", true]);
  const metadata = JSON.parse(await fs.readFile(path.join(outputRoot, degradedJob.id, "job-meta.json"), "utf8"));
  assert.deepEqual([metadata.quality_status, metadata.quality_limited], ["degraded", true]);

  // 一键清理 free：遵守当前搜索范围，不删付费账号和正在登录的 free 账号。
  assert.equal((await api("/api/jobs")).filterCounts.deletableFree, 2);
  await api(`/api/jobs/${busyFreeId}/relogin`, {});
  await waitFor("free 账号正在登录", async () => (await findJob(BUSY_FREE)).status !== "completed");
  assert.equal((await findJob(BUSY_FREE)).planType, "free");
  assert.equal((await api("/api/jobs/delete-free", { search: FULL })).deleted, 0);
  assert.deepEqual((await api("/api/jobs/delete-free", {})).ids, [freeId]);
  await assert.rejects(fs.access(path.join(outputRoot, freeId)), { code: "ENOENT" });
  const remaining = await api("/api/jobs");
  assert.deepEqual(remaining.selection.map((job) => job.email).sort(), [BUSY_FREE, DEGRADED, FULL, UNKNOWN].sort());
  assert.equal(remaining.filterCounts.deletableFree, 0);
} catch (error) {
  console.error(logs.slice(-4_000));
  throw error;
} finally {
  // 删除测试账号，同时清掉系统钥匙串里的测试密码。
  await api("/api/jobs")
    .then(({ selection }) => api("/api/jobs/delete-batch", { ids: selection.map((job) => job.id) }))
    .catch((error) => console.error(`清理测试账号失败：${error.message}`));
  child.kill("SIGTERM");
  await Promise.race([childExit, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  checker.close();
  await Promise.all([upstream.close(), sub2api.close()]);
  await fs.rm(outputRoot, { recursive: true, force: true });
}

console.log("quality check smoke tests passed");

async function api(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, body
    ? { method: "POST", headers, body: JSON.stringify(body) }
    : { headers });
  const data = await response.json();
  if (!response.ok) throw new Error(`${pathname} ${response.status}: ${data.error}`);
  return data;
}

async function findJob(email) {
  return (await api(`/api/jobs?search=${encodeURIComponent(email)}`)).jobs[0];
}

async function emailsIn(statusFilter) {
  return (await api(`/api/jobs?statusFilter=${statusFilter}`)).selection.map((job) => job.email);
}

async function waitFor(name, predicate) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`等待超时：${name}`);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function listen(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      console.error(error);
      res.writeHead(599).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
