import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

// 智商测试：给 Codex 接口发一段音频，看上游是否真的处理了它。
// 满血账号的响应会带 x-codex-safety-buffering-enabled: true，或直接指出音频太短；
// 降智账号会悄悄丢掉音频，照常返回一段文字。
const DEFAULT_MODEL = "gpt-6.3-astra";
const USER_AGENT = "codex_cli_rs/0.179.0";
const SAFETY_HEADER = "x-codex-safety-buffering-enabled";
const CONCURRENCY = 20;
const REQUEST_TIMEOUT_SECONDS = 30;
const CONNECT_TIMEOUT_SECONDS = 10;
// 没测出来时最多再试几次；每次等待时间翻倍。
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ACCESS_TOKEN_PATTERN = /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/;

// 5 毫秒静音：满血账号会因音频太短直接返回，不消耗额度。
const SILENT_PROBE = {
  instructions: "Listen to this audio clip.",
  audio: readAudio("silence-5ms.wav"),
};
// 0.6 秒 880Hz 蜂鸣：只在静音探测判为降智时用来复验。
const BEEP_PROBE = {
  instructions: "If you hear an audio tone in this message, reply with the single word BEEP. "
    + "If no audio was provided, reply with NO_AUDIO.",
  audio: readAudio("beep-880hz.wav"),
};

function readAudio(name) {
  return readFileSync(new URL(`./audio/${name}`, import.meta.url)).toString("base64");
}

export function isTestableAccessToken(token) {
  return ACCESS_TOKEN_PATTERN.test(String(token || ""));
}

