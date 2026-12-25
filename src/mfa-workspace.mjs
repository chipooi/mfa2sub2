import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

import { recordCredentialFailure, settleAccounts } from "./credential-store.mjs";

const MAX_ACTIVE_MFA_JOBS = 20;
const MAX_BATCH_MFA_JOBS = 500;
const MAX_PROXY_RISK_RETRIES = 10;
const MAX_LOG_CHARS = 80_000;
const PAGE_SIZE = 20;
const DEFAULT_TLS_PROFILE = "chrome146";
const MAIL_POLL_INTERVAL_MS = 2_500;
const MAIL_POLL_TIMEOUT_MS = 10 * 60_000;
const MFA_META_FILENAME = "mfa-job-meta.json";
const TOTP_SETUP_RESULT_FILENAME = "totp-setup-result.json";
const PASSWORD_ADD_RESULT_FILENAME = "password-add-result.json";
const MFA_CREDENTIAL_PREFIX = "mfa::";

export const MFA_WORKSPACE_DIRNAME = "mfa-workspace";

export function createMfaWorkspace(deps) {
  const {
    outputRoot,
    workspaceRoot,
    protocolScript,
    credentialStore,
    parseBatchEntries,
    normalizeLoginCredentials,
    normalizeProxyUrl,
    normalizeTotpSecret,
    normalizeEmailFilter,
    isEmail,
    generateStrongPassword,
    httpError,
    sendJson,
    readJson,
    extractResponseMessage,
    sanitizeLog,
    downloadTimestamp,
    getMailRequestConfig,
    fetchMailboxOtpCandidates,
    filterMailboxOtpCandidatesByRequestTime,
    validateMailApiUrl,
    proxySupportsSessionRotation,
  } = deps;

  const mfaRoot = path.join(outputRoot, MFA_WORKSPACE_DIRNAME);
  const mfaJobs = new Map();
  const emailLocks = new Map();
  let shuttingDown = false;
  let queuePaused = false;

  function credentialKey(email) {
    return `${MFA_CREDENTIAL_PREFIX}${String(email || "").trim().toLowerCase()}`;
  }

  async function saveStoredCredentials(email, credentials = {}) {
    const password = typeof credentials.password === "string" ? credentials.password : "";
    const totpSecret = credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "";
    const proxyUrl = credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : "";
    if (!password && !totpSecret && !proxyUrl) {
      await deleteStoredCredentials(email);
      return true;
    }
    try {
      await credentialStore.save(credentialKey(email), { password, totpSecret, proxyUrl });
    } catch (error) {
      if (error?.status === 501) return false;
      throw error;
    }
    return true;
  }

  async function loadStoredCredentials(email) {
    try {
      const data = await credentialStore.load(credentialKey(email));
      return {
        password: typeof data.password === "string" ? data.password : "",
        totpSecret: data.totpSecret ? normalizeTotpSecret(data.totpSecret) : "",
        proxyUrl: data.proxyUrl ? normalizeProxyUrl(data.proxyUrl) : null,
      };
    } catch {
      return { password: "", totpSecret: "", proxyUrl: null };
    }
  }

  async function deleteStoredCredentials(email) {
    try {
      await credentialStore.delete(credentialKey(email));
    } catch (error) {
      if (error?.status === 501) return;
      throw error;
    }
  }

  async function withEmailLock(email, task) {
    const key = String(email || "").trim().toLowerCase();
    const previous = emailLocks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const chain = previous.then(() => current, () => current);
    emailLocks.set(key, chain);
    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (emailLocks.get(key) === chain) emailLocks.delete(key);
    }
  }

  function findJobByEmail(email) {
    const key = String(email || "").trim().toLowerCase();
    for (const job of mfaJobs.values()) {
      if (job.email.toLowerCase() === key) return job;
    }
    return null;
  }

  function isActiveStatus(status) {
    return [
      "queued",
      "totp_starting",
      "password_add_starting",
      "working",
      "password",
      "email_otp",
      "mfa_otp",
      "totp_setup_otp",
      "finalizing",
    ].includes(status);
  }

  function occupiesActiveSlot(job) {
    return isActiveStatus(job.status) && job.status !== "queued";
  }

  function canResetTotp(job) {
    return !isActiveStatus(job.status);
  }

  function canSetupTotp(job) {
    if (isActiveStatus(job.status)) return false;
    return !job.totpSecret && !job.hasTotpCredential && !job.totpKnownEnabled;
  }

  function canAddPassword(job) {
    if (isActiveStatus(job.status)) return false;
    return !job.password && !job.hasPasswordCredential;
  }

  function touch(job) {
    job.updatedAt = new Date().toISOString();
  }

  function appendLog(job, text) {
    job.logs = `${job.logs}${sanitizeLog(text)}`.slice(-MAX_LOG_CHARS);
  }

  function recordOperation(job, type) {
    job.lastOperationType = type;
    job.lastOperationAt = new Date().toISOString();
  }

  function setStage(job, status, prompt) {
    if (!isActiveStatus(job.status) && job.status !== "queued") return;
    job.status = status;
    job.prompt = prompt;
    job.lastError = null;
    touch(job);
  }

  function getQueuePosition(target) {
    if (target.status !== "queued") return 0;
    const queued = [...mfaJobs.values()]
      .filter((job) => job.status === "queued")
      .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)));
    return queued.findIndex((job) => job.id === target.id) + 1;
  }

  function saveMetadata(job) {
    const metadataPath = path.join(job.outputDir, MFA_META_FILENAME);
    job.metadataWritePromise = (job.metadataWritePromise || Promise.resolve())
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(job.outputDir, { recursive: true });
        const data = {
          version: 1,
          id: job.id,
          email: job.email,
          status: job.status,
          prompt: job.prompt,
          created_at: job.createdAt,
          updated_at: job.updatedAt,
          last_operation_at: job.lastOperationAt,
          last_operation_type: job.lastOperationType,
          completed_at: job.completedAt,
          last_error: job.lastError,
          login_mode: job.loginMode,
          has_password: Boolean(job.password || job.hasPasswordCredential),
          has_totp_key: Boolean(job.totpSecret || job.hasTotpCredential),
          totp_known_enabled: Boolean(job.totpKnownEnabled),
          proxy_configured: Boolean(job.proxyUrl),
          mail_api_url: job.mailApiUrl || null,
          mail_request_body: job.mailRequestBody || "",
          attempt: Number(job.attempt || 0),
          totp_reset_count: Number(job.totpResetCount || 0),
          last_totp_reset_at: job.lastTotpResetAt || null,
          logout_all_requested: Boolean(job.logoutAllRequested),
          logout_all_succeeded: Boolean(job.logoutAllSucceeded),
          logged_out_all_at: job.loggedOutAllAt || null,
          logout_all_error: job.logoutAllError || null,
          totp_setup_error: job.totpSetupError || null,
          password_add_error: job.passwordAddError || null,
          password_added_at: job.passwordAddedAt || null,
        };
        const tempPath = `${metadataPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        await fs.rename(tempPath, metadataPath);
      });
    return job.metadataWritePromise;
  }

  function publicJob(job) {
    return {
      id: job.id,
      email: job.email,
      status: job.status,
      prompt: job.status === "queued"
        ? `排队中，前方还有 ${Math.max(0, getQueuePosition(job) - 1)} 条任务`
        : job.prompt,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      lastOperationAt: job.lastOperationAt || job.createdAt,
      lastOperationType: job.lastOperationType || "import",
      completedAt: job.completedAt,
      lastError: job.lastError,
      loginMode: job.loginMode || (job.password || job.hasPasswordCredential ? "password" : "email_otp"),
      hasPassword: Boolean(job.password || job.hasPasswordCredential),
      hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
      totpKnownEnabled: Boolean(job.totpKnownEnabled || job.totpSecret || job.hasTotpCredential),
      autoEmailOtp: Boolean(job.mailApiUrl),
      mailStatus: job.mailStatus || "manual",
      mailApiError: job.mailApiError || null,
      totpSetupSecret: job.status === "totp_setup_otp" ? job.totpSetupSecret : null,
      totpSetupUri: job.status === "totp_setup_otp" ? job.totpSetupUri : null,
      totpSetupError: job.totpSetupError || null,
      totpResetCount: Number(job.totpResetCount || 0),
      lastTotpResetAt: job.lastTotpResetAt || null,
      logoutAllRequested: Boolean(job.logoutAllRequested),
      logoutAllSucceeded: Boolean(job.logoutAllSucceeded),
      loggedOutAllAt: job.loggedOutAllAt || null,
      logoutAllError: job.logoutAllError || null,
      passwordAddError: job.passwordAddError || null,
      passwordAddedAt: job.passwordAddedAt || null,
      proxyConfigured: Boolean(job.proxyUrl),
      canResetTotp: canResetTotp(job),
      canSetupTotp: canSetupTotp(job),
      canAddPassword: canAddPassword(job),
      attempt: Number(job.attempt || 0),
      queuePosition: job.status === "queued" ? getQueuePosition(job) : 0,
    };
  }

  function publicSelectionJob(job) {
    return {
      id: job.id,
      email: job.email,
      status: job.status,
      attempt: Number(job.attempt || 0),
      hasPassword: Boolean(job.password || job.hasPasswordCredential),
      hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
      totpResetCount: Number(job.totpResetCount || 0),
      logoutAllSucceeded: Boolean(job.logoutAllSucceeded),
      canResetTotp: canResetTotp(job),
      canSetupTotp: canSetupTotp(job),
      canAddPassword: canAddPassword(job),
    };
  }

  function listSortedJobs() {
    return [...mfaJobs.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function resolveSelectedJobs(ids) {
    if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, "请至少选择一个 MFA 账号");
    const uniqueIds = [...new Set(ids.map((id) => String(id)))];
    if (uniqueIds.length > MAX_BATCH_MFA_JOBS) throw httpError(400, `一次最多操作 ${MAX_BATCH_MFA_JOBS} 个账号`);
    const selected = uniqueIds.map((id) => mfaJobs.get(id));
    if (selected.some((job) => !job)) throw httpError(404, "部分 MFA 账号不存在，请刷新页面后重试");
    return selected;
  }

  function isRunningStatus(status) {
    return ["queued", "totp_starting", "password_add_starting", "working", "finalizing"].includes(status);
  }

  function isAttentionStatus(status) {
    return ["email_otp", "password", "mfa_otp", "totp_setup_otp"].includes(status);
  }

  function isFailedStatus(status) {
    return ["failed", "canceled"].includes(status);
  }

  function isResetDoneJob(job) {
    return Number(job.totpResetCount || 0) > 0
      || (job.status === "completed" && Boolean(job.totpSecret || job.hasTotpCredential));
  }

  function isPendingResetJob(job) {
    return !isRunningStatus(job.status)
      && !isAttentionStatus(job.status)
      && !isFailedStatus(job.status)
      && Number(job.totpResetCount || 0) === 0
      && job.status !== "completed";
  }

  function normalizeMfaStatusFilter(value) {
    const raw = String(value || "all").trim().toLowerCase();
    return ["all", "running", "attention", "reset_done", "pending_reset", "failed"].includes(raw) ? raw : "all";
  }

  function matchesMfaStatusFilter(job, statusFilter) {
    if (statusFilter === "running") return isRunningStatus(job.status);
    if (statusFilter === "attention") return isAttentionStatus(job.status);
    if (statusFilter === "reset_done") return isResetDoneJob(job);
    if (statusFilter === "pending_reset") return isPendingResetJob(job);
    if (statusFilter === "failed") return isFailedStatus(job.status);
    return true;
  }

  function matchesSearchTerm(job, search) {
    if (!search) return true;
    return job.email.toLowerCase().includes(search) || job.id.toLowerCase().includes(search);
  }

  function sendJobsPage(res, requestedPage, options = {}) {
    const emailFilter = Array.isArray(options) ? options : (options?.emails || null);
    const statusFilter = normalizeMfaStatusFilter(options?.statusFilter);
    const search = String(options?.search || "").trim().toLowerCase();
    const allJobs = listSortedJobs();
    const emailSet = emailFilter?.length ? new Set(emailFilter) : null;
    const baseJobs = allJobs.filter((job) => {
      if (emailSet && !emailSet.has(job.email.toLowerCase())) return false;
      if (!matchesSearchTerm(job, search)) return false;
      return true;
    });
    const filterCounts = {
      all: baseJobs.length,
      running: baseJobs.filter((job) => isRunningStatus(job.status)).length,
      attention: baseJobs.filter((job) => isAttentionStatus(job.status)).length,
      resetDone: baseJobs.filter(isResetDoneJob).length,
      pendingReset: baseJobs.filter(isPendingResetJob).length,
      failed: baseJobs.filter((job) => isFailedStatus(job.status)).length,
    };
    const visibleJobs = statusFilter === "all"
      ? baseJobs
      : baseJobs.filter((job) => matchesMfaStatusFilter(job, statusFilter));
    const total = visibleJobs.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(requestedPage, totalPages);
    const start = (page - 1) * PAGE_SIZE;
    sendJson(res, 200, {
      jobs: visibleJobs.slice(start, start + PAGE_SIZE).map(publicJob),
      selection: visibleJobs.map(publicSelectionJob),
      trackerIndex: allJobs.map((job) => ({
        id: job.id,
        status: job.status,
        attempt: Number(job.attempt || 0),
        logoutAllSucceeded: Boolean(job.logoutAllSucceeded),
      })),
      pagination: { page, pageSize: PAGE_SIZE, total, totalPages, totalAll: allJobs.length },
      filter: {
        active: Boolean(emailSet),
        requested: emailFilter?.length || 0,
        matched: total,
        statusFilter,
        search,
      },
      filterCounts,
      stats: {
        total: allJobs.length,
        active: allJobs.filter(occupiesActiveSlot).length,
        queued: allJobs.filter((job) => job.status === "queued").length,
        completed: allJobs.filter((job) => job.status === "completed").length,
        failed: allJobs.filter((job) => isFailedStatus(job.status)).length,
        attention: allJobs.filter((job) => isAttentionStatus(job.status)).length,
        hasTotp: allJobs.filter((job) => job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled).length,
        resetDone: allJobs.filter((job) => Number(job.totpResetCount || 0) > 0).length,
        loggedOutAll: allJobs.filter((job) => Boolean(job.logoutAllSucceeded)).length,
        canAddPassword: allJobs.filter(canAddPassword).length,
      },
    });
  }

  async function createOrUpdateAccount(email, credentials = {}, options = {}) {
    const normalized = normalizeLoginCredentials(credentials);
    const hasProxyUpdate = Object.hasOwn(options, "proxyUrl");
    const proxyUrl = hasProxyUpdate ? normalizeProxyUrl(options.proxyUrl) : null;
    let existing = findJobByEmail(email);
    let created = false;
    if (!existing) {
      created = true;
      const id = crypto.randomUUID();
      const outputDir = path.join(mfaRoot, id);
      await fs.mkdir(outputDir, { recursive: true });
      const createdAt = new Date().toISOString();
      existing = {
        id,
        email,
        status: "idle",
        prompt: "已导入 MFA 工作区，点击右侧按钮开始重设或配置",
        createdAt,
        updatedAt: createdAt,
        lastOperationAt: createdAt,
        lastOperationType: "import",
        completedAt: null,
        outputDir,
        totpResultPath: path.join(outputDir, TOTP_SETUP_RESULT_FILENAME),
        passwordAddResultPath: path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME),
        logs: "[mfa-workspace] 账号已导入独立 MFA 工作区（与登录授权数据隔离）。\n",
        lastError: null,
        child: null,
        parserTail: "",
        loginMode: normalized.loginMode,
        password: normalized.password,
        totpSecret: normalized.totpSecret,
        hasPasswordCredential: Boolean(normalized.password),
        hasTotpCredential: Boolean(normalized.totpSecret),
        totpKnownEnabled: Boolean(normalized.totpSecret),
        proxyUrl,
        mailApiUrl: normalized.mailApiUrl,
        mailRequestBody: normalized.mailRequestBody,
        mailSeenCandidateKeys: new Set(),
        mailCandidateCounts: new Map(),
        mailStatus: normalized.mailApiUrl ? "baseline" : "manual",
        mailApiError: null,
        mailPollRunning: false,
        mailPollToken: null,
        mailOtpRequestedAt: null,
        attempt: 0,
        runId: null,
        runMode: null,
        queueRunId: null,
        queuedMode: null,
        queuedAt: null,
        queuedStartPrompt: null,
        queuedOptions: null,
        totpSetupSecret: null,
        totpSetupUri: null,
        totpSetupError: null,
        totpResultLoading: false,
        totpResetRequested: false,
        totpResetCount: 0,
        lastTotpResetAt: null,
        logoutAllRequested: false,
        logoutAllSucceeded: false,
        loggedOutAllAt: null,
        logoutAllError: null,
        passwordAddError: null,
        passwordAddedAt: null,
        pendingNewPassword: null,
        proxyRiskRetryCount: 0,
        proxyRiskRestarting: false,
        metadataWritePromise: null,
      };
      await saveStoredCredentials(email, existing);
      mfaJobs.set(id, existing);
      await saveMetadata(existing);
    } else {
      if (normalized.password) {
        existing.password = normalized.password;
        existing.hasPasswordCredential = true;
        existing.loginMode = "password";
      }
      if (normalized.totpSecret) {
        existing.totpSecret = normalized.totpSecret;
        existing.hasTotpCredential = true;
        existing.totpKnownEnabled = true;
      }
      if (normalized.mailApiUrl) {
        existing.mailApiUrl = normalized.mailApiUrl;
        existing.mailRequestBody = normalized.mailRequestBody;
        existing.mailStatus = "baseline";
      }
      if (hasProxyUpdate && proxyUrl !== undefined) {
        existing.proxyUrl = proxyUrl;
      }
      await saveStoredCredentials(existing.email, existing);
      touch(existing);
      await saveMetadata(existing);
    }

    const action = String(options.action || "idle").trim();
    const logoutAll = options.logoutAll !== undefined ? Boolean(options.logoutAll) : action === "reset_2fa";
    let started = false;
    if (action === "reset_2fa" && canResetTotp(existing)) {
      await startTotpOperation(existing, { reset: true, logoutAll, proxyUrl: hasProxyUpdate ? proxyUrl : undefined });
      started = true;
    } else if (action === "setup_2fa" && canSetupTotp(existing)) {
      await startTotpOperation(existing, { reset: false, logoutAll, proxyUrl: hasProxyUpdate ? proxyUrl : undefined });
      started = true;
    } else if (action === "add_password" && canAddPassword(existing)) {
      await startPasswordAddOperation(existing, { proxyUrl: hasProxyUpdate ? proxyUrl : undefined });
      started = true;
    }
    return { job: existing, created, updated: !created, started };
  }

  async function reloadMissingCredentials(job) {
    if (
      (job.password || !job.hasPasswordCredential)
      && (job.totpSecret || !job.hasTotpCredential)
      && job.proxyUrl
    ) return;
    const stored = await loadStoredCredentials(job.email);
    job.password ||= stored.password;
    job.totpSecret ||= stored.totpSecret;
    job.proxyUrl ||= stored.proxyUrl;
    if (job.password) job.hasPasswordCredential = true;
    if (job.totpSecret) job.hasTotpCredential = true;
  }

  async function startTotpOperation(job, options = {}) {
    const reset = Boolean(options.reset);
    const logoutAll = options.logoutAll !== undefined ? Boolean(options.logoutAll) : reset;
    if (isActiveStatus(job.status)) {
      throw httpError(409, `${job.email} 当前正在执行 MFA 操作，请等待完成或先取消`);
    }
    await reloadMissingCredentials(job);
    if (!reset && (job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled)) {
      throw httpError(409, "该账号已启用 2FA，请使用“重设 2FA”操作");
    }
    if (options.proxyUrl !== undefined) {
      job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
      await saveStoredCredentials(job.email, job);
    }
    stopMailPolling(job);
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await removePrivateFile(job.totpResultPath);
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    job.totpSetupError = null;
    job.totpResultLoading = false;
    job.totpResetRequested = reset;
    job.logoutAllRequested = logoutAll;
    job.logoutAllError = null;
    job.proxyRiskRetryCount = 0;
    job.proxyRiskRestarting = false;
    job.lastError = null;
    job.parserTail = "";
    job.attempt = Number(job.attempt || 0) + 1;
    recordOperation(job, reset ? "reset_2fa" : "setup_2fa");
    appendLog(
      job,
      `\n[${reset ? "2fa-reset" : "2fa"}] 第 ${job.attempt} 次${reset ? "重设 2FA" : "设置 2FA"}${logoutAll ? "（完成后退出所有登录设备）" : ""}。\n`,
    );
    enqueueJob(
      job,
      "totp_setup",
      reset
        ? "正在验证账号并重设 2FA"
        : "正在验证账号并设置 2FA",
      { reset, logoutAll },
    );
  }

  async function startPasswordAddOperation(job, options = {}) {
    if (!canAddPassword(job)) {
      throw httpError(409, "只能为尚未保存密码且非运行中的 MFA 账号添加密码");
    }
    await reloadMissingCredentials(job);
    if (options.proxyUrl !== undefined) {
      job.proxyUrl = normalizeProxyUrl(options.proxyUrl);
      await saveStoredCredentials(job.email, job);
    }
    stopMailPolling(job);
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await removePrivateFile(job.passwordAddResultPath);
    job.pendingNewPassword = generateStrongPassword();
    job.passwordAddError = null;
    job.proxyRiskRetryCount = 0;
    job.proxyRiskRestarting = false;
    job.lastError = null;
    job.parserTail = "";
    job.attempt = Number(job.attempt || 0) + 1;
    recordOperation(job, "add_password");
    appendLog(job, `\n[password-add] 第 ${job.attempt} 次为无密码账号生成并添加随机强密码。\n`);
    enqueueJob(job, "password_add", "正在验证账号并准备添加密码", {});
  }

  function enqueueJob(job, mode, startPrompt, modeOptions = {}) {
    job.queueRunId = null;
    job.status = "queued";
    job.prompt = "已加入 MFA 任务队列";
    job.queuedMode = mode;
    job.queuedAt = new Date().toISOString();
    job.queuedStartPrompt = startPrompt;
    job.queuedOptions = modeOptions;
    touch(job);
    void saveMetadata(job).catch(() => {});
    scheduleQueuedJobs();
  }

  function scheduleQueuedJobs() {
    if (shuttingDown || queuePaused) return;
    let availableSlots = MAX_ACTIVE_MFA_JOBS - [...mfaJobs.values()].filter(occupiesActiveSlot).length;
    if (availableSlots <= 0) return;
    const queuedJobs = [...mfaJobs.values()]
      .filter((job) => job.status === "queued")
      .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)));
    for (const job of queuedJobs.slice(0, availableSlots)) {
      const mode = job.queuedMode || "totp_setup";
      const modeOptions = job.queuedOptions || {};
      const queueRunId = crypto.randomUUID();
      job.queueRunId = queueRunId;
      job.status = mode === "password_add" ? "password_add_starting" : "totp_starting";
      job.prompt = job.queuedStartPrompt || (mode === "password_add" ? "正在准备添加密码" : "正在准备 2FA 操作");
      job.queuedAt = null;
      touch(job);
      void saveMetadata(job).catch(() => {});
      void prepareAndLaunchJob(job, mode, modeOptions, queueRunId);
      availableSlots -= 1;
      if (availableSlots <= 0) break;
    }
  }

  async function prepareAndLaunchJob(job, mode, modeOptions, queueRunId) {
    try {
      if (mailApiUrlForJob(job)) await loadMailboxBaseline(job);
      if (!isActiveStatus(job.status) || job.status === "queued" || job.queueRunId !== queueRunId) return;
      launchJob(job, mode, modeOptions);
    } catch (error) {
      failMfaJob(job, `准备 MFA 任务失败：${error.message}`);
      scheduleQueuedJobs();
    }
  }

  function launchJob(job, mode, modeOptions = {}) {
    const runId = crypto.randomUUID();
    job.runId = runId;
    job.runMode = mode;
    job.mailOtpRequestedAt = null;
    const reset = Boolean(modeOptions.reset ?? job.totpResetRequested);
    const logoutAll = Boolean(modeOptions.logoutAll ?? job.logoutAllRequested);
    const args = mode === "password_add"
      ? [
          protocolScript,
          "--email",
          job.email,
          "--add-password",
          "--password-add-result",
          job.passwordAddResultPath,
          "--verbose",
        ]
      : [
          protocolScript,
          "--email",
          job.email,
          "--setup-totp",
          ...(reset ? ["--reset-totp"] : []),
          ...(logoutAll ? ["--logout-all"] : []),
          "--totp-result",
          job.totpResultPath,
          "--verbose",
        ];

    const child = spawn(process.execPath, args, {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        CHATGPT_LOGIN_PASSWORD: job.password || "",
        CHATGPT_TOTP_SECRET: job.totpSecret || "",
        CHATGPT_NEW_PASSWORD: mode === "password_add" ? job.pendingNewPassword || "" : "",
        CHATGPT_PROXY_URL: job.proxyUrl || "",
        CHATGPT_PROXY_MAX_ATTEMPTS: String(Math.max(0, MAX_PROXY_RISK_RETRIES - (job.proxyRiskRetryCount || 0))),
        TOSUB2_TLS_PROFILE:
          String(process.env.TOSUB2_TLS_PROFILE || "").trim()
          || (!job.proxyUrl ? DEFAULT_TLS_PROFILE : ""),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    job.child = child;

    child.stdout.on("data", (chunk) => {
      if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"), mode, modeOptions);
    });
    child.stderr.on("data", (chunk) => {
      if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"), mode, modeOptions);
    });
    child.on("error", (error) => {
      void withEmailLock(job.email, async () => {
        if (job.runId !== runId) return;
        failMfaJob(job, `无法启动 MFA 进程：${error.message}`);
        scheduleQueuedJobs();
      });
    });
    child.on("close", (code, signal) => {
      void withEmailLock(job.email, () => handleChildClose(job, { code, signal, mode, runId }))
        .catch((error) => {
          if (job.runId === runId || job.runId === null) {
            failMfaJob(job, `MFA 收尾处理失败：${error.message}`);
            scheduleQueuedJobs();
          }
        });
    });
  }

  function consumeOutput(job, text, mode, modeOptions) {
    appendLog(job, text);
    job.parserTail = `${job.parserTail}${text}`.slice(-4_000);
    const scan = job.parserTail;

    const requestedAtMatches = [...scan.matchAll(/\[email-otp-requested-at\]\s*([^\r\n]+)/g)];
    if (requestedAtMatches.length) {
      const latest = requestedAtMatches.at(-1)[1].trim();
      if (latest && latest !== job.mailOtpRequestedAt) job.mailOtpRequestedAt = latest;
    }

    if (
      !job.proxyRiskRestarting
      && scan.includes("[proxy-risk-retry]")
      && job.proxyUrl
      && proxySupportsSessionRotation(job.proxyUrl)
      && (job.proxyRiskRetryCount || 0) < MAX_PROXY_RISK_RETRIES
    ) {
      job.proxyRiskRestarting = true;
      job.proxyRiskRetryCount = (job.proxyRiskRetryCount || 0) + 1;
      stopMailPolling(job);
      job.runId = crypto.randomUUID();
      job.child?.kill("SIGTERM");
      job.child = null;
      job.parserTail = "";
      appendLog(job, `\n[proxy-risk] 检测到代理风控，正在自动更换会话并重试（第 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 次）。\n`);
      setStage(job, "working", `代理触发风控，正在换线重试（${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}）`);
      job.proxyRiskRestarting = false;
      launchJob(job, mode, modeOptions);
      return;
    }

    if (scan.includes("[1/3] Sign in") || scan.includes("[1/4] Sign in")) {
      setStage(job, "working", "正在登录验证账号身份");
    }
    if (scan.includes("[ok] Password accepted")) {
      setStage(job, "working", "密码验证通过，正在进入下一步");
    }
    if (scan.includes("[ok] 2FA verification accepted")) {
      setStage(job, "working", "原 2FA 验证通过，正在读取安全配置");
    }
    if (scan.includes("[2/3] Check current 2FA status")) {
      setStage(job, "working", "正在检查当前 2FA 状态");
    }
    if (scan.includes("[2fa-reset-disabling]")) {
      setStage(job, "working", "正在解绑原有 2FA 密钥");
    }
    if (scan.includes("[2fa-reset-disabled]")) {
      setStage(job, "working", "旧 2FA 已移除，正在生成新 2FA 密钥");
    }
    if (scan.includes("[2fa-setup-ready]") && !job.totpResultLoading && !job.totpSetupSecret) {
      job.totpResultLoading = true;
      setStage(job, "working", "新 2FA 密钥已生成，正在自动激活");
      void loadTotpResult(job)
        .then((data) => {
          if (data?.secret) {
            job.totpSetupSecret = normalizeTotpSecret(data.secret);
            job.totpSetupUri = data.otpauth_uri || null;
          }
        })
        .catch(() => {})
        .finally(() => { job.totpResultLoading = false; });
    }
    if (scan.includes("[2fa-already-enabled]")) {
      job.totpKnownEnabled = true;
      setStage(job, "working", "账号已启用 2FA，正在收尾");
    }
    if (scan.includes("[2fa-logout-all]")) {
      setStage(job, "finalizing", "新 2FA 已激活，正在退出所有登录设备");
    }
    if (scan.includes("[ok] Logged out of all devices")) {
      setStage(job, "finalizing", "已退出所有登录设备，正在保存新 2FA 密钥");
    }
    if (scan.includes("[ok] 2FA reset activated") || scan.includes("[ok] 2FA setup activated")) {
      setStage(job, "finalizing", "新 2FA 已生效，正在安全保存凭据");
    }
    if (scan.includes("[ok] Account password added and saved securely")) {
      setStage(job, "finalizing", "随机强密码已添加，正在安全保存");
    }

    if (scan.includes("Password (q=quit):")) {
      stopMailPolling(job);
      setStage(job, "password", "请输入当前账号密码");
    }
    if (scan.includes("Email OTP (r=resend, q=quit):")) {
      const rejected = scan.includes("[email-otp-rejected]");
      setStage(
        job,
        "email_otp",
        rejected
          ? "邮箱验证码错误，请重新输入或重发"
          : mailApiUrlForJob(job)
            ? "正在等待邮件接口返回验证码，也可以手动输入"
            : scan.includes("[3/5] Extra email verification required after sign-in.")
              ? "登录还需要邮箱验证码，请输入邮箱里最新收到的一封"
              : "请输入邮箱验证码",
      );
      if (mailApiUrlForJob(job)) void beginMailPolling(job);
    }
    const mfaReachedIndex = scan.lastIndexOf("[mfa] TOTP 2FA challenge reached.");
    const mfaPromptIndex = scan.lastIndexOf("2FA OTP (6 digits, q=quit):");
    // 2FA 之后又要求邮箱验证码时，旧的 2FA 日志还在扫描范围内，不能把输入框盖掉。
    const emailPromptIndex = scan.lastIndexOf("Email OTP (r=resend, q=quit):");
    if (mfaReachedIndex > Math.max(mfaPromptIndex, emailPromptIndex)) {
      setStage(job, "working", job.totpSecret ? "正在使用旧 2FA 密钥自动验证" : "正在准备 2FA 验证");
    } else if (mfaPromptIndex > Math.max(mfaReachedIndex, emailPromptIndex)) {
      setStage(job, "mfa_otp", "请输入旧 2FA 的 6 位动态验证码");
    }
    if (scan.includes("2FA setup OTP (6 digits, q=quit):")) {
      setStage(job, "totp_setup_otp", "自动激活被拒绝，请手动输入新 2FA 6 位验证码");
    }

    const errorMatches = [...scan.matchAll(/(?:\[error\]|\[proxy-risk-retry\] PROXY_CHECK_FAILED:)\s*([^\r\n]+)/g)];
    if (errorMatches.length) {
      const errorMessage = extractResponseMessage(errorMatches.at(-1)[1]);
      if (mode === "password_add") job.passwordAddError = errorMessage;
      else job.totpSetupError = errorMessage;
    }
    touch(job);
  }

  async function handleChildClose(job, { code, signal, mode, runId }) {
    if (job.runId !== runId) return;
    stopMailPolling(job);
    job.child = null;
    if (job.status === "canceled") {
      job.runMode = null;
      job.runId = null;
      touch(job);
      await saveMetadata(job);
      scheduleQueuedJobs();
      return;
    }
    if (mode === "password_add") {
      await finishPasswordAdd(job, code, signal);
    } else {
      await finishTotpOperation(job, code, signal);
    }
    scheduleQueuedJobs();
  }

  async function loadTotpResult(job) {
    const raw = await fs.readFile(job.totpResultPath, "utf8");
    const data = JSON.parse(raw);
    if (data?.version !== 1) throw new Error("2FA 结果文件格式不受支持");
    if (String(data.email || "").toLowerCase() !== job.email.toLowerCase()) {
      throw new Error("2FA 结果文件与当前账号不匹配");
    }
    return data;
  }

  async function finishTotpOperation(job, code, signal) {
    let result = null;
    try {
      result = await loadTotpResult(job);
    } catch (error) {
      if (error?.code !== "ENOENT" && !job.totpSetupError) job.totpSetupError = error.message;
    }

    const activationSucceeded = result?.activation_succeeded === true;
    let removeResult = false;
    if (code === 0 && result?.already_enabled) {
      job.totpKnownEnabled = true;
      job.status = "failed";
      job.prompt = "账号已启用 2FA，请改用“重设 2FA”";
      job.lastError = "该账号已有 2FA，请点击“重设 2FA”先解绑再创建新密钥";
      job.totpSetupError = job.lastError;
      removeResult = true;
    } else if ((code === 0 || activationSucceeded) && result?.secret) {
      const secret = normalizeTotpSecret(result.secret);
      const wasReset = Boolean(result.reset);
      const logoutRequested = Boolean(result.logout_all_requested ?? job.logoutAllRequested);
      const logoutSucceeded = result.logout_all_succeeded === true;
      job.totpSecret = secret;
      job.hasTotpCredential = true;
      job.totpKnownEnabled = true;
      if (wasReset) {
        job.totpResetCount = Number(job.totpResetCount || 0) + 1;
        job.lastTotpResetAt = result.activated_at || new Date().toISOString();
      }
      job.logoutAllRequested = logoutRequested;
      job.logoutAllSucceeded = logoutSucceeded;
      if (logoutSucceeded) {
        job.loggedOutAllAt = result.logged_out_all_at || new Date().toISOString();
        job.logoutAllError = null;
      } else if (logoutRequested) {
        job.logoutAllError = result.logout_all_error || "退出所有登录设备失败";
      }
      const persisted = await saveStoredCredentials(job.email, job);
      job.status = "completed";
      job.completedAt = new Date().toISOString();
      job.lastError = null;
      if (wasReset) {
        job.prompt = logoutRequested
          ? (logoutSucceeded
              ? "2FA 已重设并保存新密钥，已退出所有登录设备"
              : "2FA 已重设并保存新密钥，但退出所有设备失败")
          : "2FA 已重设并保存新密钥";
      } else {
        job.prompt = logoutRequested
          ? (logoutSucceeded
              ? "2FA 已设置并保存新密钥，已退出所有登录设备"
              : "2FA 已设置并保存新密钥，但退出所有设备失败")
          : "2FA 已设置并保存新密钥";
      }
      job.totpSetupError = !persisted
        ? "当前系统不支持持久凭据存储，新 2FA 密钥已保留在私有结果文件中，请及时复制备份"
        : (logoutRequested && !logoutSucceeded)
          ? `退出所有设备失败：${job.logoutAllError}`
          : null;
      appendLog(
        job,
        persisted
          ? `[mfa] ${wasReset ? "2FA 重设" : "2FA 设置"}成功，新密钥已写入独立凭据库${logoutSucceeded ? "，且已退出所有登录设备" : ""}。\n`
          : `[mfa] ${wasReset ? "2FA 重设" : "2FA 设置"}成功，新密钥已保留在私有结果文件中。\n`,
      );
      removeResult = persisted;
    } else {
      const errorText = job.totpSetupError
        || (signal ? `MFA 进程被 ${signal} 终止` : `MFA 进程退出，代码 ${code ?? "未知"}`);
      job.status = "failed";
      job.prompt = job.totpResetRequested ? "重设 2FA 未完成，可重试" : "设置 2FA 未完成，可重试";
      job.lastError = errorText;
      job.totpSetupError = errorText;
    }

    job.runMode = null;
    job.runId = null;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    if (removeResult || !result?.secret || result?.activation_succeeded === false) {
      await removePrivateFile(job.totpResultPath);
    }
    touch(job);
    await saveMetadata(job);
  }

  async function finishPasswordAdd(job, code, signal) {
    let result = null;
    try {
      const raw = await fs.readFile(job.passwordAddResultPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.version === 1 && String(parsed.email || "").toLowerCase() === job.email.toLowerCase() && typeof parsed.password === "string" && parsed.password.length >= 12) {
        result = parsed;
      }
    } catch (error) {
      if (error?.code !== "ENOENT" && !job.passwordAddError) job.passwordAddError = error.message;
    }

    let removeResult = false;
    if (result?.password) {
      job.password = result.password;
      job.hasPasswordCredential = true;
      job.loginMode = "password";
      job.passwordAddedAt = result.added_at || new Date().toISOString();
      const persisted = await saveStoredCredentials(job.email, job);
      job.status = "completed";
      job.completedAt = new Date().toISOString();
      job.lastError = null;
      job.prompt = "已添加随机强密码并安全保存";
      job.passwordAddError = persisted ? null : "当前系统不支持持久凭据存储，新密码已保留在私有结果文件中";
      appendLog(job, "[password-add] 随机强密码添加成功并已写入独立凭据库。\n");
      removeResult = persisted;
    } else {
      const errorText = job.passwordAddError
        || (signal ? `添加密码进程被 ${signal} 终止` : `添加密码进程退出，代码 ${code ?? "未知"}`);
      job.status = "failed";
      job.prompt = "添加密码未完成，可重试";
      job.lastError = errorText;
      job.passwordAddError = errorText;
    }

    job.pendingNewPassword = null;
    job.runMode = null;
    job.runId = null;
    if (removeResult || !result?.password) {
      await removePrivateFile(job.passwordAddResultPath);
    }
    touch(job);
    await saveMetadata(job);
  }

  function failMfaJob(job, message) {
    stopMailPolling(job);
    job.child?.kill("SIGTERM");
    job.child = null;
    job.status = "failed";
    job.prompt = "操作失败，可重试";
    job.lastError = message;
    if (job.runMode === "password_add") job.passwordAddError = message;
    else job.totpSetupError = message;
    job.runMode = null;
    job.runId = null;
    touch(job);
    void saveMetadata(job).catch(() => {});
  }

  async function submitInput(job, body) {
    if (!job.child || !job.child.stdin.writable) {
      throw httpError(409, "当前任务没有等待中的交互步骤");
    }
    const action = String(body.action || "").trim();
    const rawValue = String(body.value || "").trim();
    if (action === "resend_email") {
      if (job.status !== "email_otp") throw httpError(409, "当前不在邮箱验证码步骤");
      job.parserTail = "";
      job.child.stdin.write("r\n");
      setStage(job, "working", "正在重新发送邮箱验证码");
      return;
    }
    if (action === "password") {
      if (job.status !== "password") throw httpError(409, "当前不在密码输入步骤");
      if (!rawValue) throw httpError(400, "请输入账号密码");
      job.password = rawValue;
      job.hasPasswordCredential = true;
      job.loginMode = "password";
      await saveStoredCredentials(job.email, job);
      job.parserTail = "";
      job.child.stdin.write(`${rawValue}\n`);
      setStage(job, "working", "正在验证输入的密码");
      return;
    }
    if (action === "email_otp") {
      if (job.status !== "email_otp") throw httpError(409, "当前不在邮箱验证码步骤");
      if (!/^\d{6}$/.test(rawValue)) throw httpError(400, "邮箱验证码必须是 6 位数字");
      stopMailPolling(job);
      job.parserTail = "";
      job.child.stdin.write(`${rawValue}\n`);
      setStage(job, "working", "正在验证邮箱验证码");
      return;
    }
    if (action === "mfa_otp") {
      if (job.status !== "mfa_otp") throw httpError(409, "当前不在旧 2FA 验证码步骤");
      if (!/^\d{6}$/.test(rawValue)) throw httpError(400, "2FA 验证码必须是 6 位数字");
      job.parserTail = "";
      job.child.stdin.write(`${rawValue}\n`);
      setStage(job, "working", "正在验证旧 2FA 验证码");
      return;
    }
    if (action === "totp_setup_otp") {
      if (job.status !== "totp_setup_otp") throw httpError(409, "当前不在新 2FA 激活步骤");
      if (!/^\d{6}$/.test(rawValue)) throw httpError(400, "2FA 激活码必须是 6 位数字");
      job.parserTail = "";
      job.child.stdin.write(`${rawValue}\n`);
      setStage(job, "working", "正在提交新 2FA 激活码");
      return;
    }
    throw httpError(400, "不支持的输入动作");
  }

  async function cancelJob(job) {
    stopMailPolling(job);
    job.queueRunId = null;
    job.queuedMode = null;
    job.queuedAt = null;
    job.queuedStartPrompt = null;
    job.queuedOptions = null;
    job.status = "canceled";
    job.prompt = "已取消当前 MFA 操作";
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    job.runMode = null;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    job.pendingNewPassword = null;
    touch(job);
    await saveMetadata(job);
    scheduleQueuedJobs();
  }

  async function cancelAllJobs() {
    const active = [...mfaJobs.values()].filter((job) => isActiveStatus(job.status));
    if (!active.length) return 0;
    queuePaused = true;
    try {
      await Promise.all(active.map((job) => withEmailLock(job.email, () => cancelJob(job))));
    } finally {
      queuePaused = false;
    }
    scheduleQueuedJobs();
    return active.length;
  }

  async function deleteJob(job) {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    mfaJobs.delete(job.id);
    try {
      await deleteStoredCredentials(job.email);
    } finally {
      await fs.rm(job.outputDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function formatAccountLine(job) {
    await reloadMissingCredentials(job);
    const password = job.password || "";
    const totpSecret = job.totpSecret || "";
    if (password) {
      const parts = [job.email, password];
      if (job.mailRequestBody) parts.push(job.mailRequestBody);
      else if (job.mailApiUrl) parts.push(job.mailApiUrl);
      if (totpSecret) parts.push(totpSecret);
      return { line: parts.join("----"), password, totpSecret };
    }
    if (job.mailRequestBody) {
      return {
        line: totpSecret
          ? `${job.email}----${job.mailRequestBody}----${totpSecret}`
          : `${job.email}----${job.mailRequestBody}`,
        password,
        totpSecret,
      };
    }
    if (job.mailApiUrl) {
      return {
        line: totpSecret
          ? `${job.email}----${job.mailApiUrl}----${totpSecret}`
          : `${job.email}----${job.mailApiUrl}`,
        password,
        totpSecret,
      };
    }
    return {
      line: totpSecret ? `${job.email}--------${totpSecret}` : job.email,
      password,
      totpSecret,
    };
  }

  function mailApiUrlForJob(job) {
    const mailConfig = getMailRequestConfig();
    return mailConfig.method === "POST" && validateMailApiUrl(mailConfig.url)
      ? mailConfig.url
      : job.mailApiUrl;
  }

  function mailRequestForJob(job) {
    const mailConfig = getMailRequestConfig();
    return {
      method: mailConfig.method,
      headers: mailConfig.headers,
      body: mailConfig.method === "POST" ? job.mailRequestBody || "" : "",
    };
  }

  async function loadMailboxBaseline(job) {
    try {
      const candidates = await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
        request: mailRequestForJob(job),
      });
      candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
      job.mailStatus = "ready";
      job.mailApiError = null;
    } catch (error) {
      job.mailStatus = "error";
      job.mailApiError = String(error?.message || "读取收码接口失败").slice(0, 180);
    }
    touch(job);
  }

  async function beginMailPolling(job) {
    if (!mailApiUrlForJob(job) || job.mailPollRunning || job.status !== "email_otp") return;
    job.mailPollRunning = true;
    job.mailStatus = "polling";
    job.mailApiError = null;
    const pollToken = crypto.randomUUID();
    const startedAt = Date.now();
    job.mailPollToken = pollToken;
    touch(job);
    try {
      while (
        job.mailPollToken === pollToken
        && job.status === "email_otp"
        && job.child
        && Date.now() - startedAt < MAIL_POLL_TIMEOUT_MS
      ) {
        try {
          const candidates = filterMailboxOtpCandidatesByRequestTime(
            await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
              request: mailRequestForJob(job),
            }),
            job.mailOtpRequestedAt,
          );
          if (job.mailPollToken !== pollToken || job.status !== "email_otp" || !job.child) return;
          const unseen = candidates.filter((candidate) => !job.mailSeenCandidateKeys.has(candidate.key));
          const fresh = unseen.find((candidate) => candidate.score >= 12) || unseen[0];
          if (fresh) {
            job.mailSeenCandidateKeys.add(fresh.key);
            job.mailStatus = "found";
            job.parserTail = "";
            appendLog(job, "[mail] 已自动获取邮箱验证码并提交。\n");
            setStage(job, "working", "已自动获取邮箱验证码，正在验证");
            job.child.stdin.write(`${fresh.code}\n`);
            return;
          }
        } catch (error) {
          if (job.mailPollToken !== pollToken) return;
          job.mailStatus = "error";
          job.mailApiError = String(error?.message || "读取收码接口失败").slice(0, 180);
          touch(job);
        }
        await new Promise((resolve) => setTimeout(resolve, MAIL_POLL_INTERVAL_MS));
      }
    } finally {
      if (job.mailPollToken === pollToken) {
        job.mailPollRunning = false;
        job.mailPollToken = null;
        touch(job);
      }
    }
  }

  function stopMailPolling(job) {
    job.mailPollToken = null;
    job.mailPollRunning = false;
    if (job.mailStatus === "polling") job.mailStatus = "stopped";
  }

  async function removePrivateFile(filePath) {
    if (!filePath) return;
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  async function startup() {
    await fs.mkdir(mfaRoot, { recursive: true });
    let entries = [];
    try {
      entries = await fs.readdir(mfaRoot, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      const outputDir = path.join(mfaRoot, entry.name);
      const metadataPath = path.join(outputDir, MFA_META_FILENAME);
      const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
      const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
      let metadata;
      try {
        metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
      } catch {
        return;
      }
      if (!metadata?.email || !isEmail(metadata.email)) return;
      const stored = await loadStoredCredentials(metadata.email);
      let password = stored.password;
      let totpSecret = stored.totpSecret;
      let logoutAllSucceeded = Boolean(metadata.logout_all_succeeded);
      let loggedOutAllAt = metadata.logged_out_all_at || null;
      let logoutAllError = metadata.logout_all_error || null;
      let totpResetCount = Number(metadata.totp_reset_count || 0);
      let lastTotpResetAt = metadata.last_totp_reset_at || null;
      let recoveredNotice = "";

      try {
        const raw = await fs.readFile(totpResultPath, "utf8");
        const totpResult = JSON.parse(raw);
        if (totpResult?.activation_succeeded === true && totpResult?.secret) {
          totpSecret = normalizeTotpSecret(totpResult.secret);
          if (totpResult.reset) {
            totpResetCount = Math.max(totpResetCount, 1);
            lastTotpResetAt = totpResult.activated_at || lastTotpResetAt || new Date().toISOString();
          }
          if (totpResult.logout_all_succeeded === true) {
            logoutAllSucceeded = true;
            loggedOutAllAt = totpResult.logged_out_all_at || loggedOutAllAt;
            logoutAllError = null;
          }
          const persisted = await saveStoredCredentials(metadata.email, {
            password,
            totpSecret,
            proxyUrl: stored.proxyUrl,
          });
          if (persisted) await removePrivateFile(totpResultPath);
          recoveredNotice = "[restore] 已从中断的 MFA 操作中恢复并安全保存新 2FA 密钥。\n";
        }
      } catch {}

      try {
        const raw = await fs.readFile(passwordAddResultPath, "utf8");
        const pwResult = JSON.parse(raw);
        if (pwResult?.version === 1 && typeof pwResult.password === "string" && pwResult.password.length >= 12) {
          password = pwResult.password;
          const persisted = await saveStoredCredentials(metadata.email, {
            password,
            totpSecret,
            proxyUrl: stored.proxyUrl,
          });
          if (persisted) await removePrivateFile(passwordAddResultPath);
          recoveredNotice += "[restore] 已从中断操作中恢复并安全保存新密码。\n";
        }
      } catch {}

      const savedStatus = String(metadata.status || "idle");
      const interrupted = isActiveStatus(savedStatus);
      const status = recoveredNotice
        ? "completed"
        : interrupted
          ? "failed"
          : savedStatus;
      const prompt = recoveredNotice
        ? "已恢复上次成功保存的安全凭据"
        : interrupted
          ? "上次 MFA 操作因服务重启中断，可重新执行"
          : metadata.prompt || "已从独立 MFA 工作区恢复";

      const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
      const job = {
        id: entry.name,
        email: metadata.email,
        status,
        prompt,
        createdAt: metadata.created_at || new Date().toISOString(),
        updatedAt: metadata.updated_at || new Date().toISOString(),
        lastOperationAt: metadata.last_operation_at || metadata.created_at || new Date().toISOString(),
        lastOperationType: metadata.last_operation_type || "import",
        completedAt: metadata.completed_at || null,
        outputDir,
        totpResultPath,
        passwordAddResultPath,
        logs: recoveredNotice || "[restore] 已从独立 MFA 工作区恢复账号状态。\n",
        lastError: interrupted ? "服务重启中断了上次操作，请重试" : metadata.last_error || null,
        child: null,
        parserTail: "",
        loginMode: password || metadata.login_mode === "password" ? "password" : "email_otp",
        password,
        totpSecret,
        hasPasswordCredential: Boolean(password || metadata.has_password),
        hasTotpCredential: Boolean(totpSecret || metadata.has_totp_key),
        totpKnownEnabled: Boolean(totpSecret || metadata.totp_known_enabled),
        proxyUrl: stored.proxyUrl,
        mailApiUrl,
        mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
        mailSeenCandidateKeys: new Set(),
        mailCandidateCounts: new Map(),
        mailStatus: mailApiUrl ? "ready" : "manual",
        mailApiError: null,
        mailPollRunning: false,
        mailPollToken: null,
        mailOtpRequestedAt: null,
        attempt: Number(metadata.attempt || 0),
        runId: null,
        runMode: null,
        queueRunId: null,
        queuedMode: null,
        queuedAt: null,
        queuedStartPrompt: null,
        queuedOptions: null,
        totpSetupSecret: null,
        totpSetupUri: null,
        totpSetupError: interrupted ? "服务重启中断了上次 2FA 操作" : metadata.totp_setup_error || null,
        totpResultLoading: false,
        totpResetRequested: false,
        totpResetCount,
        lastTotpResetAt,
        logoutAllRequested: Boolean(metadata.logout_all_requested),
        logoutAllSucceeded,
        loggedOutAllAt,
        logoutAllError,
        passwordAddError: metadata.password_add_error || null,
        passwordAddedAt: metadata.password_added_at || null,
        pendingNewPassword: null,
        proxyRiskRetryCount: 0,
        proxyRiskRestarting: false,
        metadataWritePromise: null,
      };
      mfaJobs.set(entry.name, job);
    }));
  }

  async function shutdown() {
    shuttingDown = true;
    queuePaused = true;
    const active = [...mfaJobs.values()].filter((job) => isActiveStatus(job.status));
    const childWaits = active
      .map((job) => job.child)
      .filter(Boolean)
      .map((child) => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      }));
    await Promise.allSettled(active.map((job) => cancelJob(job)));
    await Promise.allSettled([
      ...childWaits,
      ...[...mfaJobs.values()].map((job) => job.metadataWritePromise).filter(Boolean),
    ]);
  }

  async function handleApi(req, res, requestUrl) {
    const pathname = requestUrl.pathname;

    if (req.method === "GET" && pathname === "/api/mfa/jobs") {
      const requestedPage = Math.max(1, Number.parseInt(requestUrl.searchParams.get("page") || "1", 10) || 1);
      const statusFilter = requestUrl.searchParams.get("statusFilter") || "all";
      const search = requestUrl.searchParams.get("search") || "";
      sendJobsPage(res, requestedPage, { statusFilter, search });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/query") {
      const body = await readJson(req);
      const requestedPage = Math.max(1, Number.parseInt(body.page || "1", 10) || 1);
      const emails = Array.isArray(body.emails) && body.emails.length ? normalizeEmailFilter(body.emails) : null;
      sendJobsPage(res, requestedPage, {
        emails,
        statusFilter: body.statusFilter || "all",
        search: body.search || "",
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs") {
      const body = await readJson(req);
      const email = String(body.email || "").trim();
      if (!isEmail(email)) throw httpError(400, "请输入有效的邮箱地址");
      if (String(body.mailApiUrl || "").trim() && !validateMailApiUrl(body.mailApiUrl)) {
        throw httpError(400, "收码地址必须是有效的 HTTP 或 HTTPS 地址");
      }
      const result = await withEmailLock(email, () => createOrUpdateAccount(email, body, {
        ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
        action: body.action || "reset_2fa",
        logoutAll: body.logoutAll,
      }));
      sendJson(res, result.created ? 201 : 200, { ...result, job: publicJob(result.job) });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/batch") {
      const body = await readJson(req);
      const entries = parseBatchEntries(body.text, getMailRequestConfig());
      const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
      const action = String(body.action || "reset_2fa").trim();
      if (!["idle", "reset_2fa", "setup_2fa", "add_password"].includes(action)) {
        throw httpError(400, "不支持的批量 MFA 操作类型");
      }
      const logoutAll = body.logoutAll !== undefined ? Boolean(body.logoutAll) : action === "reset_2fa";
      const credentialFailures = [];
      const results = await settleAccounts(entries, credentialFailures, (entry) => withEmailLock(entry.email, () => createOrUpdateAccount(
        entry.email,
        entry,
        {
          ...(hasProxyUpdate ? { proxyUrl: body.proxyUrl } : {}),
          action,
          logoutAll,
        },
      )));
      sendJson(res, 201, {
        jobs: results.map((item) => publicJob(item.job)),
        created: results.filter((item) => item.created).length,
        updated: results.filter((item) => item.updated).length,
        started: results.filter((item) => item.started).length,
        credentialFailures,
        action,
        logoutAll,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/reset-2fa-batch") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const logoutAll = body.logoutAll !== undefined ? Boolean(body.logoutAll) : true;
      const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
      const credentialFailures = [];
      const eligible = await settleAccounts(selected, credentialFailures, (job) => withEmailLock(job.email, async () => {
        if (!canResetTotp(job)) return null;
        await startTotpOperation(job, {
          reset: true,
          logoutAll,
          ...(hasProxyUpdate ? { proxyUrl: body.proxyUrl } : {}),
        });
        return job;
      }));
      if (!eligible.length) throw httpError(409, "选中的账号当前都在处理中，无法重设 2FA");
      sendJson(res, 200, {
        jobs: eligible.map(publicJob),
        started: eligible.length,
        skipped: selected.length - eligible.length - credentialFailures.length,
        credentialFailures,
        logoutAll,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/setup-2fa-batch") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const logoutAll = Boolean(body.logoutAll);
      const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
      const credentialFailures = [];
      const eligible = await settleAccounts(selected, credentialFailures, (job) => withEmailLock(job.email, async () => {
        if (!canSetupTotp(job)) return null;
        await startTotpOperation(job, {
          reset: false,
          logoutAll,
          ...(hasProxyUpdate ? { proxyUrl: body.proxyUrl } : {}),
        });
        return job;
      }));
      if (!eligible.length) throw httpError(409, "选中的账号都已启用 2FA 或正在运行，请使用“批量重设 2FA”");
      sendJson(res, 200, {
        jobs: eligible.map(publicJob),
        started: eligible.length,
        skipped: selected.length - eligible.length - credentialFailures.length,
        credentialFailures,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/add-password-batch") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
      const credentialFailures = [];
      const eligible = await settleAccounts(selected, credentialFailures, (job) => withEmailLock(job.email, async () => {
        if (!canAddPassword(job)) return null;
        await startPasswordAddOperation(job, hasProxyUpdate ? { proxyUrl: body.proxyUrl } : {});
        return job;
      }));
      if (!eligible.length) throw httpError(409, "选中的账号当前都不能添加密码");
      sendJson(res, 200, {
        jobs: eligible.map(publicJob),
        started: eligible.length,
        skipped: selected.length - eligible.length - credentialFailures.length,
        credentialFailures,
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/delete-batch") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const credentialFailures = [];
      await Promise.all(selected.map((job) => withEmailLock(job.email, () => deleteJob(job))
        .catch((error) => recordCredentialFailure(credentialFailures, job.email, error))));
      sendJson(res, 200, { deleted: selected.length, credentialFailures });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/delete-failed") {
      const body = await readJson(req);
      const emails = Array.isArray(body.emails) && body.emails.length ? normalizeEmailFilter(body.emails) : null;
      const emailSet = emails?.length ? new Set(emails) : null;
      const search = String(body.search || "").trim().toLowerCase();
      const targets = listSortedJobs().filter((job) => (
        isFailedStatus(job.status)
        && (!emailSet || emailSet.has(job.email.toLowerCase()))
        && matchesSearchTerm(job, search)
      ));
      const deletedIds = [];
      const credentialFailures = [];
      for (const target of targets) {
        await withEmailLock(target.email, async () => {
          const current = mfaJobs.get(target.id);
          if (!current || !isFailedStatus(current.status)) return;
          await deleteJob(current)
            .catch((error) => recordCredentialFailure(credentialFailures, current.email, error));
          deletedIds.push(current.id);
        });
      }
      sendJson(res, 200, { deleted: deletedIds.length, ids: deletedIds, credentialFailures });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/cancel-all") {
      const canceled = await cancelAllJobs();
      sendJson(res, 200, { canceled });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/export-text") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const items = await Promise.all(selected.map((job) => formatAccountLine(job)));
      sendJson(res, 200, {
        count: items.length,
        text: items.map((item) => item.line).join("\n"),
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/mfa/jobs/export-source") {
      const body = await readJson(req);
      const selected = resolveSelectedJobs(body.ids);
      const items = await Promise.all(selected.map((job) => formatAccountLine(job)));
      const payload = Buffer.from(`\uFEFF${items.map((item) => item.line).join("\n")}\n`, "utf8");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="mfa-updated-accounts-${items.length}-${downloadTimestamp()}.txt"`,
        "content-length": payload.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(payload);
      return;
    }

    const match = /^\/api\/mfa\/jobs\/([a-f0-9-]+)(?:\/(reset-2fa|setup-2fa|add-password|input|cancel|logs|credential))?$/.exec(pathname);
    if (!match) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const job = mfaJobs.get(match[1]);
    if (!job) {
      sendJson(res, 404, { error: "MFA account not found" });
      return;
    }
    const action = match[2];

    if (req.method === "DELETE" && !action) {
      await withEmailLock(job.email, () => deleteJob(job));
      sendJson(res, 200, { deleted: true, id: job.id });
      return;
    }
    if (req.method === "GET" && action === "logs") {
      sendJson(res, 200, { id: job.id, logs: job.logs });
      return;
    }
    if (req.method === "GET" && action === "credential") {
      const formatted = await formatAccountLine(job);
      sendJson(res, 200, {
        id: job.id,
        email: job.email,
        line: formatted.line,
        hasPassword: Boolean(formatted.password),
        hasTotpKey: Boolean(formatted.totpSecret),
        totpSecret: formatted.totpSecret || null,
      });
      return;
    }
    if (req.method === "POST" && action === "reset-2fa") {
      const body = await readJson(req);
      await withEmailLock(job.email, () => startTotpOperation(job, {
        reset: true,
        logoutAll: body.logoutAll !== undefined ? Boolean(body.logoutAll) : true,
        ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
      }));
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }
    if (req.method === "POST" && action === "setup-2fa") {
      const body = await readJson(req);
      await withEmailLock(job.email, () => startTotpOperation(job, {
        reset: false,
        logoutAll: Boolean(body.logoutAll),
        ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
      }));
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }
    if (req.method === "POST" && action === "add-password") {
      const body = await readJson(req);
      await withEmailLock(job.email, () => startPasswordAddOperation(job, {
        ...(Object.hasOwn(body, "proxyUrl") ? { proxyUrl: body.proxyUrl } : {}),
      }));
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }
    if (req.method === "POST" && action === "input") {
      const body = await readJson(req);
      await withEmailLock(job.email, () => submitInput(job, body));
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }
    if (req.method === "POST" && action === "cancel") {
      await withEmailLock(job.email, () => cancelJob(job));
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  }

  return {
    startup,
    shutdown,
    handleApi,
  };
}
