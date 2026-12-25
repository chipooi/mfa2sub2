import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

console.log("proxy check tests passed");
