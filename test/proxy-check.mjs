import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TlsFingerprintTransport } from "../src/tls-transport.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixedProxy = "socks5h://user:pass@127.0.0.1:1";

function stubTransport(request) {
  const transport = new TlsFingerprintTransport({ enabled: true, profile: "chrome142" });
  transport.configure = async () => {};
  transport.request = request;
  return transport;
}

// 固定代理的 HTTP 拦截和连接失败都要带上可识别的标记，控制台据此切换代理。
await assert.rejects(
  stubTransport(async () => ({ status: 403, headers: new Headers() })).prepareProxy(fixedProxy, "https://chatgpt.com/"),
  /^Error: PROXY_CHECK_FAILED: 代理检测失败：HTTP 403$/,
);
await assert.rejects(
  stubTransport(async () => { throw new Error("connect refused"); }).prepareProxy(fixedProxy, "https://chatgpt.com/"),
  /^Error: PROXY_CHECK_FAILED: 代理检测失败：connect refused$/,
);

// 真实登录脚本连接一个不存在的本地代理：应输出切换标记，而不是普通错误。
const login = spawnSync(process.execPath, [
  path.join(projectRoot, "src", "protocol-login.mjs"),
  "--email",
  "proxy-check@example.com",
], {
  cwd: projectRoot,
  encoding: "utf8",
  env: { ...process.env, CHATGPT_PROXY_URL: "http://user:secret-proxy-pass@127.0.0.1:1", CHATGPT_LOGIN_PASSWORD: "test" },
  timeout: 45_000,
});
const output = `${login.stdout}\n${login.stderr}`;
assert.equal(login.status, 1, output);
assert.match(output, /\[proxy-risk-retry\] PROXY_CHECK_FAILED: 代理检测失败：/);
assert.doesNotMatch(output, /\[error\]/);
assert.doesNotMatch(output, /secret-proxy-pass/, "代理密码不得出现在输出中");

// 登录成功后，真实登录脚本要把实际使用的代理（含随机会话编号）告诉控制台，且不写入输出。
// 用假的 TLS 组件代替网络；Windows 不能直接执行脚本文件，跳过。
if (process.platform !== "win32") {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-login-proxy-"));
  try {
    const worker = path.join(tempRoot, "fake-tls-worker.mjs");
    const proxyLog = path.join(tempRoot, "proxies.txt");
    const exportPath = path.join(tempRoot, "sub2api.json");
    await fs.writeFile(worker, `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
if (process.argv[2] !== "-c") {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, operation, proxy } = JSON.parse(line);
    if (operation === "configure") fs.appendFileSync(${JSON.stringify(proxyLog)}, proxy + "\\n");
    const body = Buffer.from(JSON.stringify({ access_token: "new-access" })).toString("base64");
    console.log(JSON.stringify({ id, ok: true, result: { status: 200, headers: [], body, profile: "chrome142" } }));
  }
}
`, { mode: 0o755 });
    await fs.writeFile(exportPath, JSON.stringify({
      type: "sub2api-data",
      accounts: [{ credentials: { refresh_token: "old-refresh", access_token: "old-access" } }],
    }));
    const refresh = spawn(process.execPath, [
      path.join(projectRoot, "src", "protocol-login.mjs"), "--refresh-sub2api", exportPath, "--sub2api-out", exportPath,
    ], {
      cwd: projectRoot,
      env: { ...process.env, CHATGPT_PROXY_URL: "http://user-sid-template:secret-proxy-pass@proxy.example:8080", TOSUB2_PYTHON: worker },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      timeout: 30_000,
    });
    const messages = [];
    let refreshOutput = "";
    refresh.on("message", (message) => messages.push(message));
    refresh.stdout.on("data", (chunk) => { refreshOutput += chunk; });
    refresh.stderr.on("data", (chunk) => { refreshOutput += chunk; });
    const exitCode = await new Promise((resolve) => refresh.once("close", resolve));
    assert.equal(exitCode, 0, refreshOutput);
    const usedProxy = (await fs.readFile(proxyLog, "utf8")).trim().split("\n").at(-1);
    assert.match(usedProxy, /user-sid-\w+:secret-proxy-pass@proxy\.example:8080/);
    assert.doesNotMatch(usedProxy, /sid-template/);
    assert.deepEqual(messages, [{ type: "login-proxy", proxyUrl: usedProxy }]);
    assert.doesNotMatch(refreshOutput, /secret-proxy-pass/, "代理密码不得出现在输出中");
    assert.equal(JSON.parse(await fs.readFile(exportPath, "utf8")).accounts[0].credentials.access_token, "new-access");
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

console.log("proxy check tests passed");
