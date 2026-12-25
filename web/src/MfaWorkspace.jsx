import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Filter,
  KeyRound,
  Link2,
  ListPlus,
  LoaderCircle,
  Lock,
  LogOut,
  Mail,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";

import { credentialFailureText } from "./credential-failures.js";

const POLL_INTERVAL_MS = 900;
const MFA_LOGOUT_ALL_STORAGE_KEY = "chatgpt-onboarding.mfa-logout-all-v1";
const MFA_LAST_BATCH_STORAGE_KEY = "chatgpt-onboarding.mfa-last-batch-v1";

export default function MfaWorkspace({
  active = true,
  token,
  features,
  accountProxyUrl,
  onToast,
  onSummaryChange,
  onDockChange,
}) {
  const [jobs, setJobs] = useState([]);
  const [selectionIndex, setSelectionIndex] = useState([]);
  const [trackerIndex, setTrackerIndex] = useState([]);
  const [serverFilterCounts, setServerFilterCounts] = useState(null);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20, total: 0, totalPages: 1, totalAll: 0 });
  const [stats, setStats] = useState({
    total: 0,
    active: 0,
    queued: 0,
    completed: 0,
    failed: 0,
    attention: 0,
    hasTotp: 0,
    resetDone: 0,
    loggedOutAll: 0,
    canAddPassword: 0,
  });
  const [mfaFilter, setMfaFilter] = useState("all");
  const [loadedFilter, setLoadedFilter] = useState("all");
  const [quickSearch, setQuickSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [emailFilter, setEmailFilter] = useState([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState("");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [totpSecret, setTotpSecret] = useState("");
  const [mailApiUrl, setMailApiUrl] = useState("");
  const [logoutAllAfterReset, setLogoutAllAfterReset] = useState(readLogoutAllSetting);
  const [busyMode, setBusyMode] = useState("");

  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [batchActionMode, setBatchActionMode] = useState("reset_2fa");
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState("");

  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [expandedJobId, setExpandedJobId] = useState(null);
  const [dockAction, setDockAction] = useState("");
  const [error, setError] = useState("");
  const [credentialFailure, setCredentialFailure] = useState("");
  const [batchTracker, setBatchTracker] = useState(readLastBatchTracker);
  const [batchTrackerAction, setBatchTrackerAction] = useState("");
  const [batchCopiedCount, setBatchCopiedCount] = useState(0);
  const searchInputRef = useRef(null);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(MFA_LOGOUT_ALL_STORAGE_KEY, JSON.stringify(Boolean(logoutAllAfterReset)));
    } catch {}
  }, [logoutAllAfterReset]);

  useEffect(() => {
    writeSessionJson(MFA_LAST_BATCH_STORAGE_KEY, batchTracker);
  }, [batchTracker]);

  useEffect(() => {
    if (!batchOpen && !filterOpen) return undefined;
    return acquireModalScrollLock();
  }, [batchOpen, filterOpen]);

  useEffect(() => {
    onDockChange?.(active && selectedIds.size > 0);
    return () => onDockChange?.(false);
  }, [active, onDockChange, selectedIds.size]);

  useEffect(() => {
    if (!active) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        if (batchOpen && !batchBusy) {
          setBatchOpen(false);
          return;
        }
        if (filterOpen) {
          setFilterOpen(false);
          return;
        }
        if (selectedIds.size > 0) {
          setSelectedIds(new Set());
        }
        return;
      }
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !batchOpen && !filterOpen) {
        const tag = String(event.target?.tagName || "").toLowerCase();
        if (["input", "textarea", "select"].includes(tag)) return;
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, batchBusy, batchOpen, filterOpen, selectedIds.size]);

  useEffect(() => {
    const trimmed = quickSearch.trim();
    if (!trimmed) {
      setDebouncedSearch("");
      return undefined;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 180);
    return () => window.clearTimeout(timer);
  }, [quickSearch]);

  useEffect(() => {
    setPage(1);
  }, [mfaFilter, debouncedSearch]);

  useEffect(() => {
    if (!token) return undefined;
    if (!active && hasLoadedRef.current) return undefined;
    let stopped = false;
    let timer;
    const poll = async () => {
      try {
        const params = new URLSearchParams({ page: String(page) });
        if (mfaFilter && mfaFilter !== "all") params.set("statusFilter", mfaFilter);
        if (debouncedSearch) params.set("search", debouncedSearch);
        const data = emailFilter.length
          ? await apiFetch(token, "/api/mfa/jobs/query", {
              method: "POST",
              body: JSON.stringify({
                page,
                emails: emailFilter,
                statusFilter: mfaFilter,
                search: debouncedSearch,
              }),
            })
          : await apiFetch(token, `/api/mfa/jobs?${params.toString()}`);
        if (!stopped) {
          hasLoadedRef.current = true;
          setJobs(data.jobs || []);
          setSelectionIndex(data.selection || data.jobs || []);
          setTrackerIndex(data.trackerIndex || data.selection || data.jobs || []);
          setServerFilterCounts(data.filterCounts || null);
          setLoadedFilter(data.filter?.statusFilter || mfaFilter);
          setPagination(data.pagination || { page, pageSize: 20, total: (data.jobs || []).length, totalPages: 1, totalAll: (data.jobs || []).length });
          const nextStats = data.stats || {
            total: (data.jobs || []).length,
            active: 0,
            queued: 0,
            completed: 0,
            failed: 0,
            attention: 0,
            hasTotp: 0,
            resetDone: 0,
            loggedOutAll: 0,
            canAddPassword: 0,
          };
          setStats(nextStats);
          onSummaryChange?.({
            total: nextStats.total ?? (data.pagination?.totalAll || 0),
            active: nextStats.active || 0,
            queued: nextStats.queued || 0,
            completed: nextStats.completed || 0,
            failed: nextStats.failed || 0,
            resetDone: nextStats.resetDone || 0,
            loggedOutAll: nextStats.loggedOutAll || 0,
            attention: nextStats.attention ?? (data.jobs || []).filter((item) => isAttentionStatus(item.status)).length,
          });
          if (data.pagination?.page && data.pagination.page !== page) setPage(data.pagination.page);
          setError("");
        }
      } catch (requestError) {
        if (!stopped) setError(requestError.message);
      } finally {
        if (!stopped && active) timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }
    };
    poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [active, token, page, emailFilter, mfaFilter, debouncedSearch, onSummaryChange]);

  useEffect(() => {
    const valid = new Set(selectionIndex.map((job) => job.id));
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => valid.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [selectionIndex]);

  useEffect(() => {
    setExpandedJobId(null);
  }, [page]);

  const normalizedSearch = quickSearch.trim().toLowerCase();
  const isFilterSwitching = loadedFilter !== mfaFilter;
  const effectiveFilter = isFilterSwitching ? loadedFilter : mfaFilter;
  const visibleJobs = useMemo(() => {
    return jobs.filter((job) => {
      if (normalizedSearch && !job.email.toLowerCase().includes(normalizedSearch) && !job.id.toLowerCase().includes(normalizedSearch)) {
        return false;
      }
      if (effectiveFilter === "running") return isRunningStatus(job.status);
      if (effectiveFilter === "attention") return isAttentionStatus(job.status);
      if (effectiveFilter === "reset_done") return job.totpResetCount > 0 || (job.status === "completed" && job.hasTotpKey);
      if (effectiveFilter === "pending_reset") {
        return !isRunningStatus(job.status)
          && !isAttentionStatus(job.status)
          && !["failed", "canceled"].includes(job.status)
          && job.totpResetCount === 0
          && job.status !== "completed";
      }
      if (effectiveFilter === "failed") return ["failed", "canceled"].includes(job.status);
      return true;
    });
  }, [jobs, effectiveFilter, normalizedSearch]);

  const pageCounts = useMemo(() => {
    if (serverFilterCounts) return serverFilterCounts;
    return {
      all: jobs.length,
      running: jobs.filter((job) => isRunningStatus(job.status)).length,
      attention: jobs.filter((job) => isAttentionStatus(job.status)).length,
      resetDone: jobs.filter((job) => job.totpResetCount > 0 || (job.status === "completed" && job.hasTotpKey)).length,
      pendingReset: jobs.filter((job) => (
        !isRunningStatus(job.status)
        && !isAttentionStatus(job.status)
        && !["failed", "canceled"].includes(job.status)
        && job.totpResetCount === 0
        && job.status !== "completed"
      )).length,
      failed: jobs.filter((job) => ["failed", "canceled"].includes(job.status)).length,
    };
  }, [jobs, serverFilterCounts]);

  const visibleJobIds = useMemo(() => visibleJobs.map((job) => job.id), [visibleJobs]);
  const allVisibleSelected = visibleJobIds.length > 0 && visibleJobIds.every((id) => selectedIds.has(id));
  const selectedJobs = useMemo(
    () => selectionIndex.filter((job) => selectedIds.has(job.id)),
    [selectionIndex, selectedIds],
  );
  const resettableSelectedCount = selectedJobs.filter((job) => job.canResetTotp).length;
  const passwordAddSelectedCount = selectedJobs.filter((job) => job.canAddPassword).length;

  function toggleSelection(id) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelectedIds((current) => {
      const next = new Set(current);
      visibleJobIds.forEach((id) => {
        if (allVisibleSelected) next.delete(id);
        else next.add(id);
      });
      return next;
    });
  }

  async function submitSingle(actionMode) {
    if (!email.trim() || busyMode) return;
    if (!password.trim()) {
      setError("请输入账号密码");
      return;
    }
    setBusyMode(actionMode);
    try {
      const payload = {
        email: email.trim(),
        password,
        ...(totpSecret.trim() ? { totpSecret: totpSecret.trim() } : {}),
        ...(mailApiUrl.trim() ? { mailApiUrl: mailApiUrl.trim() } : {}),
        proxyUrl: accountProxyUrl.trim(),
        action: actionMode,
        logoutAll: actionMode === "reset_2fa" ? logoutAllAfterReset : false,
      };
      const data = await apiFetch(token, "/api/mfa/jobs", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs([data.job], current).slice(0, 20));
      setEmail("");
      setPassword("");
      setTotpSecret("");
      setMailApiUrl("");
      setError("");
      onToast?.(`已加入并启动 2FA 重设：${data.job.email}${logoutAllAfterReset ? "（完成后退出全设备）" : ""}`);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusyMode("");
    }
  }

  async function submitBatch(event) {
    event.preventDefault();
    if (!batchText.trim() || batchBusy) return;
    setBatchBusy(true);
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/batch", {
        method: "POST",
        body: JSON.stringify({
          text: batchText,
          proxyUrl: accountProxyUrl.trim(),
          action: batchActionMode,
          logoutAll: batchActionMode === "reset_2fa" ? logoutAllAfterReset : false,
        }),
      });
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs(data.jobs || [], current).slice(0, 20));
      if (batchActionMode !== "idle" && Array.isArray(data.jobs) && data.jobs.length > 0) {
        setBatchCopiedCount(0);
        setBatchTracker({
          id: `${Date.now()}`,
          createdAt: new Date().toISOString(),
          action: batchActionMode,
          logoutAll: batchActionMode === "reset_2fa" ? logoutAllAfterReset : false,
          items: data.jobs.map((job) => ({
            id: job.id,
            email: job.email,
            targetAttempt: Number(job.attempt || 1),
          })),
        });
      }
      const modeLabel = batchActionMode === "reset_2fa"
        ? `并启动 ${data.started} 条 2FA 重设${logoutAllAfterReset ? "（完成后退出全设备）" : ""}`
        : batchActionMode === "add_password"
          ? `并启动 ${data.started} 条密码添加`
          : "（仅导入列表）";
      onToast?.(`MFA 工作区导入完成：新建 ${data.created} 条${data.updated ? `，更新 ${data.updated} 条` : ""}${modeLabel}`);
      setBatchText("");
      setBatchError("");
      setBatchOpen(false);
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setBatchError(requestError.message);
    } finally {
      setBatchBusy(false);
    }
  }

  function applyFilter(event) {
    event.preventDefault();
    try {
      const emails = parseEmailFilter(filterText);
      setEmailFilter(emails);
      setSelectedIds(new Set());
      setExpandedJobId(null);
      setPage(1);
      setFilterError("");
      setFilterOpen(false);
      onToast?.(`MFA 工作区已筛选 ${emails.length} 个邮箱`, "info");
    } catch (parseErr) {
      setFilterError(parseErr.message);
    }
  }

  function clearFilter() {
    setEmailFilter([]);
    setFilterText("");
    setSelectedIds(new Set());
    setExpandedJobId(null);
    setPage(1);
    setFilterError("");
  }

  async function resetTotpSelected() {
    if (!resettableSelectedCount || dockAction) return;
    const skipped = selectedIds.size - resettableSelectedCount;
    const confirmMsg = `确定重设选中的 ${resettableSelectedCount} 个账号的 2FA 密钥吗？`
      + `${logoutAllAfterReset ? "重设完成后将自动退出所有登录设备。" : ""}`
      + `${skipped ? `另有 ${skipped} 个运行中账号将自动跳过。` : ""}`;
    if (!window.confirm(confirmMsg)) return;
    setDockAction("reset-2fa");
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/reset-2fa-batch", {
        method: "POST",
        body: JSON.stringify({
          ids: [...selectedIds],
          proxyUrl: accountProxyUrl.trim(),
          logoutAll: logoutAllAfterReset,
        }),
      });
      if (Array.isArray(data.jobs) && data.jobs.length > 0) {
        setBatchCopiedCount(0);
        setBatchTracker({
          id: `${Date.now()}`,
          createdAt: new Date().toISOString(),
          action: "reset_2fa",
          logoutAll: logoutAllAfterReset,
          items: data.jobs.map((job) => ({
            id: job.id,
            email: job.email,
            targetAttempt: Number(job.attempt || 1),
          })),
        });
      }
      onToast?.(`已启动 ${data.started} 个账号重设 2FA${logoutAllAfterReset ? "（完成后退出全设备）" : ""}${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`);
      setSelectedIds(new Set());
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  async function addPasswordSelected() {
    if (!passwordAddSelectedCount || dockAction) return;
    const skipped = selectedIds.size - passwordAddSelectedCount;
    if (!window.confirm(`确定为选中的 ${passwordAddSelectedCount} 个无密码账号添加随机强密码吗？${skipped ? `另有 ${skipped} 个将自动跳过。` : ""}`)) return;
    setDockAction("add-password");
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/add-password-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedIds], proxyUrl: accountProxyUrl.trim() }),
      });
      onToast?.(`已启动 ${data.started} 个账号添加密码${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`);
      setSelectedIds(new Set());
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  async function copySelectedCredentials() {
    if (!selectedIds.size || dockAction) return;
    setDockAction("copy");
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/export-text", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedIds] }),
      });
      await navigator.clipboard.writeText(data.text || "");
      onToast?.(`已复制 ${data.count} 条账号最新凭据（含最新 2FA 密钥）`);
      setError("");
    } catch (requestError) {
      setError(requestError.message || "复制失败，请改用导出 TXT");
    } finally {
      setDockAction("");
    }
  }

  async function exportSelectedTxt() {
    if (!selectedIds.size || dockAction) return;
    setDockAction("export");
    try {
      const response = await fetch("/api/mfa/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids: [...selectedIds] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "导出失败");
      await saveDownloadResponse(response, `mfa-updated-accounts-${selectedIds.size}-${localTimestamp()}.txt`);
      onToast?.(`已导出 ${selectedIds.size} 条最新账号凭据`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  async function deleteSelected() {
    if (!selectedIds.size || dockAction) return;
    if (!window.confirm(`确定从 MFA 工作区删除选中的 ${selectedIds.size} 个账号吗？（不会影响「01 账号授权」中的数据）`)) return;
    setDockAction("delete");
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/delete-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedIds] }),
      });
      const count = selectedIds.size;
      setJobs((current) => current.filter((job) => !selectedIds.has(job.id)));
      setSelectedIds(new Set());
      onToast?.(`已从 MFA 工作区删除 ${count} 个账号`, "info");
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  async function deleteAllFailed() {
    const failedCount = pageCounts.failed || 0;
    if (!failedCount || dockAction) return;
    const scopeHint = emailFilter.length || debouncedSearch ? "当前筛选范围内的全部" : "MFA 工作区全部";
    if (!window.confirm(`确定一键删除${scopeHint} ${failedCount} 个失败/无法登录的账号吗？此操作会同时清理本地记录和独立凭据，不会影响进行中或已成功的账号。`)) {
      return;
    }
    setDockAction("delete-failed");
    try {
      const payload = {};
      if (emailFilter.length) payload.emails = emailFilter;
      if (debouncedSearch) payload.search = debouncedSearch;
      const data = await apiFetch(token, "/api/mfa/jobs/delete-failed", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const removed = new Set(data.ids || []);
      if (removed.size > 0) {
        setJobs((current) => current.filter((job) => !removed.has(job.id)));
        setSelectedIds((current) => {
          const next = new Set([...current].filter((id) => !removed.has(id)));
          return next.size === current.size ? current : next;
        });
      }
      onToast?.(`已一键删除 ${data.deleted || 0} 个失败/无法登录的 MFA 账号`, "info");
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  async function cancelAllRunning() {
    const runningCount = (stats.active || 0) + (stats.queued || 0);
    if (!runningCount || dockAction) return;
    if (!window.confirm(`确定停止 MFA 工作区全部 ${runningCount} 条进行中/排队任务吗？`)) return;
    setDockAction("cancel-all");
    try {
      await apiFetch(token, "/api/mfa/jobs/cancel-all", { method: "POST" });
      onToast?.(`已停止 ${runningCount} 条 MFA 任务`, "info");
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDockAction("");
    }
  }

  const batchTrackerSummary = useMemo(() => {
    if (!batchTracker?.items?.length) return null;
    const byId = new Map();
    trackerIndex.forEach((item) => byId.set(item.id, item));
    selectionIndex.forEach((item) => byId.set(item.id, { ...(byId.get(item.id) || {}), ...item }));
    jobs.forEach((item) => byId.set(item.id, { ...(byId.get(item.id) || {}), ...item }));

    const succeededIds = [];
    const failedIds = [];
    const runningIds = [];
    let loggedOutAllCount = 0;
    let presentCount = 0;

    batchTracker.items.forEach((entry) => {
      const current = byId.get(entry.id);
      if (!current) return;
      presentCount += 1;
      const attemptReached = current.attempt == null || Number(current.attempt) >= Number(entry.targetAttempt || 1);
      if (isRunningStatus(current.status) || isAttentionStatus(current.status)) {
        runningIds.push(entry.id);
      } else if (current.status === "completed" && attemptReached) {
        succeededIds.push(entry.id);
        if (current.logoutAllSucceeded) loggedOutAllCount += 1;
      } else if (["failed", "canceled"].includes(current.status) && attemptReached) {
        failedIds.push(entry.id);
      } else {
        runningIds.push(entry.id);
      }
    });

    if (presentCount === 0) return null;
    const total = presentCount;
    const doneCount = succeededIds.length + failedIds.length;
    const allSucceeded = runningIds.length === 0 && failedIds.length === 0 && succeededIds.length === total;
    const finished = runningIds.length === 0;
    const progressPct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

    return {
      total,
      succeededIds,
      failedIds,
      runningIds,
      loggedOutAllCount,
      allSucceeded,
      finished,
      progressPct,
      action: batchTracker.action || "reset_2fa",
      logoutAll: Boolean(batchTracker.logoutAll),
    };
  }, [batchTracker, jobs, selectionIndex, trackerIndex]);

  async function copyBatchCredentials(ids) {
    if (!ids?.length || batchTrackerAction) return;
    setBatchTrackerAction("copy");
    try {
      const data = await apiFetch(token, "/api/mfa/jobs/export-text", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      await navigator.clipboard.writeText(data.text || "");
      setBatchCopiedCount(data.count || ids.length);
      onToast?.(`已复制本次批量修改的 ${data.count || ids.length} 条账号新凭据`);
      window.setTimeout(() => setBatchCopiedCount(0), 2600);
      setError("");
    } catch (requestError) {
      setError(requestError.message || "复制失败，请改用导出 TXT");
    } finally {
      setBatchTrackerAction("");
    }
  }

  async function exportBatchTxt(ids) {
    if (!ids?.length || batchTrackerAction) return;
    setBatchTrackerAction("export");
    try {
      const response = await fetch("/api/mfa/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "导出失败");
      await saveDownloadResponse(response, `mfa-batch-updated-${ids.length}-${localTimestamp()}.txt`);
      onToast?.(`已导出本次批量修改的 ${ids.length} 条账号新凭据`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchTrackerAction("");
    }
  }

  async function retryBatchFailed(ids) {
    if (!ids?.length || batchTrackerAction) return;
    setBatchTrackerAction("retry");
    try {
      const endpoint = batchTrackerSummary?.action === "add_password"
        ? "/api/mfa/jobs/add-password-batch"
        : "/api/mfa/jobs/reset-2fa-batch";
      const payload = batchTrackerSummary?.action === "add_password"
        ? { ids, proxyUrl: accountProxyUrl.trim() }
        : { ids, proxyUrl: accountProxyUrl.trim(), logoutAll: logoutAllAfterReset };
      const data = await apiFetch(token, endpoint, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const updatedAttemptMap = new Map((data.jobs || []).map((job) => [job.id, Number(job.attempt || 1)]));
      setBatchTracker((current) => {
        if (!current) return current;
        return {
          ...current,
          items: current.items.map((item) => (
            updatedAttemptMap.has(item.id)
              ? { ...item, targetAttempt: updatedAttemptMap.get(item.id) }
              : item
          )),
        };
      });
      onToast?.(`已重试本批失败的 ${data.started} 个账号`, "info");
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchTrackerAction("");
    }
  }

  const handleRowDeleted = useCallback((jobId) => {
    setJobs((current) => current.filter((item) => item.id !== jobId));
    setSelectedIds((current) => {
      if (!current.has(jobId)) return current;
      const next = new Set(current);
      next.delete(jobId);
      return next;
    });
  }, []);

  return (
    <section className="workbench-panel" hidden={!active} aria-label="MFA 与密码修改独立工作区">
      {error && (
        <div className="global-error" role="alert">
          <CircleAlert size={17} />
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} title="关闭"><X size={15} /></button>
        </div>
      )}
      {credentialFailure && (
        <div className="global-error" role="alert">
          <CircleAlert size={17} />
          <span>{credentialFailure}</span>
          <button type="button" onClick={() => setCredentialFailure("")} title="关闭"><X size={15} /></button>
        </div>
      )}

      {/* MFA Compact Header & Quick Entry Card */}
      <div className="mfa-header-card">
        <div className="composer-header">
          <div>
            <div className="mfa-heading-row">
              <h2>MFA 2FA 重设</h2>
              <span className="isolation-badge"><Lock size={11} />独立数据</span>
            </div>
            <p>
              {emailFilter.length
                ? `精确筛选命中 ${pagination.total} / ${pagination.totalAll ?? pagination.total} 个账号`
                : `共 ${stats.total} 个账号 · 已重设 ${stats.resetDone} · 已退全设备 ${stats.loggedOutAll}${stats.failed > 0 ? ` · 失败 ${stats.failed}` : ""}`}
            </p>
          </div>
          <div className="composer-header-actions">
            <button
              className="primary-button batch-cta-button mfa-cta-button"
              type="button"
              onClick={() => { setBatchError(""); setBatchOpen(true); }}
              disabled={!token}
            >
              <ListPlus size={16} />
              批量导入重设
            </button>
            <button
              className={`secondary-button ${emailFilter.length ? "filter-active" : ""}`}
              type="button"
              onClick={() => { setFilterError(""); setFilterText(emailFilter.join("\n")); setFilterOpen(true); }}
              disabled={!token}
            >
              <Filter size={15} />
              {emailFilter.length ? `已筛选 ${emailFilter.length}` : "精确筛选"}
            </button>
            {emailFilter.length > 0 && (
              <button className="selection-text-button clear-filter-button" type="button" onClick={clearFilter}>
                重置筛选
              </button>
            )}
          </div>
        </div>

        {/* Single-account Quick Form */}
        <form
          className="add-form mfa-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitSingle("reset_2fa");
          }}
        >
          <div className="add-form-grid mfa-add-form-grid">
            <div className="email-field">
              <Mail size={15} aria-hidden="true" />
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="邮箱地址"
                autoComplete="email"
                aria-label="MFA 邮箱地址"
                required
              />
            </div>
            <div className="email-field">
              <KeyRound size={15} aria-hidden="true" />
              <input
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="账号密码"
                autoComplete="new-password"
                aria-label="MFA 账号密码"
                required
              />
              <button
                type="button"
                className="field-eye-btn"
                onClick={() => setShowPassword((value) => !value)}
                title={showPassword ? "隐藏密码" : "显示密码"}
                tabIndex={-1}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <div className="email-field">
              <ShieldCheck size={15} aria-hidden="true" />
              <input
                type="text"
                value={totpSecret}
                onChange={(event) => setTotpSecret(event.target.value)}
                placeholder="原 2FA 密钥（可选）"
                autoComplete="off"
                spellCheck="false"
                aria-label="原 2FA 密钥"
              />
            </div>
            <div className="email-field">
              <Link2 size={15} aria-hidden="true" />
              <input
                type="url"
                value={mailApiUrl}
                onChange={(event) => setMailApiUrl(event.target.value)}
                placeholder="收码地址（可选）"
                autoComplete="off"
                spellCheck="false"
                aria-label="收码地址"
                title="填写后，需要邮箱验证码时会自动从这个地址获取"
              />
            </div>
            <button className="primary-button add-submit-button" type="submit" disabled={!token || Boolean(busyMode)}>
              {busyMode === "reset_2fa" ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />}
              重设 2FA
            </button>
          </div>
        </form>
      </div>

      {/* Current Batch Result Card: direct one-click copy of newly modified credentials */}
      {batchTrackerSummary && (
        <div
          className={`mfa-batch-tracker ${batchTrackerSummary.allSucceeded ? "all-success" : batchTrackerSummary.finished ? "partial" : "running"}`}
          role="region"
          aria-label="本次批量修改结果"
        >
          <div className="mfa-batch-tracker-main">
            <div className="mfa-batch-tracker-icon">
              {batchTrackerSummary.allSucceeded
                ? <Check size={18} />
                : batchTrackerSummary.finished
                  ? <CircleAlert size={18} />
                  : <LoaderCircle className="spin" size={18} />}
            </div>
            <div className="mfa-batch-tracker-info">
              <div className="mfa-batch-tracker-title">
                <strong>
                  {batchTrackerSummary.allSucceeded
                    ? `本次批量${batchTrackerSummary.action === "add_password" ? "添加密码" : "重设 2FA"}全部成功（${batchTrackerSummary.succeededIds.length} 条）`
                    : batchTrackerSummary.finished
                      ? `本次批量修改已完成：成功 ${batchTrackerSummary.succeededIds.length} / ${batchTrackerSummary.total}，失败 ${batchTrackerSummary.failedIds.length} 条`
                      : `本次批量${batchTrackerSummary.action === "add_password" ? "添加密码" : "重设 2FA"}进行中：${batchTrackerSummary.succeededIds.length} / ${batchTrackerSummary.total} 已成功`}
                </strong>
                {batchTrackerSummary.allSucceeded && batchTrackerSummary.logoutAll && batchTrackerSummary.loggedOutAllCount === batchTrackerSummary.total && (
                  <span className="sec-pill logout-ok"><LogOut size={11} />已全部退出登录设备</span>
                )}
              </div>
              <p>
                {batchTrackerSummary.allSucceeded
                  ? "无需去总列表逐条挑选，可直接一键复制或导出本批账号的最新凭据（邮箱----密码----新2FA密钥）。"
                  : batchTrackerSummary.finished
                    ? "可先一键复制本批已成功的账号新凭据，并对失败账号直接点击重试。"
                    : `剩余 ${batchTrackerSummary.runningIds.length} 条处理中${batchTrackerSummary.failedIds.length ? ` · 失败 ${batchTrackerSummary.failedIds.length} 条` : ""}，全部完成后可直接一键复制本批新凭据。`}
              </p>
              {!batchTrackerSummary.finished && (
                <div className="mfa-batch-progress" aria-hidden="true">
                  <div className="mfa-batch-progress-fill" style={{ width: `${Math.max(8, batchTrackerSummary.progressPct)}%` }} />
                </div>
              )}
            </div>
          </div>

          <div className="mfa-batch-tracker-actions">
            {batchTrackerSummary.succeededIds.length > 0 && (
              <>
                <button
                  type="button"
                  className={batchTrackerSummary.allSucceeded ? "primary-button" : "download-button"}
                  onClick={() => copyBatchCredentials(batchTrackerSummary.succeededIds)}
                  disabled={Boolean(batchTrackerAction)}
                >
                  {batchTrackerAction === "copy"
                    ? <LoaderCircle className="spin" size={14} />
                    : batchCopiedCount > 0
                      ? <Check size={14} />
                      : <Copy size={14} />}
                  {batchCopiedCount > 0
                    ? `已复制 ${batchCopiedCount} 条新凭据`
                    : batchTrackerSummary.allSucceeded
                      ? `一键复制本批新凭据 (${batchTrackerSummary.succeededIds.length})`
                      : `复制本批已成功 (${batchTrackerSummary.succeededIds.length})`}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => exportBatchTxt(batchTrackerSummary.succeededIds)}
                  disabled={Boolean(batchTrackerAction)}
                >
                  {batchTrackerAction === "export" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                  导出本批 TXT
                </button>
              </>
            )}
            {batchTrackerSummary.finished && batchTrackerSummary.failedIds.length > 0 && (
              <button
                type="button"
                className="relogin-button"
                onClick={() => retryBatchFailed(batchTrackerSummary.failedIds)}
                disabled={Boolean(batchTrackerAction)}
              >
                {batchTrackerAction === "retry" ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                重试失败 ({batchTrackerSummary.failedIds.length})
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              onClick={() => { setBatchTracker(null); setBatchCopiedCount(0); }}
              title="关闭本批结果提示"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* Filter Pills + Search + Quick Select */}
      <div className="table-controls">
        <div className="filter-pills" role="tablist" aria-label="MFA 状态筛选">
          {[
            ["all", "全部", pageCounts.all],
            ["running", "进行中", pageCounts.running],
            ["attention", "待输入", pageCounts.attention],
            ["reset_done", "已重设", pageCounts.resetDone],
            ["failed", "失败", pageCounts.failed],
          ].map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={mfaFilter === key}
              className={`${mfaFilter === key ? "active" : ""} ${key === "attention" && count > 0 ? "has-attention" : ""} ${key === "failed" && count > 0 ? "has-danger" : ""}`}
              onClick={() => setMfaFilter(key)}
            >
              {label}
              <span className="pill-count">{count}</span>
            </button>
          ))}
        </div>

        <div className="table-controls-right">
          <div className="quick-search">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={quickSearch}
              onChange={(event) => setQuickSearch(event.target.value)}
              placeholder="搜索全部 MFA 邮箱或 ID"
              aria-label="快速搜索 MFA 账号"
            />
            {quickSearch ? (
              <button type="button" className="search-clear" onClick={() => setQuickSearch("")} title="清空搜索">
                <X size={13} />
              </button>
            ) : (
              <kbd className="kbd-hint">/</kbd>
            )}
          </div>

          {(selectionIndex.length > visibleJobs.length || pageCounts.failed > 0 || (stats.active + stats.queued) > 0) && (
            <div className="quick-select-group">
              {selectionIndex.length > visibleJobs.length && (
                <button
                  type="button"
                  className="ghost-chip-btn"
                  onClick={() => {
                    setSelectedIds(new Set(selectionIndex.map((job) => job.id)));
                    onToast?.(`已选中当前筛选的全部 ${selectionIndex.length} 个账号`, "info");
                  }}
                  title="跨分页选中当前筛选结果中的全部账号"
                >
                  全选筛选 ({selectionIndex.length})
                </button>
              )}
              {pageCounts.failed > 0 && (
                <button
                  type="button"
                  className="delete-failed-button"
                  onClick={deleteAllFailed}
                  disabled={Boolean(dockAction)}
                  title="一键删除全部失败/无法登录的 MFA 账号及本地凭据"
                >
                  {dockAction === "delete-failed" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                  清理失败 ({pageCounts.failed})
                </button>
              )}
              {(stats.active + stats.queued) > 0 && (
                <button
                  type="button"
                  className="stop-all-button"
                  onClick={cancelAllRunning}
                  disabled={Boolean(dockAction)}
                >
                  {dockAction === "cancel-all" ? <LoaderCircle className="spin" size={14} /> : <Ban size={14} />}
                  停止全部
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* MFA Accounts Table */}
      <div className={`table-frame mfa-table-frame ${isFilterSwitching ? "is-switching" : ""}`}>
        <table className="mfa-table">
          <thead>
            <tr>
              <th className="select-heading">
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleAllVisible}
                  disabled={!visibleJobIds.length}
                  aria-label="选择当前页全部 MFA 账号"
                />
              </th>
              <th>账号</th>
              <th>安全状态</th>
              <th>重设进度与交互</th>
              <th>最近操作</th>
              <th className="actions-heading">安全操作</th>
            </tr>
          </thead>
          <tbody>
            {!visibleJobs.length && (
              <tr>
                <td colSpan={6}>
                  <div className="empty-state">
                    <div className="empty-icon-ring"><ShieldCheck size={24} /></div>
                    <h3>{emailFilter.length > 0 || mfaFilter !== "all" || Boolean(normalizedSearch) ? "没有匹配的 MFA 账号" : "MFA 独立工作区暂无账号"}</h3>
                    <p>
                      {emailFilter.length > 0 || mfaFilter !== "all" || Boolean(normalizedSearch)
                        ? "尝试清空搜索词或切换上方状态筛选。"
                        : "本工作区与「01 账号授权」数据完全不互通，点击「批量导入 MFA 账号」或上方单条录入开始重设 2FA。"}
                    </p>
                  </div>
                </td>
              </tr>
            )}
            {visibleJobs.map((job) => (
              <React.Fragment key={job.id}>
                <MfaWorkspaceRow
                  job={job}
                  token={token}
                  expanded={expandedJobId === job.id}
                  onToggleLogs={() => setExpandedJobId((current) => (current === job.id ? null : job.id))}
                  onError={setError}
                  onToast={onToast}
                  onDeleted={handleRowDeleted}
                  selected={selectedIds.has(job.id)}
                  onToggleSelected={() => toggleSelection(job.id)}
                  passwordAddAvailable={Boolean(features.passwordAdd)}
                  accountProxyUrl={accountProxyUrl}
                  logoutAllAfterReset={logoutAllAfterReset}
                />
                {expandedJobId === job.id && (
                  <tr className="log-row">
                    <td colSpan="6"><MfaJobLogs token={token} jobId={job.id} onToast={onToast} /></td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {pagination.totalPages > 1 && (
        <nav className="pagination" aria-label="MFA 任务分页">
          <button type="button" className="icon-button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1} title="上一页">
            <ChevronLeft size={16} />
          </button>
          <span>第 <strong>{pagination.page}</strong> / {pagination.totalPages} 页</span>
          <button type="button" className="icon-button" onClick={() => setPage((current) => Math.min(pagination.totalPages, current + 1))} disabled={page >= pagination.totalPages} title="下一页">
            <ChevronRight size={16} />
          </button>
        </nav>
      )}

      {/* Sticky Bottom Bulk Action Bar (stays visible while scrolling, rests cleanly below pagination at page bottom) */}
      {selectedIds.size > 0 && (
        <div className="floating-dock-wrap" role="region" aria-label="MFA 批量操作栏">
          <div className="floating-dock">
            <div className="dock-selection">
              <span className="dock-count-badge">{selectedIds.size}</span>
              <span className="dock-label">
                MFA 已选 · 可重设 {resettableSelectedCount}
              </span>
              <button type="button" className="dock-clear-btn" onClick={() => setSelectedIds(new Set())} title="清除选择 (Esc)">
                清空
              </button>
            </div>
            <div className="dock-divider" aria-hidden="true" />
            <div className="dock-actions">
              <button
                type="button"
                className="download-button dock-btn"
                onClick={resetTotpSelected}
                disabled={!resettableSelectedCount || Boolean(dockAction)}
              >
                {dockAction === "reset-2fa" ? <LoaderCircle className="spin" size={14} /> : <RotateCcw size={14} />}
                批量重设 2FA{logoutAllAfterReset ? " + 退全设备" : ""}{resettableSelectedCount ? ` (${resettableSelectedCount})` : ""}
              </button>
              <button
                type="button"
                className="relogin-button dock-btn"
                onClick={copySelectedCredentials}
                disabled={Boolean(dockAction)}
              >
                {dockAction === "copy" ? <LoaderCircle className="spin" size={14} /> : <Copy size={14} />}
                复制最新凭据
              </button>
              <button
                type="button"
                className="secondary-button dock-btn"
                onClick={exportSelectedTxt}
                disabled={Boolean(dockAction)}
              >
                {dockAction === "export" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                导出 TXT
              </button>
              {features.passwordAdd && passwordAddSelectedCount > 0 && (
                <button
                  type="button"
                  className="secondary-button dock-btn"
                  onClick={addPasswordSelected}
                  disabled={Boolean(dockAction)}
                >
                  {dockAction === "add-password" ? <LoaderCircle className="spin" size={14} /> : <KeyRound size={14} />}
                  批量加密码 ({passwordAddSelectedCount})
                </button>
              )}
              <button
                type="button"
                className="delete-button dock-btn"
                onClick={deleteSelected}
                disabled={Boolean(dockAction)}
              >
                {dockAction === "delete" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                删除
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MFA Batch Import Modal (Portaled to body to prevent background scroll & z-index clipping) */}
      {batchOpen && createPortal(
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !batchBusy) setBatchOpen(false);
        }}>
          <form className="batch-dialog" onSubmit={submitBatch} role="dialog" aria-modal="true" aria-labelledby="mfa-batch-title">
            <div className="dialog-header">
              <div>
                <h2 id="mfa-batch-title">批量导入 MFA 账号</h2>
                <span>{countBatchLines(batchText)} 条 · 独立存储，与登录授权数据不互通</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setBatchOpen(false)} disabled={batchBusy} title="关闭 (Esc)">
                <X size={17} />
              </button>
            </div>
            <label className="batch-label" htmlFor="mfa-batch-input">
              每行一个账号，格式：<code>邮箱----密码----原2FA密钥----收码地址</code>（未开 2FA 填 <code>邮箱----密码</code>）。收码地址可不填，填写后会自动获取邮箱验证码
            </label>
            <textarea
              id="mfa-batch-input"
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && batchText.trim() && !batchBusy) {
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={"name@example.com----账号密码----OLDTOTPSECRETBASE32----http://mail.example/getcode?id=name@example.com\nname2@example.com----账号密码----OLDTOTPSECRETBASE32\nname3@example.com----账号密码"}
              spellCheck="false"
              autoFocus
            />

            <div className="mfa-batch-mode-grid" role="radiogroup" aria-label="导入后执行操作">
              {[
                ["reset_2fa", "立即重设 2FA（推荐）", "已有 2FA 自动解绑并重设新密钥；未开 2FA 自动开启"],
                ["idle", "仅导入列表", "先保存账号资料到 MFA 工作区，稍后手动操作"],
              ].map(([value, title, desc]) => (
                <label key={value} className={`mfa-mode-option ${batchActionMode === value ? "selected" : ""}`}>
                  <input
                    type="radio"
                    name="mfa-batch-action"
                    value={value}
                    checked={batchActionMode === value}
                    onChange={() => setBatchActionMode(value)}
                    disabled={batchBusy}
                  />
                  <span>
                    <strong>{title}</strong>
                    <small>{desc}</small>
                  </span>
                </label>
              ))}
            </div>

            {batchActionMode === "reset_2fa" && (
              <div className="batch-auto-upload-box ready">
                <label className="batch-auto-upload-toggle">
                  <input
                    type="checkbox"
                    checked={logoutAllAfterReset}
                    onChange={(event) => setLogoutAllAfterReset(event.target.checked)}
                    disabled={batchBusy}
                  />
                  <span>
                    <strong>重设 2FA 完成后自动退出所有登录设备</strong>
                    <small>激活新 2FA 密钥后立即调用 OpenAI 全设备登出接口，踢出所有旧会话</small>
                  </span>
                </label>
              </div>
            )}

            {batchError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{batchError}</div>}
            <div className="dialog-footer">
              <span className="dialog-shortcut-hint">快捷键 ⌘/Ctrl + Enter 提交</span>
              <button type="button" className="cancel-button" onClick={() => setBatchOpen(false)} disabled={batchBusy}>取消</button>
              <button type="submit" className="primary-button" disabled={!batchText.trim() || batchBusy || countBatchLines(batchText) > 500}>
                {batchBusy ? <LoaderCircle className="spin" size={16} /> : <ListPlus size={16} />}
                {batchActionMode === "reset_2fa"
                  ? `导入并重设 ${countBatchLines(batchText) || ""} 条`
                  : `导入 ${countBatchLines(batchText) || ""} 条`}
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {/* MFA Filter Modal (Portaled to body) */}
      {filterOpen && createPortal(
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setFilterOpen(false);
        }}>
          <form className="batch-dialog filter-dialog" onSubmit={applyFilter} role="dialog" aria-modal="true" aria-labelledby="mfa-filter-title">
            <div className="dialog-header">
              <div>
                <h2 id="mfa-filter-title">精确筛选 MFA 账号</h2>
                <span>{countBatchLines(filterText)} 个邮箱</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setFilterOpen(false)} title="关闭 (Esc)">
                <X size={17} />
              </button>
            </div>
            <label className="batch-label" htmlFor="mfa-filter-input">每行输入一个完整邮箱地址</label>
            <textarea
              id="mfa-filter-input"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && filterText.trim()) {
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={"name1@gmail.com\nname2@gmail.com"}
              spellCheck="false"
              autoFocus
            />
            {filterError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{filterError}</div>}
            <div className="dialog-footer">
              <span className="dialog-shortcut-hint">快捷键 ⌘/Ctrl + Enter 应用</span>
              <button type="button" className="cancel-button" onClick={() => setFilterOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={!filterText.trim() || countBatchLines(filterText) > 500}>
                <Filter size={16} />应用筛选
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}
    </section>
  );
}

function MfaWorkspaceRow({
  job,
  token,
  expanded,
  onToggleLogs,
  onError,
  onToast,
  onDeleted,
  selected,
  onToggleSelected,
  passwordAddAvailable,
  accountProxyUrl,
  logoutAllAfterReset,
}) {
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [copiedCred, setCopiedCred] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  useEffect(() => setValue(""), [job.status]);

  async function sendInput(action, submittedValue = value) {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/mfa/jobs/${job.id}/input`, {
        method: "POST",
        body: JSON.stringify({ action, value: submittedValue }),
      });
      setValue("");
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function resetTotp() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/mfa/jobs/${job.id}/reset-2fa`, {
        method: "POST",
        body: JSON.stringify({
          proxyUrl: accountProxyUrl.trim(),
          logoutAll: logoutAllAfterReset,
        }),
      });
      onToast?.(`已启动重设 2FA：${job.email}${logoutAllAfterReset ? "（完成后退出全设备）" : ""}`, "info");
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function addPassword() {
    if (!window.confirm("确定为该账号生成并添加随机强密码吗？")) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/mfa/jobs/${job.id}/add-password`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      onToast?.(`已启动添加密码：${job.email}`, "info");
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function copyCredential() {
    try {
      const data = await apiFetch(token, `/api/mfa/jobs/${job.id}/credential`);
      await navigator.clipboard.writeText(data.line || job.email);
      setCopiedCred(true);
      onToast?.(`已复制最新凭据：${job.email}`);
      window.setTimeout(() => setCopiedCred(false), 1800);
      onError("");
    } catch (requestError) {
      onError(requestError.message || "无法复制凭据");
    }
  }

  async function copySetupSecret() {
    try {
      await navigator.clipboard.writeText(job.totpSetupSecret || "");
      setCopiedSecret(true);
      onToast?.("已复制新 2FA 密钥");
      window.setTimeout(() => setCopiedSecret(false), 1800);
    } catch {}
  }

  async function cancel() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/mfa/jobs/${job.id}/cancel`, { method: "POST" });
      onToast?.(`已取消 MFA 任务：${job.email}`, "info");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function remove() {
    if (!window.confirm(`确定从 MFA 工作区删除 ${job.email} 吗？（不影响授权工作区）`)) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/mfa/jobs/${job.id}`, { method: "DELETE" });
      onDeleted?.(job.id);
      onToast?.(`已删除 MFA 账号：${job.email}`, "info");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  const running = isRunningStatus(job.status);
  const attention = isAttentionStatus(job.status);
  const active = running || attention;
  const inputConfig = getMfaInputConfig(job.status);

  return (
    <tr className={`job-row status-${job.status} ${selected ? "row-selected" : ""} ${running ? "row-running" : ""} ${attention ? "row-attention" : ""}`}>
      <td className="select-cell">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          aria-label={`选择 ${job.email}`}
        />
      </td>
      <td>
        <div className="account-cell">
          <div className={`account-avatar mfa-avatar ${job.totpResetCount > 0 ? "done" : ""}`}>
            {job.email.slice(0, 1).toUpperCase()}
          </div>
          <div className="account-details">
            <CopyableEmail email={job.email} onToast={onToast} />
            <div className="account-meta-row">
              <span className="mono-id">#{job.id.slice(0, 8)}</span>
              {job.autoEmailOtp && (
                <span className="mail-mode" title="需要邮箱验证码时，自动从收码地址获取">
                  <Mail size={10} />自动收码
                </span>
              )}
            </div>
          </div>
        </div>
      </td>
      <td>
        <div className="security-badges">
          <span className={`sec-pill ${job.hasPassword ? "ok" : "warn"}`}>
            <KeyRound size={11} />
            {job.hasPassword ? "已有密码" : "无密码"}
          </span>
          <span className={`sec-pill ${job.totpResetCount > 0 ? "reset-ok" : job.hasTotpKey || job.totpKnownEnabled ? "ok" : "muted"}`}>
            <ShieldCheck size={11} />
            {job.totpResetCount > 0
              ? `2FA 已重设${job.totpResetCount > 1 ? ` ×${job.totpResetCount}` : ""}`
              : job.hasTotpKey
                ? "已有 2FA"
                : job.totpKnownEnabled
                  ? "已开 2FA（缺密钥）"
                  : "未设 2FA"}
          </span>
          {job.logoutAllSucceeded && (
            <span className="sec-pill logout-ok" title={job.loggedOutAllAt ? `退出于 ${formatDateTime(job.loggedOutAllAt)}` : ""}>
              <LogOut size={11} />已退全设备
            </span>
          )}
          {job.logoutAllRequested && !job.logoutAllSucceeded && job.logoutAllError && (
            <span className="sec-pill warn" title={job.logoutAllError}>
              <CircleAlert size={11} />退设备失败
            </span>
          )}
        </div>
      </td>
      <td className="step-cell">
        <div className="mfa-progress-head">
          <MfaStatusBadge status={job.status} />
          <span className="prompt-line">{job.prompt}</span>
        </div>
        {running && <div className="row-progress-rail" aria-hidden="true"><i /></div>}
        {job.lastTotpResetAt && (
          <div className="mfa-success-line">
            <Check size={12} />
            2FA 已于 {formatDateTime(job.lastTotpResetAt)} 重设{job.logoutAllSucceeded ? "并退出所有设备" : ""}
          </div>
        )}
        {job.passwordAddedAt && (
          <div className="mfa-success-line"><Check size={12} />已于 {formatDateTime(job.passwordAddedAt)} 添加随机强密码</div>
        )}
        {job.status === "email_otp" && job.mailApiError && <div className="row-error">自动收码：{job.mailApiError}</div>}
        {job.totpSetupError && <div className="row-error">2FA：{extractResponseMessage(job.totpSetupError)}</div>}
        {job.passwordAddError && <div className="row-error">添加密码：{extractResponseMessage(job.passwordAddError)}</div>}
        {!job.totpSetupError && !job.passwordAddError && job.lastError && (
          <div className="row-error">{extractResponseMessage(job.lastError)}</div>
        )}
        {job.status === "totp_setup_otp" && job.totpSetupSecret && (
          <div className="totp-setup-secret">
            <span className="secret-label">新 2FA 密钥</span>
            <code>{job.totpSetupSecret}</code>
            <button type="button" className={`secret-copy-btn ${copiedSecret ? "copied" : ""}`} onClick={copySetupSecret}>
              {copiedSecret ? <><Check size={12} />已复制</> : <><Copy size={12} />复制</>}
            </button>
          </div>
        )}
        {inputConfig && (
          <div className="inline-entry">
            <div className="compact-input">
              {inputConfig.icon}
              <input
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && value && !submitting) sendInput(inputConfig.action);
                }}
                inputMode={inputConfig.inputMode}
                type={inputConfig.type || "text"}
                placeholder={inputConfig.placeholder}
                aria-label={inputConfig.placeholder}
                autoComplete={inputConfig.autoComplete || "one-time-code"}
              />
            </div>
            <button
              type="button"
              className="icon-button submit"
              onClick={() => sendInput(inputConfig.action)}
              disabled={!value || submitting}
              title={inputConfig.submitLabel}
            >
              {submitting ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />}
            </button>
            {job.status === "email_otp" && (
              <button type="button" className="text-action" onClick={() => sendInput("resend_email", "")} disabled={submitting}>
                <RefreshCw size={13} />重发
              </button>
            )}
          </div>
        )}
      </td>
      <td className="operation-time-cell">
        <time dateTime={job.lastOperationAt || job.createdAt}>{formatDateTime(job.lastOperationAt || job.createdAt)}</time>
        <span>{mfaOperationLabel(job.lastOperationType)}</span>
      </td>
      <td>
        <div className="row-actions">
          {job.canResetTotp && (
            <button
              type="button"
              className="download-button"
              onClick={resetTotp}
              disabled={submitting}
              title={logoutAllAfterReset ? "重设 2FA 并退出所有登录设备" : "重设 2FA 密钥"}
            >
              {submitting ? <LoaderCircle className="spin" size={13} /> : <RotateCcw size={13} />}
              {job.hasTotpKey || job.totpKnownEnabled ? "重设 2FA" : "设置 2FA"}
            </button>
          )}
          <button
            type="button"
            className="relogin-button"
            onClick={copyCredential}
            disabled={submitting}
            title="复制最新 邮箱----密码----2FA密钥"
          >
            {copiedCred ? <Check size={13} /> : <Copy size={13} />}
            {copiedCred ? "已复制" : "复制凭据"}
          </button>
          {passwordAddAvailable && job.canAddPassword && (
            <button type="button" className="secondary-button row-btn" onClick={addPassword} disabled={submitting}>
              <KeyRound size={13} />加密码
            </button>
          )}
          <button type="button" className={`icon-button ${expanded ? "active" : ""}`} onClick={onToggleLogs} title={expanded ? "收起日志" : "查看协议日志"}>
            <Terminal size={14} />
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          {active ? (
            <button type="button" className="icon-button danger" onClick={cancel} disabled={submitting} title="取消当前操作">
              <Ban size={14} />
            </button>
          ) : (
            <button type="button" className="icon-button danger" onClick={remove} disabled={submitting} title="从 MFA 工作区删除">
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function MfaJobLogs({ token, jobId, onToast }) {
  const [logs, setLogs] = useState("正在读取日志...");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const data = await apiFetch(token, `/api/mfa/jobs/${jobId}/logs`);
        if (!stopped) setLogs(data.logs || "暂无日志");
      } catch (error) {
        if (!stopped) setLogs(`日志读取失败：${error.message}`);
      }
    };
    load();
    const timer = window.setInterval(load, 1_200);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [jobId, token]);

  async function copyLogs() {
    try {
      await navigator.clipboard.writeText(logs);
      setCopied(true);
      onToast?.("MFA 协议日志已复制到剪贴板", "info");
      window.setTimeout(() => setCopied(false), 1600);
    } catch {}
  }

  const lineCount = logs ? logs.split(/\r?\n/).length : 0;

  return (
    <div className="log-panel">
      <div className="log-title">
        <div className="log-title-left">
          <span className="terminal-dots" aria-hidden="true"><i /><i /><i /></span>
          <Terminal size={13} />
          <span>MFA PROTOCOL STREAM</span>
          <span className="log-line-count">{lineCount} 行</span>
        </div>
        <button type="button" className={`log-copy-btn ${copied ? "copied" : ""}`} onClick={copyLogs}>
          {copied ? <><Check size={12} />已复制</> : <><Copy size={12} />复制日志</>}
        </button>
      </div>
      <pre>{logs}</pre>
    </div>
  );
}

function CopyableEmail({ email, onToast }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(email);
      setCopied(true);
      onToast?.(`已复制邮箱：${email}`, "info");
      window.setTimeout(() => setCopied(false), 1500);
    } catch {}
  }
  return (
    <button type="button" className="copy-email-btn" onClick={copy} title={`点击复制 ${email}`}>
      <strong>{email}</strong>
      <span className={`copy-indicator ${copied ? "copied" : ""}`}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </span>
    </button>
  );
}

function MfaStatusBadge({ status }) {
  const config = {
    idle: ["待操作", <Lock size={12} />],
    queued: ["排队中", <LoaderCircle size={12} />],
    totp_starting: ["准备重设", <LoaderCircle className="spin" size={12} />],
    password_add_starting: ["准备密码", <LoaderCircle className="spin" size={12} />],
    working: ["处理中", <LoaderCircle className="spin" size={12} />],
    password: ["待密码", <KeyRound size={12} />],
    email_otp: ["待邮箱码", <Mail size={12} />],
    mfa_otp: ["待旧 2FA", <ShieldCheck size={12} />],
    totp_setup_otp: ["激活 2FA", <ShieldCheck size={12} />],
    finalizing: ["收尾中", <LoaderCircle className="spin" size={12} />],
    completed: ["已完成", <Check size={12} />],
    failed: ["失败", <CircleAlert size={12} />],
    canceled: ["已取消", <Ban size={12} />],
  }[status] || [status, null];
  return <span className={`status-badge ${status}`}>{config[1]}{config[0]}</span>;
}

function isRunningStatus(status) {
  return ["queued", "totp_starting", "password_add_starting", "working", "finalizing"].includes(status);
}

function isAttentionStatus(status) {
  return ["password", "email_otp", "mfa_otp", "totp_setup_otp"].includes(status);
}

function getMfaInputConfig(status) {
  if (status === "password") {
    return { action: "password", placeholder: "输入账号密码", submitLabel: "提交密码", inputMode: "text", type: "password", autoComplete: "current-password", icon: <KeyRound size={14} /> };
  }
  if (status === "email_otp") {
    return { action: "email_otp", placeholder: "6 位邮箱验证码", submitLabel: "提交邮箱验证码", inputMode: "numeric", icon: <Mail size={14} /> };
  }
  if (status === "mfa_otp") {
    return { action: "mfa_otp", placeholder: "旧 2FA 的 6 位验证码", submitLabel: "提交旧 2FA 验证码", inputMode: "numeric", icon: <ShieldCheck size={14} /> };
  }
  if (status === "totp_setup_otp") {
    return { action: "totp_setup_otp", placeholder: "新 2FA 的 6 位验证码", submitLabel: "激活新 2FA", inputMode: "numeric", icon: <ShieldCheck size={14} /> };
  }
  return null;
}

function mfaOperationLabel(type) {
  return ({
    import: "导入 MFA 工作区",
    reset_2fa: "重设 2FA",
    setup_2fa: "设置 2FA",
    add_password: "添加密码",
  })[type] || "安全操作";
}

function readLogoutAllSetting() {
  try {
    const raw = window.localStorage.getItem(MFA_LOGOUT_ALL_STORAGE_KEY);
    if (raw === null) return true;
    return JSON.parse(raw) === true;
  } catch {
    return true;
  }
}

function readLastBatchTracker() {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(MFA_LAST_BATCH_STORAGE_KEY) || "null");
    if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) return parsed;
  } catch {}
  return null;
}

function writeSessionJson(key, value) {
  try {
    if (value == null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function acquireModalScrollLock() {
  const html = document.documentElement;
  const body = document.body;
  const currentCount = Number(html.dataset.modalLockCount || 0);
  html.dataset.modalLockCount = String(currentCount + 1);
  if (currentCount === 0) {
    const scrollbarWidth = Math.max(0, window.innerWidth - html.clientWidth);
    const hasStableGutter = String(window.getComputedStyle(html).scrollbarGutter || "").includes("stable");
    if (scrollbarWidth > 0 && !hasStableGutter) body.style.paddingRight = `${scrollbarWidth}px`;
    html.classList.add("modal-open");
    body.classList.add("modal-open");
  }
  return () => {
    const nextCount = Math.max(0, Number(html.dataset.modalLockCount || 1) - 1);
    if (nextCount === 0) {
      delete html.dataset.modalLockCount;
      html.classList.remove("modal-open");
      body.classList.remove("modal-open");
      body.style.paddingRight = "";
    } else {
      html.dataset.modalLockCount = String(nextCount);
    }
  };
}

async function apiFetch(token, url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-console-token": token,
      ...(options.headers || {}),
    },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败：HTTP ${response.status}`);
  return data;
}

function mergeJobs(...groups) {
  const unique = new Map();
  groups.flat().forEach((job) => {
    if (job && !unique.has(job.id)) unique.set(job.id, job);
  });
  return [...unique.values()];
}

function countBatchLines(value) {
  return String(value || "").split(/\r?\n/).filter((line) => line.trim()).length;
}

function parseEmailFilter(value) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  if (!lines.length) throw new Error("请至少输入一个筛选邮箱");
  if (lines.length > 500) throw new Error("一次最多筛选 500 个邮箱");
  lines.forEach((item, index) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item) || item.length > 254) {
      throw new Error(`第 ${index + 1} 行邮箱格式错误`);
    }
  });
  return [...new Set(lines)];
}

function formatDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const now = new Date();
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return new Intl.DateTimeFormat("zh-CN", {
    ...(isToday ? {} : { month: "2-digit", day: "2-digit" }),
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

function extractResponseMessage(value) {
  const text = String(value || "").trim();
  const jsonAt = text.indexOf("{");
  if (jsonAt >= 0) {
    try {
      const payload = JSON.parse(text.slice(jsonAt));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`).trim();
    } catch {
      return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
    }
  }
  return text;
}

function localTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function saveDownloadResponse(response, fallbackName) {
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  const contentDisposition = response.headers.get("content-disposition") || "";
  const match = /filename="([^"]+)"/i.exec(contentDisposition);
  link.download = match?.[1] || fallbackName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}