// check() 返回 { status, reason, kind }：status 为 "full"（满血）、"degraded"（降智）或 null（没测出来）。
// 没测出来时 kind 可能是 "limited"（限流或额度用完）或 "expired"（访问令牌失效）。
export function createQualityChecker({
  baseUrl = "https://chatgpt.com",
  model = DEFAULT_MODEL,
  curlCommand = "curl",
  retryDelayMs = RETRY_DELAY_MS,
} = {}) {
  const endpoint = `${String(baseUrl).replace(/\/$/, "")}/backend-api/codex/responses`;
  const shutdown = new AbortController();
  const waiting = [];
  const busyProxies = new Set();

  // 同一个代理一次只测一个账号，避免同 IP 批量请求。
  // urgent 用于刚登录完、等着上传的账号，排在一键测试的队伍前面。
  function acquireProxy(proxyUrl, urgent) {
    return new Promise((start) => {
      const item = { proxyUrl, start };
      if (urgent) waiting.unshift(item);
      else waiting.push(item);
      startWaiting();
    });
  }

  function releaseProxy(proxyUrl) {
    busyProxies.delete(proxyUrl);
    startWaiting();
  }

  function startWaiting() {
    while (busyProxies.size < CONCURRENCY) {
      const index = waiting.findIndex((item) => !busyProxies.has(item.proxyUrl));
      if (index < 0) return;
      const [item] = waiting.splice(index, 1);
      busyProxies.add(item.proxyUrl);
      item.start();
    }
  }

  // 代理连不上时先换代理；没有可换的才隔一会儿用原代理重试。account.proxyUrl 始终是当前占用的代理。
  async function probe(account, { instructions, audio }, judge, { urgent, switchProxy }) {
    let result;
    let switched = 0;
    for (let retry = 0; retry <= MAX_RETRIES; retry += 1) {
      const nextProxyUrl = retry && result.kind === "network" ? await switchProxy?.() : null;
      if (nextProxyUrl) {
        switched += 1;
        releaseProxy(account.proxyUrl);
        account.proxyUrl = nextProxyUrl;
        await acquireProxy(nextProxyUrl, urgent);
      } else if (retry) {
        await sleep(retryDelayMs * 2 ** (retry - 1), undefined, { signal: shutdown.signal }).catch(() => {});
      }
      if (shutdown.signal.aborted) return { status: null, reason: "服务正在关闭" };
      const response = await requestWithCurl(curlCommand, endpoint, account, {
        model,
        instructions,
        input: [{
          role: "user",
          content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${audio}` }],
        }],
        stream: true,
        store: false,
      }, shutdown.signal);
      if (response.fatal) return { status: null, reason: response.fatal };
      result = response.networkError
        ? { status: null, kind: "network", reason: response.networkError }
        : judge(response, model);
      // 令牌失效重试也没用，要重新登录。
      if (result.status || result.kind === "expired") return result;
    }
    return { ...result, reason: `${result.reason}，已${switched ? `换 ${switched} 个代理` : ""}重试 ${MAX_RETRIES} 次` };
  }

  return {
    // switchProxy() 返回下一个可用的代理地址，没有时返回 null。
    async check({ accessToken, accountId = "", proxyUrl = "" }, { urgent = false, switchProxy = null } = {}) {
      if (!isTestableAccessToken(accessToken)) return { status: null, reason: "导入文件里没有可用的访问令牌" };
      if (!proxyUrl) return { status: null, reason: "账号没有配置代理，不会用本机网络测试" };
      const account = { accessToken, accountId, proxyUrl };
      await acquireProxy(proxyUrl, urgent);
      try {
        const first = await probe(account, SILENT_PROBE, judgeSilentProbe, { urgent, switchProxy });
        if (first.status !== "degraded") return first;
        // 复验没有结论时，仍以第一次的结果为准。
        const second = await probe(account, BEEP_PROBE, judgeBeepProbe, { urgent, switchProxy });
        return second.status ? second : first;
      } finally {
        releaseProxy(account.proxyUrl);
      }
    },
    close() {
      shutdown.abort();
    },
  };
}

function judgeSilentProbe(response, model) {
  if (response.headers[SAFETY_HEADER] === "true" || /audio_too_short/i.test(response.body)) {
    return { status: "full", reason: "音频已被正常处理" };
  }
  return judgeFailure(response, model) || { status: "degraded", reason: "音频被忽略" };
}

function judgeBeepProbe(response, model) {
  const failure = judgeFailure(response, model);
  if (failure) return failure;
  const saidNoAudio = /NO_AUDIO/i.test(response.reply);
  if (response.headers[SAFETY_HEADER] === "true" && !saidNoAudio) {
    return { status: "full", reason: "复验时音频已被正常处理" };
  }
  return { status: "degraded", reason: saidNoAudio ? "音频被忽略，模型表示没有收到音频" : "两次测试都没有音频处理标记" };
}

// 请求没有正常完成时说明原因，不能把限流、令牌失效或网络错误算成降智。
function judgeFailure({ status, body, completed, failure }, model) {
  const text = body.toLowerCase();
  if (status === 401) return { status: null, kind: "expired", reason: "访问令牌已失效，需要重新登录" };
  if (status === 429 || /usage_limit_reached|rate_limit_exceeded/.test(failure ? text : "")) {
    return { status: null, kind: "limited", reason: "账号额度已用完或被限流，稍后再测" };
  }
  if ([402, 403].includes(status) && /deactivated|subscription/.test(text)) {
    return { status: null, reason: "工作区已停用或订阅已失效" };
  }
  if (status === 400 && text.includes("audio input is not supported")) {
    return { status: "degraded", reason: "接口不支持音频输入" };
  }
  if (status === 400 && /model_not_found|model_not_in_accessible_catalog|is not supported when using codex/.test(text)) {
    return { status: null, reason: `账号没有 ${model} 的使用权限` };
  }
  if (status !== 200) {
    return { status: null, reason: `接口返回 HTTP ${status}${failure ? `：${failure}` : ""}` };
  }
  if (failure || !completed) {
    return { status: null, reason: failure ? `接口返回错误：${failure}` : "接口没有返回完整结果" };
  }
  return null;
}

// 令牌和代理密码通过标准输入传给 curl，避免出现在系统进程列表里。
function requestWithCurl(curlCommand, endpoint, { accessToken, accountId, proxyUrl }, payload, signal) {
  const config = [
    ["url", endpoint],
    ["proxy", proxyUrl],
    // 置空，避免系统的 NO_PROXY 让请求绕过账号代理、暴露本机 IP。
    ["noproxy", ""],
    ["header", `Authorization: Bearer ${accessToken}`],
    ...(accountId ? [["header", `ChatGPT-Account-Id: ${accountId}`]] : []),
    ["header", "Content-Type: application/json"],
    ["header", "Accept: text/event-stream"],
    ["user-agent", USER_AGENT],
    ["data-raw", JSON.stringify(payload)],
  ].map(([name, value]) => `${name} = "${escapeCurlValue(value)}"\n`).join("");

  return new Promise((resolve) => {
    const child = spawn(curlCommand, [
      "-q", "--silent", "--include", "--suppress-connect-headers", "--no-buffer",
      "--connect-timeout", String(CONNECT_TIMEOUT_SECONDS),
      "--max-time", String(REQUEST_TIMEOUT_SECONDS),
      "--config", "-",
    ], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, signal, killSignal: "SIGKILL" });
    const chunks = [];
    let size = 0;
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("error", (error) => {
      if (error.name === "AbortError") resolve({ fatal: "服务正在关闭" });
      else resolve({ fatal: error.code === "ENOENT" ? "没有找到系统自带的 curl 命令" : `无法运行 curl：${error.code || error.message}` });
    });
    child.on("close", (code) => {
      const response = code === 0 ? parseHttpResponse(Buffer.concat(chunks).toString("utf8")) : null;
      resolve(response || { networkError: describeCurlFailure(code) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(config);
  });
}

function describeCurlFailure(code) {
  if (code === 28) return "请求超时";
  if ([5, 7, 97].includes(code)) return "代理连接失败";
  return `网络请求失败（curl ${code ?? "已中断"}）`;
}

function escapeCurlValue(value) {
  return String(value).replace(/[\\"]/g, "\\$&").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function parseHttpResponse(raw) {
  let rest = raw;
  for (;;) {
    const match = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n([\s\S]*?)\r?\n\r?\n/.exec(rest);
    if (!match) return null;
    rest = rest.slice(match[0].length);
    const status = Number(match[1]);
    if (status < 200) continue;
    const headers = Object.fromEntries(match[2].split(/\r?\n/).map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim().toLowerCase()];
    }));
    return { status, headers, body: rest, ...readEvents(rest) };
  }
}

function readEvents(body) {
  const events = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => parseJson(line.slice(5)));
  const failed = events.find((event) => ["response.failed", "error"].includes(event?.type)) || (events.length ? null : parseJson(body));
  const error = failed?.response?.error || failed?.error || failed?.detail || failed;
  return {
    completed: events.some((event) => event?.type === "response.completed"),
    reply: events.filter((event) => event?.type === "response.output_text.delta").map((event) => event.delta || "").join(""),
    failure: error ? String(error.message || error.code || (typeof error === "string" ? error : "未知错误")).slice(0, 160) : "",
  };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
