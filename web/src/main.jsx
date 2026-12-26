import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  Activity,
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Gauge,
  Globe2,
  Link2,
  KeyRound,
  ListPlus,
  LoaderCircle,
  Lock,
  LogIn,
  Mail,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  UploadCloud,
  X,
  Zap,
} from "lucide-react";
import "./styles.css";
import { credentialFailureText } from "./credential-failures.js";
import MfaWorkspace from "./MfaWorkspace.jsx";

const POLL_INTERVAL_MS = 900;
const SUB2API_UPLOAD_SETTINGS_KEY = "chatgpt-onboarding.sub2api-upload-settings-v1";
const SUB2API_PROFILES_STORAGE_KEY = "chatgpt-onboarding.sub2api-profiles-v1";
const ACCOUNT_PROXY_STORAGE_KEY = "chatgpt-onboarding.account-proxy-v1";
const BATCH_AUTO_UPLOAD_STORAGE_KEY = "chatgpt-onboarding.batch-auto-upload-sub2api-v1";
const CLIENT_AUTO_UPLOAD_STORAGE_KEY = "chatgpt-onboarding.client-auto-upload-v1";
const THEME_STORAGE_KEY = "chatgpt-onboarding.theme-v1";

function App() {
  const [theme, setTheme] = useState(readThemeSetting);
  const [token, setToken] = useState("");
  const [features, setFeatures] = useState({});
  const [credentialFailure, setCredentialFailure] = useState("");
  const [jobs, setJobs] = useState([]);
  const [activeSection, setActiveSection] = useState("auth");
  const [authFilter, setAuthFilter] = useState("all");
  const [loadedAuthFilter, setLoadedAuthFilter] = useState("all");
  const [mfaSummaryBadge, setMfaSummaryBadge] = useState({
    total: 0,
    active: 0,
    queued: 0,
    completed: 0,
    failed: 0,
    resetDone: 0,
    loggedOutAll: 0,
    attention: 0,
  });
  const [mfaDockOpen, setMfaDockOpen] = useState(false);
  const [quickSearch, setQuickSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [serverAuthFilterCounts, setServerAuthFilterCounts] = useState(null);
  const [email, setEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loginTotpSecret, setLoginTotpSecret] = useState("");
  const [loginMailApiUrl, setLoginMailApiUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [batchAutoUpload, setBatchAutoUpload] = useState(readBatchAutoUploadSetting);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState("");
  const [emailFilter, setEmailFilter] = useState([]);
  const [error, setError] = useState("");
  const [toasts, setToasts] = useState([]);
  const [expandedJobId, setExpandedJobId] = useState(null);
  const [selectedJobIds, setSelectedJobIds] = useState(() => new Set());
  const [jobSelectionIndex, setJobSelectionIndex] = useState([]);
  const [batchAction, setBatchAction] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20, total: 0, totalPages: 1 });
  const [stats, setStats] = useState({ active: 0, queued: 0, completed: 0 });
  const [sub2apiProfileStore, setSub2apiProfileStore] = useState(readSub2ApiProfileStore);
  const [sub2apiProfilesDraft, setSub2apiProfilesDraft] = useState([]);
  const [sub2apiDraftProfileId, setSub2apiDraftProfileId] = useState("");
  const [sub2apiOptionsByProfile, setSub2apiOptionsByProfile] = useState({});
  const [sub2apiProxySearch, setSub2apiProxySearch] = useState("");
  const [sub2apiSettingsOpen, setSub2apiSettingsOpen] = useState(false);
  const [sub2apiSettingsError, setSub2apiSettingsError] = useState("");
  const [sub2apiSettingsSaving, setSub2apiSettingsSaving] = useState(false);
  const [sub2apiMonitorChecking, setSub2apiMonitorChecking] = useState(false);
  const sub2apiOptionsSeqRef = useRef({});
  const [sub2apiMonitorStatus, setSub2apiMonitorStatus] = useState({
    configured: false,
    enabled: false,
    poolCount: 0,
    pools: [],
    running: false,
    lastCheckAt: null,
    nextCheckAt: null,
    lastError: null,
    lastResult: null,
    intervalMinutes: 5,
  });

  const sub2apiProfiles = sub2apiProfileStore.profiles;
  const activeSub2ApiProfile = useMemo(
    () => sub2apiProfiles.find((item) => item.id === sub2apiProfileStore.activeId) || sub2apiProfiles[0],
    [sub2apiProfiles, sub2apiProfileStore.activeId],
  );
  const sub2apiSettings = activeSub2ApiProfile;
  const sub2apiSettingsDraft = useMemo(
    () => sub2apiProfilesDraft.find((item) => item.id === sub2apiDraftProfileId)
      || sub2apiProfilesDraft[0]
      || activeSub2ApiProfile,
    [sub2apiProfilesDraft, sub2apiDraftProfileId, activeSub2ApiProfile],
  );
  const currentDraftEndpointKey = sub2ApiEndpointKey(sub2apiSettingsDraft);
  const rawDraftRemote = sub2apiOptionsByProfile[sub2apiSettingsDraft?.id] || null;
  const isDraftRemoteStale = Boolean(
    rawDraftRemote?.loaded
    && rawDraftRemote.fetchedKey
    && currentDraftEndpointKey
    && rawDraftRemote.fetchedKey !== currentDraftEndpointKey,
  );
  const sub2apiGroups = !isDraftRemoteStale && Array.isArray(rawDraftRemote?.groups) ? rawDraftRemote.groups : [];
  const sub2apiProxies = !isDraftRemoteStale && Array.isArray(rawDraftRemote?.proxies) ? rawDraftRemote.proxies : [];
  const sub2apiGroupsLoading = Boolean(rawDraftRemote?.loading);
  const currentDraftRemoteError = !isDraftRemoteStale ? (rawDraftRemote?.error || "") : "";
  const currentDraftRemoteWarning = !isDraftRemoteStale ? (rawDraftRemote?.warning || "") : "";
  const [accountProxyUrl, setAccountProxyUrl] = useState(() => readLocalTextSetting(ACCOUNT_PROXY_STORAGE_KEY));
  const [clientAutoUploadMap, setClientAutoUploadMap] = useState(readClientAutoUploadMap);
  const clientUploadingRef = useRef(new Set());
  const searchInputRef = useRef(null);

  const pushToast = useCallback((text, kind = "success") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((current) => [...current.slice(-3), { id, text, kind }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writeLocalTextSetting(THEME_STORAGE_KEY, theme);
  }, [theme]);

  useEffect(() => {
    writeLocalJson(SUB2API_PROFILES_STORAGE_KEY, sub2apiProfileStore);
    const active = sub2apiProfileStore.profiles.find((item) => item.id === sub2apiProfileStore.activeId)
      || sub2apiProfileStore.profiles[0];
    if (active) writeLocalJson(SUB2API_UPLOAD_SETTINGS_KEY, active);
  }, [sub2apiProfileStore]);
  useEffect(() => writeLocalTextSetting(ACCOUNT_PROXY_STORAGE_KEY, accountProxyUrl.trim()), [accountProxyUrl]);
  useEffect(() => writeLocalJson(BATCH_AUTO_UPLOAD_STORAGE_KEY, batchAutoUpload), [batchAutoUpload]);
  useEffect(() => writeSessionJson(CLIENT_AUTO_UPLOAD_STORAGE_KEY, clientAutoUploadMap), [clientAutoUploadMap]);

  useEffect(() => {
    if (!batchOpen && !sub2apiSettingsOpen && !filterOpen) return undefined;
    return acquireModalScrollLock();
  }, [batchOpen, filterOpen, sub2apiSettingsOpen]);

  // Global keyboard shortcuts: Esc closes topmost modal; "/" focuses quick search
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        if (sub2apiSettingsOpen && !sub2apiSettingsSaving) {
          setSub2apiSettingsOpen(false);
          return;
        }
        if (batchOpen && !batchBusy) {
          setBatchOpen(false);
          return;
        }
        if (filterOpen) {
          setFilterOpen(false);
          return;
        }
        if (selectedJobIds.size > 0 && activeSection === "auth") {
          setSelectedJobIds(new Set());
        }
        return;
      }
      if (
        event.key === "/"
        && activeSection === "auth"
        && !event.metaKey
        && !event.ctrlKey
        && !event.altKey
        && !batchOpen
        && !sub2apiSettingsOpen
        && !filterOpen
      ) {
        const tag = String(event.target?.tagName || "").toLowerCase();
        if (["input", "textarea", "select"].includes(tag)) return;
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeSection, batchBusy, batchOpen, filterOpen, selectedJobIds.size, sub2apiSettingsOpen, sub2apiSettingsSaving]);

  useEffect(() => {
    let stopped = false;
    fetch("/api/bootstrap")
      .then(readResponse)
      .then((data) => {
        if (!stopped) {
          setToken(data.token);
          setFeatures(data.features || {});
        }
      })
      .catch((requestError) => setError(requestError.message));
    return () => {
      stopped = true;
    };
  }, []);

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
  }, [authFilter, debouncedSearch]);

  useEffect(() => {
    if (!token) return undefined;
    let stopped = false;
    let timer;
    const poll = async () => {
      try {
        const params = new URLSearchParams({ page: String(page) });
        if (authFilter && authFilter !== "all") params.set("statusFilter", authFilter);
        if (debouncedSearch) params.set("search", debouncedSearch);
        const data = emailFilter.length
          ? await apiFetch(token, "/api/jobs/query", {
              method: "POST",
              body: JSON.stringify({
                page,
                emails: emailFilter,
                statusFilter: authFilter,
                search: debouncedSearch,
              }),
            })
          : await apiFetch(token, `/api/jobs?${params.toString()}`);
        if (!stopped) {
          setJobs(data.jobs);
          setJobSelectionIndex(data.selection || data.jobs);
          setServerAuthFilterCounts(data.filterCounts || null);
          setLoadedAuthFilter(data.filter?.statusFilter || authFilter);
          setPagination(data.pagination || { page, pageSize: 20, total: data.jobs.length, totalPages: 1 });
          setStats(data.stats || { active: 0, queued: 0, completed: 0, failed: 0, deletableFailed: 0 });
          if (data.pagination?.page && data.pagination.page !== page) setPage(data.pagination.page);
          setError("");
        }
      } catch (requestError) {
        if (!stopped) setError(requestError.message);
      } finally {
        if (!stopped) timer = window.setTimeout(poll, POLL_INTERVAL_MS);
      }
    };
    poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [token, page, emailFilter, authFilter, debouncedSearch]);

  useEffect(() => {
    if (!token || !features.sub2apiMonitor) return undefined;
    let stopped = false;
    const load = async () => {
      try {
        const data = await apiFetch(token, "/api/sub2api/monitor");
        if (!stopped) {
          setSub2apiMonitorStatus(data);
          setSub2apiProfileStore((current) => {
            if (Array.isArray(data.pools)) {
              const monitoredIds = new Set(data.pools.map((pool) => String(pool.id)));
              const changed = current.profiles.some((profile) => Boolean(profile.monitorEnabled) !== monitoredIds.has(profile.id));
              if (!changed) return current;
              return {
                ...current,
                profiles: current.profiles.map((profile) => ({
                  ...profile,
                  monitorEnabled: monitoredIds.has(profile.id),
                })),
              };
            }
            const nextEnabled = Boolean(data.enabled);
            const activeTarget = current.profiles.find((profile) => profile.id === current.activeId) || current.profiles[0];
            if (!activeTarget || Boolean(activeTarget.monitorEnabled) === nextEnabled) return current;
            return {
              ...current,
              profiles: current.profiles.map((profile) => (
                profile.id === activeTarget.id
                  ? { ...profile, monitorEnabled: nextEnabled }
                  : profile
              )),
            };
          });
        }
      } catch {}
    };
    void load();
    const timer = window.setInterval(load, 5_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [token, features.sub2apiMonitor]);

  const sub2apiConfigured = Boolean(sub2apiSettings.baseUrl.trim() && sub2apiSettings.adminApiKey.trim());

  const queueClientAutoUpload = useCallback((targets, source = "relogin") => {
    if (!sub2apiConfigured) return;
    if (source === "batch" && features.sub2apiAutoUpload) return;
    if (source === "relogin" && features.sub2apiReloginAutoUpload) return;
    const list = (Array.isArray(targets) ? targets : [targets]).filter((item) => item?.id);
    if (!list.length) return;
    const now = Date.now();
    setClientAutoUploadMap((current) => {
      const next = { ...current };
      list.forEach((item) => {
        next[item.id] = {
          status: "pending",
          source,
          startedAt: now,
          prevCompletedAt: item.completedAt || null,
          seenNotCompleted: source === "batch" || (item.status && item.status !== "completed"),
        };
      });
      return next;
    });
  }, [features.sub2apiAutoUpload, features.sub2apiReloginAutoUpload, sub2apiConfigured]);

  // Fallback client-side auto-upload when the running console-server has not yet restarted
  // with native backend support. Once restarted, backend handles it natively and this stays inactive.
  useEffect(() => {
    if (!token || !sub2apiConfigured) return;
    const jobsById = new Map(jobs.map((job) => [job.id, job]));

    const toMarkRunning = [];
    const readyEntries = [];

    jobSelectionIndex.forEach((entry) => {
      const local = clientAutoUploadMap[entry.id];
      if (!local || local.status !== "pending") return;
      const source = local.source || "batch";
      const backendHandles = source === "relogin"
        ? Boolean(features.sub2apiReloginAutoUpload)
        : Boolean(features.sub2apiAutoUpload);
      if (backendHandles) return;

      if (entry.status !== "completed") {
        if (!local.seenNotCompleted) toMarkRunning.push(entry.id);
        return;
      }
      if (!entry.canDownload || clientUploadingRef.current.has(entry.id)) return;

      const fullJob = jobsById.get(entry.id);
      const completedAfterStart = Boolean(
        fullJob?.completedAt
        && fullJob.completedAt !== local.prevCompletedAt
        && new Date(fullJob.completedAt).getTime() >= (local.startedAt || 0) - 2_000,
      );
      if (local.seenNotCompleted || completedAfterStart) {
        readyEntries.push({ entry, source });
      }
    });

    if (toMarkRunning.length) {
      setClientAutoUploadMap((current) => {
        const next = { ...current };
        toMarkRunning.forEach((id) => {
          if (next[id]?.status === "pending") {
            next[id] = { ...next[id], seenNotCompleted: true };
          }
        });
        return next;
      });
    }

    if (!readyEntries.length) return;

    readyEntries.forEach(({ entry, source }) => {
      clientUploadingRef.current.add(entry.id);
      setClientAutoUploadMap((current) => ({
        ...current,
        [entry.id]: { ...current[entry.id], status: "uploading", source },
      }));
      void apiFetch(token, "/api/sub2api/upload", {
        method: "POST",
        body: JSON.stringify({ ids: [entry.id], config: sub2apiSettings }),
      })
        .then((data) => {
          const result = data.result || {};
          if (Number(data.failed || 0) > 0 && Number(data.uploaded || 0) === 0) {
            throw new Error(sub2ApiUploadError(result) || "Sub2API 返回上传失败");
          }
          setClientAutoUploadMap((current) => ({
            ...current,
            [entry.id]: { status: "uploaded", source, uploadedAt: new Date().toISOString() },
          }));
          pushToast(`已自动上传到 Sub2API：${entry.email}`);
        })
        .catch((requestError) => {
          const message = String(requestError?.message || requestError);
          setClientAutoUploadMap((current) => ({
            ...current,
            [entry.id]: { status: "failed", source, error: message },
          }));
          pushToast(`自动上传失败（${entry.email}）：${message}`, "error");
        })
        .finally(() => {
          clientUploadingRef.current.delete(entry.id);
        });
    });
  }, [
    clientAutoUploadMap,
    features.sub2apiAutoUpload,
    features.sub2apiReloginAutoUpload,
    jobSelectionIndex,
    jobs,
    pushToast,
    sub2apiConfigured,
    sub2apiSettings,
    token,
  ]);

  const normalizedSearch = quickSearch.trim().toLowerCase();

  const matchesSearch = useCallback((job) => {
    if (!normalizedSearch) return true;
    return job.email.toLowerCase().includes(normalizedSearch) || job.id.toLowerCase().includes(normalizedSearch);
  }, [normalizedSearch]);

  const authSummary = useMemo(() => {
    if (serverAuthFilterCounts) {
      return {
        total: serverAuthFilterCounts.all ?? 0,
        running: serverAuthFilterCounts.running ?? 0,
        attention: serverAuthFilterCounts.attention ?? 0,
        completed: serverAuthFilterCounts.completed ?? 0,
        healthy: serverAuthFilterCounts.healthy ?? 0,
        full: serverAuthFilterCounts.full ?? 0,
        degraded: serverAuthFilterCounts.degraded ?? 0,
        untested: serverAuthFilterCounts.untested ?? 0,
        failed: serverAuthFilterCounts.failed ?? 0,
        deletableFailed: serverAuthFilterCounts.deletableFailed ?? serverAuthFilterCounts.failed ?? 0,
        deletableFree: serverAuthFilterCounts.deletableFree ?? 0,
      };
    }
    return {
      total: jobs.length,
      running: jobs.filter((job) => isRunningStatus(job.status)).length,
      attention: jobs.filter((job) => isAttentionStatus(job.status)).length,
      completed: jobs.filter((job) => job.status === "completed").length,
      healthy: jobs.filter(isHealthyJob).length,
      full: jobs.filter((job) => job.quality === "full").length,
      degraded: jobs.filter((job) => job.quality === "degraded").length,
      untested: jobs.filter((job) => job.quality === "untested").length,
      failed: jobs.filter((job) => (
        ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status)
        || job.autoUploadStatus === "failed"
        || Boolean(job.autoRepairBlocked)
      )).length,
      deletableFailed: jobs.filter((job) => (
        ["failed", "canceled", "reauth_required"].includes(job.status)
        || Boolean(job.autoRepairBlocked)
      )).length,
    };
  }, [jobs, serverAuthFilterCounts]);

  const isAuthFilterSwitching = loadedAuthFilter !== authFilter;
  const effectiveAuthFilter = isAuthFilterSwitching ? loadedAuthFilter : authFilter;

  const authJobs = useMemo(() => {
    return jobs.filter((job) => {
      if (!matchesSearch(job)) return false;
      if (effectiveAuthFilter === "running") return isRunningStatus(job.status);
      if (effectiveAuthFilter === "attention") return isAttentionStatus(job.status);
      if (effectiveAuthFilter === "completed") return job.status === "completed";
      if (effectiveAuthFilter === "healthy") return isHealthyJob(job);
      if (["full", "degraded", "untested"].includes(effectiveAuthFilter)) return job.quality === effectiveAuthFilter;
      if (effectiveAuthFilter === "failed") {
        return ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status)
          || job.autoUploadStatus === "failed"
          || Boolean(job.autoRepairBlocked);
      }
      return true;
    });
  }, [jobs, effectiveAuthFilter, matchesSearch]);

  const visibleJobIds = useMemo(() => authJobs.map((job) => job.id), [authJobs]);

  const selectedJobs = useMemo(
    () => jobSelectionIndex.filter((job) => selectedJobIds.has(job.id)),
    [jobSelectionIndex, selectedJobIds],
  );
  const downloadableSelectedCount = selectedJobs.filter((job) => job.canDownload).length;
  const allVisibleSelected = visibleJobIds.length > 0 && visibleJobIds.every((id) => selectedJobIds.has(id));
  const canDownloadSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && downloadableSelectedCount > 0;
  const canReauthorizeSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && selectedJobs.every((job) => job.canRegenerate || job.canRetry);
  const forceReloginSelectedCount = selectedJobs.filter((job) => job.canForceRelogin).length;
  const canForceReloginSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && forceReloginSelectedCount > 0;
  const canUploadSelected = selectedJobs.length > 0 && downloadableSelectedCount > 0;
  const qualityTargetCount = jobSelectionIndex.filter((job) => job.canCheckQuality).length;
  const qualityCheckingCount = stats.qualityChecking || 0;

  function switchSection(section) {
    if (section === activeSection) return;
    setActiveSection(section);
    setSelectedJobIds(new Set());
    setExpandedJobId(null);
  }

  function selectActiveSub2ApiProfile(profileId, { silent = false } = {}) {
    const target = sub2apiProfiles.find((item) => item.id === profileId);
    if (!target || target.id === activeSub2ApiProfile?.id) return;
    setSub2apiProfileStore((current) => ({ ...current, activeId: target.id }));
    if (!silent) pushToast(`已切换 Sub2API 池子：${target.name}`, "info");
  }

  const defaultModelWhitelist = (features.sub2apiDefaultModels || []).join("\n");

  function updateSub2ApiDraft(updater) {
    setSub2apiProfilesDraft((current) => {
      const targetId = current.some((item) => item.id === sub2apiDraftProfileId)
        ? sub2apiDraftProfileId
        : current[0]?.id;
      return current.map((item) => {
        if (item.id !== targetId) return item;
        return typeof updater === "function" ? updater(item) : { ...item, ...updater };
      });
    });
  }

  function addSub2ApiProfileDraft() {
    const nextProfile = normalizeSub2ApiProfile({
      modelWhitelist: defaultModelWhitelist,
      id: createSub2ApiProfileId(),
      name: nextSub2ApiProfileName(sub2apiProfilesDraft),
    });
    setSub2apiProfilesDraft((current) => [...current, nextProfile]);
    setSub2apiDraftProfileId(nextProfile.id);
    setSub2apiProxySearch("");
    setSub2apiSettingsError("");
  }

  function duplicateSub2ApiProfileDraft() {
    const source = sub2apiSettingsDraft;
    if (!source) return;
    const copy = normalizeSub2ApiProfile({
      ...source,
      id: createSub2ApiProfileId(),
      name: nextSub2ApiProfileName(sub2apiProfilesDraft, `${source.name || "池子"} 副本`),
      monitorEnabled: false,
    });
    setSub2apiProfilesDraft((current) => [...current, copy]);
    setSub2apiDraftProfileId(copy.id);
    setSub2apiOptionsByProfile((current) => (
      current[source.id]?.loaded
        ? { ...current, [copy.id]: { ...current[source.id], loading: false } }
        : current
    ));
    setSub2apiProxySearch("");
    setSub2apiSettingsError("");
  }

  function deleteSub2ApiProfileDraft(targetId) {
    if (sub2apiProfilesDraft.length <= 1) return;
    const index = sub2apiProfilesDraft.findIndex((item) => item.id === targetId);
    const nextList = sub2apiProfilesDraft.filter((item) => item.id !== targetId);
    if (!nextList.length) return;
    const fallback = nextList[Math.max(0, Math.min(index, nextList.length - 1))];
    setSub2apiProfilesDraft(nextList);
    setSub2apiDraftProfileId(fallback.id);
    setSub2apiProxySearch("");
    setSub2apiSettingsError("");
  }

  function openSub2ApiSettings(preferredId = activeSub2ApiProfile?.id) {
    const resolvedPreferred = typeof preferredId === "string" && preferredId ? preferredId : activeSub2ApiProfile?.id;
    const monitoredIds = Array.isArray(sub2apiMonitorStatus.pools)
      ? new Set(sub2apiMonitorStatus.pools.map((pool) => String(pool.id)))
      : null;
    const drafts = sub2apiProfiles.map((profile) => ({
      ...profile,
      modelWhitelist: profile.modelWhitelist || defaultModelWhitelist,
      monitorEnabled: monitoredIds
        ? monitoredIds.has(profile.id)
        : (profile.id === activeSub2ApiProfile?.id ? Boolean(sub2apiMonitorStatus.enabled) : Boolean(profile.monitorEnabled)),
    }));
    setSub2apiProfilesDraft(drafts);
    const initialId = drafts.some((item) => item.id === resolvedPreferred) ? resolvedPreferred : drafts[0]?.id || "default";
    setSub2apiDraftProfileId(initialId);
    setSub2apiProxySearch("");
    setSub2apiSettingsError("");
    setSub2apiSettingsOpen(true);
  }

  const loadSub2ApiOptions = useCallback(async (settings = sub2apiSettingsDraft, { silent = false } = {}) => {
    const target = settings && typeof settings === "object" ? settings : sub2apiSettingsDraft;
    const targetId = target?.id || sub2apiSettingsDraft?.id;
    const baseUrl = String(target?.baseUrl || "").trim();
    const adminApiKey = String(target?.adminApiKey || "").trim();
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl) || !adminApiKey) {
      if (!silent) {
        setSub2apiSettingsError("请先填写 http:// 或 https:// 开头的 Sub2API 后端地址和管理员 API Key");
      }
      return;
    }
    const endpointKey = sub2ApiEndpointKey({ baseUrl, adminApiKey });
    const nextSeq = (sub2apiOptionsSeqRef.current[targetId] || 0) + 1;
    if (targetId) sub2apiOptionsSeqRef.current[targetId] = nextSeq;
    if (!silent) setSub2apiSettingsError("");
    if (targetId) {
      setSub2apiOptionsByProfile((current) => ({
        ...current,
        [targetId]: {
          ...(current[targetId] || { groups: [], proxies: [] }),
          loading: true,
          error: "",
          warning: "",
        },
      }));
    }
    try {
      const data = await apiFetch(token, "/api/sub2api/options", {
        method: "POST",
        body: JSON.stringify({ config: { baseUrl, adminApiKey } }),
      });
      if (targetId && sub2apiOptionsSeqRef.current[targetId] !== nextSeq) return;
      const groups = Array.isArray(data.groups) ? data.groups : [];
      const proxies = Array.isArray(data.proxies) ? data.proxies : [];
      const warning = Array.isArray(data.warnings) ? data.warnings.filter(Boolean).join("；") : "";
      if (targetId) {
        setSub2apiOptionsByProfile((current) => ({
          ...current,
          [targetId]: {
            groups,
            proxies,
            loaded: true,
            loading: false,
            error: "",
            warning,
            fetchedKey: endpointKey,
          },
        }));
      }
      if (!silent) {
        if (groups.length === 0 && !warning) {
          pushToast(`「${target?.name || "当前池子"}」连接成功，但未查到可用分组（已拉取 ${proxies.length} 个代理）`, "info");
        } else {
          pushToast(`「${target?.name || "当前池子"}」已拉取 ${groups.length} 个分组与 ${proxies.length} 个代理`, "info");
        }
      }
    } catch (requestError) {
      if (targetId && sub2apiOptionsSeqRef.current[targetId] !== nextSeq) return;
      const message = String(requestError?.message || requestError || "拉取配置失败");
      if (targetId) {
        setSub2apiOptionsByProfile((current) => ({
          ...current,
          [targetId]: {
            groups: [],
            proxies: [],
            loaded: true,
            loading: false,
            error: message,
            warning: "",
            fetchedKey: endpointKey,
          },
        }));
      }
      if (!silent) setSub2apiSettingsError(message);
    }
  }, [pushToast, sub2apiSettingsDraft, token]);

  useEffect(() => {
    if (!sub2apiSettingsOpen || !token || !sub2apiSettingsDraft?.id) return;
    const baseUrl = String(sub2apiSettingsDraft.baseUrl || "").trim();
    const adminApiKey = String(sub2apiSettingsDraft.adminApiKey || "").trim();
    if (!/^https?:\/\/[^/\s]+/i.test(baseUrl) || adminApiKey.length < 4) return;
    const existing = sub2apiOptionsByProfile[sub2apiSettingsDraft.id];
    if (existing?.loaded || existing?.loading) return;
    void loadSub2ApiOptions(sub2apiSettingsDraft, { silent: true });
  }, [sub2apiSettingsOpen, token, sub2apiSettingsDraft, sub2apiOptionsByProfile, loadSub2ApiOptions]);

  async function saveSub2ApiSettings(event) {
    event.preventDefault();
    const list = sub2apiProfilesDraft.length ? sub2apiProfilesDraft : [sub2apiSettingsDraft];
    const normalizedProfiles = [];
    for (let i = 0; i < list.length; i += 1) {
      const raw = list[i];
      const name = String(raw.name || "").trim() || `池子 ${i + 1}`;
      const baseUrl = String(raw.baseUrl || "").trim();
      const adminApiKey = String(raw.adminApiKey || "").trim();
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
        setSub2apiDraftProfileId(raw.id);
        setSub2apiSettingsError(`池子「${name}」：请输入 http:// 或 https:// 开头的 Sub2API 后端地址`);
        return;
      }
      if (!adminApiKey) {
        setSub2apiDraftProfileId(raw.id);
        setSub2apiSettingsError(`池子「${name}」：请输入 Sub2API 管理员 API Key`);
        return;
      }
      normalizedProfiles.push(normalizeSub2ApiProfile({
        ...raw,
        name,
        baseUrl: baseUrl.replace(/\/+$/, ""),
        adminApiKey,
        // 与默认列表相同时存为空值，以后默认列表更新会自动跟随。
        modelWhitelist: String(raw.modelWhitelist || "").trim() === defaultModelWhitelist ? "" : raw.modelWhitelist,
      }, i));
    }
    const nextActiveProfile = normalizedProfiles.find((item) => item.id === sub2apiSettingsDraft?.id)
      || normalizedProfiles[0];
    setSub2apiSettingsSaving(true);
    try {
      const monitorPayload = features.sub2apiMultiPool
        ? {
            profiles: normalizedProfiles.map((profile) => ({
              id: profile.id,
              name: profile.name,
              enabled: Boolean(profile.monitorEnabled),
              config: profile,
            })),
            config: nextActiveProfile,
          }
        : {
            enabled: Boolean(nextActiveProfile.monitorEnabled),
            config: nextActiveProfile,
          };
      const monitor = await apiFetch(token, "/api/sub2api/monitor", {
        method: "POST",
        body: JSON.stringify(monitorPayload),
      });
      setSub2apiProfileStore({ activeId: nextActiveProfile.id, profiles: normalizedProfiles });
      setSub2apiMonitorStatus(monitor);
      setSub2apiSettingsOpen(false);
      setSub2apiSettingsError("");
      pushToast(
        normalizedProfiles.length > 1
          ? `Sub2API 配置已保存（共 ${normalizedProfiles.length} 个池子，当前使用：${nextActiveProfile.name}）`
          : "Sub2API 配置已保存",
      );
    } catch (requestError) {
      setSub2apiSettingsError(requestError.message);
    } finally {
      setSub2apiSettingsSaving(false);
    }
  }

  async function checkSub2ApiMonitorNow() {
    if (!sub2apiMonitorStatus.enabled || sub2apiMonitorChecking) return;
    setSub2apiMonitorChecking(true);
    setSub2apiSettingsError("");
    try {
      const data = await apiFetch(token, "/api/sub2api/monitor/check", { method: "POST" });
      setSub2apiMonitorStatus(data);
      pushToast(formatMonitorResult(data.result), "info");
      setError("");
    } catch (requestError) {
      if (sub2apiSettingsOpen) setSub2apiSettingsError(requestError.message);
      else setError(requestError.message);
    } finally {
      setSub2apiMonitorChecking(false);
    }
  }

  function setSub2ApiGroupChecked(groupId, checked) {
    updateSub2ApiDraft((current) => {
      const selected = new Set(current.groupIds);
      if (checked) selected.add(String(groupId));
      else selected.delete(String(groupId));
      return { ...current, groupIds: [...selected] };
    });
  }

  function setSub2ApiProxyChecked(proxyId, checked) {
    updateSub2ApiDraft((current) => {
      const id = String(proxyId);
      const next = checked
        ? [...current.proxyIds.filter((item) => item !== id), id]
        : current.proxyIds.filter((item) => item !== id);
      return { ...current, proxyIds: next, proxyId: next[0] || "" };
    });
  }

  async function uploadSelected(ids) {
    if (!sub2apiConfigured) {
      openSub2ApiSettings();
      pushToast("请先配置 Sub2API 后端地址与管理员 API Key", "info");
      return;
    }
    if (batchAction) return;
    setBatchAction("upload");
    try {
      const data = await apiFetch(token, "/api/sub2api/upload", {
        method: "POST",
        body: JSON.stringify({ ids, config: sub2apiSettings }),
      });
      const result = data.result || {};
      const uploaded = Number(data.uploaded || 0);
      const updated = Number(data.updated || 0);
      const failed = Number(data.failed || 0);
      const failureReason = failed ? sub2ApiUploadError(result) : "";
      const parts = [];
      if (uploaded || !data.skippedFree) {
        parts.push(`已上传 ${uploaded} 条${updated ? `（新建 ${uploaded - updated}，更新已有 ${updated}）` : ""}`);
      }
      if (failed) parts.push(`失败 ${failed} 条${failureReason ? `（${failureReason}）` : ""}`);
      if (data.skippedFree) {
        parts.push(`跳过 ${data.skippedFree} 条 free 账号`);
      }
      if (data.skipped) parts.push(`跳过未完成 ${data.skipped} 条`);
      const poolPrefix = sub2apiProfiles.length > 1 ? `「${activeSub2ApiProfile.name}」` : "";
      pushToast(`${poolPrefix}${parts.join("，")}`, failed ? "error" : data.skippedFree && !uploaded ? "info" : "success");
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  useEffect(() => {
    const valid = new Set(jobSelectionIndex.map((job) => job.id));
    setSelectedJobIds((current) => {
      const next = new Set([...current].filter((id) => valid.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [jobSelectionIndex]);

  useEffect(() => {
    setExpandedJobId(null);
  }, [page]);

  async function createJob(event) {
    event.preventDefault();
    if (!email.trim() || busy) return;
    setBusy(true);
    try {
      const payload = {
        email: email.trim(),
        proxyUrl: accountProxyUrl.trim(),
        autoUploadSub2Api: Boolean(batchAutoUpload && sub2apiConfigured),
        sub2apiConfig: sub2apiConfigured ? sub2apiSettings : null,
      };
      if (loginPassword.trim()) payload.password = loginPassword;
      if (loginTotpSecret.trim()) payload.totpSecret = loginTotpSecret.trim();
      if (loginMailApiUrl.trim()) payload.mailApiUrl = loginMailApiUrl.trim();
      const data = await apiFetch(token, "/api/jobs", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs([data.job], current).slice(0, 20));
      setEmail("");
      setLoginPassword("");
      setLoginTotpSecret("");
      setLoginMailApiUrl("");
      setError("");
      pushToast(data.created ? `已创建任务：${data.job.email}` : `已更新账号凭据：${data.job.email}`);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function createBatch(event) {
    event.preventDefault();
    if (!batchText.trim() || batchBusy) return;
    setBatchBusy(true);
    const existingIdsBeforeBatch = new Set(jobSelectionIndex.map((item) => item.id));
    try {
      const data = await apiFetch(token, "/api/jobs/batch", {
        method: "POST",
        body: JSON.stringify({
          text: batchText,
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: batchAutoUpload,
          sub2apiConfig: sub2apiConfigured ? sub2apiSettings : null,
        }),
      });
      setPage(1);
      if (page === 1) setJobs((current) => mergeJobs(data.jobs, current).slice(0, 20));
      if (batchAutoUpload) {
        const newJobs = (data.jobs || []).filter((item) => !existingIdsBeforeBatch.has(item.id));
        queueClientAutoUpload(newJobs, "batch");
      }
      if (batchAutoUpload && data.created > 0) {
        const proxyHint = data.proxyPoolRefreshed
          ? `，已获取最新代理池 ${data.proxyPoolCount} 个${data.proxyPoolLoginEnabled ? "并按序分配登录 IP" : ""}`
          : (data.proxyPoolLoginEnabled ? "，已按序分配代理池 IP 登录" : "");
        pushToast(
          sub2apiConfigured || data.autoUploadConfigured
            ? `已创建 ${data.created} 条新任务${proxyHint}，全部登录完后将批量上传到 Sub2API${data.updated ? `（更新已有 ${data.updated} 条）` : ""}`
            : `已创建 ${data.created} 条新任务（未配置 Sub2API，完成时将跳过自动上传）`,
        );
      } else {
        const proxyHint = data.proxyPoolLoginEnabled ? `（已获取代理池 ${data.proxyPoolCount || ""} 个并按序分配登录 IP）` : "";
        pushToast(`批量处理完成：新建 ${data.created} 条${data.updated ? `，更新 ${data.updated} 条` : ""}${proxyHint}`);
      }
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

  function applyEmailFilter(event) {
    event.preventDefault();
    try {
      const emails = parseEmailFilter(filterText);
      setEmailFilter(emails);
      setSelectedJobIds(new Set());
      setExpandedJobId(null);
      setPage(1);
      setFilterError("");
      setFilterOpen(false);
      pushToast(`已应用 ${emails.length} 个邮箱精确筛选`, "info");
    } catch (filterParseError) {
      setFilterError(filterParseError.message);
    }
  }

  function clearEmailFilter() {
    setEmailFilter([]);
    setFilterText("");
    setSelectedJobIds(new Set());
    setExpandedJobId(null);
    setPage(1);
    setFilterError("");
  }

  function toggleJobSelection(jobId) {
    setSelectedJobIds((current) => {
      const next = new Set(current);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelectedJobIds((current) => {
      const next = new Set(current);
      visibleJobIds.forEach((id) => {
        if (allVisibleSelected) next.delete(id);
        else next.add(id);
      });
      return next;
    });
  }

  async function downloadSelected() {
    if (!canDownloadSelected || batchAction) return;
    setBatchAction("download");
    try {
      const response = await fetch("/api/jobs/download-batch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "批量下载失败");
      await saveDownloadResponse(response, `sub2api-import-oauth-${downloadableSelectedCount}-accounts-${localTimestamp()}.json`);
      pushToast(`已导出 ${downloadableSelectedCount} 条导入文件`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function reauthorizeSelected() {
    if (!canReauthorizeSelected || batchAction) return;
    setBatchAction("reauthorize");
    const targetJobs = selectedJobs.map((item) => jobs.find((job) => job.id === item.id) || item);
    try {
      const data = await apiFetch(token, "/api/jobs/reauthorize-batch", {
        method: "POST",
        body: JSON.stringify({
          ids: [...selectedJobIds],
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: sub2apiConfigured,
          sub2apiConfig: sub2apiConfigured ? sub2apiSettings : null,
        }),
      });
      queueClientAutoUpload(targetJobs, "relogin");
      const proxyHint = data.proxyPoolRefreshed
        ? `，已获取最新代理池 ${data.proxyPoolCount} 个${data.proxyPoolLoginEnabled ? "并按序分配登录 IP" : ""}`
        : "";
      pushToast(`已启动 ${data.started} 个账号重新授权${proxyHint}${sub2apiConfigured ? "，完成后自动上传 Sub2API" : ""}`);
      setSelectedJobIds(new Set());
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function forceReloginSelected() {
    if (!canForceReloginSelected || batchAction) return;
    const skipped = selectedJobIds.size - forceReloginSelectedCount;
    const message = `确定让选中的 ${forceReloginSelectedCount} 个账号跳过刷新令牌，重新登录并授权吗？${skipped ? `另有 ${skipped} 个进行中账号将自动跳过。` : ""}`;
    if (!window.confirm(message)) return;
    setBatchAction("relogin");
    const targetJobs = selectedJobs
      .filter((item) => item.canForceRelogin)
      .map((item) => jobs.find((job) => job.id === item.id) || item);
    try {
      const data = await apiFetch(token, "/api/jobs/relogin-batch", {
        method: "POST",
        body: JSON.stringify({
          ids: [...selectedJobIds],
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: sub2apiConfigured,
          sub2apiConfig: sub2apiConfigured ? sub2apiSettings : null,
        }),
      });
      queueClientAutoUpload(targetJobs, "relogin");
      const proxyHint = data.proxyPoolRefreshed
        ? `，已获取最新代理池 ${data.proxyPoolCount} 个${data.proxyPoolLoginEnabled ? "并按序分配登录 IP" : ""}`
        : "";
      pushToast(`已开始重新登录并授权 ${data.started} 个账号${proxyHint}${sub2apiConfigured ? "，完成后自动上传 Sub2API" : ""}${data.skipped ? `（跳过 ${data.skipped} 个）` : ""}`);
      setSelectedJobIds(new Set());
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  // 传 ids 时只测选中的账号，否则测试当前筛选结果里的全部账号。
  async function checkQuality(ids = null) {
    if (batchAction) return;
    setBatchAction("quality");
    try {
      const data = await apiFetch(token, "/api/jobs/quality-check", {
        method: "POST",
        body: JSON.stringify(ids ? { ids } : {
          emails: emailFilter,
          statusFilter: authFilter,
          search: debouncedSearch,
        }),
      });
      const skipped = [
        data.skippedFree && `free ${data.skippedFree} 个`,
        data.skipped && `未登录完成 ${data.skipped} 个`,
      ].filter(Boolean).join("、");
      pushToast(`已开始测试 ${data.started} 个账号的智商${skipped ? `（跳过 ${skipped}）` : ""}，令牌失效的会重新登录后再测`);
      if (ids) setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function exportSelectedSource() {
    if (!selectedJobIds.size || batchAction) return;
    setBatchAction("source");
    try {
      const response = await fetch("/api/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "原始信息导出失败");
      await saveDownloadResponse(response, `chatgpt-account-source-${selectedJobIds.size}-accounts-${localTimestamp()}.txt`);
      pushToast(`已导出 ${selectedJobIds.size} 条账号原始凭据`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function deleteSelected() {
    if (!selectedJobIds.size || batchAction) return;
    if (!window.confirm(`确定删除选中的 ${selectedJobIds.size} 条任务吗？对应的本地授权文件也会被删除。`)) return;
    setBatchAction("delete");
    try {
      const data = await apiFetch(token, "/api/jobs/delete-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      const count = selectedJobIds.size;
      setJobs((current) => current.filter((job) => !selectedJobIds.has(job.id)));
      setSelectedJobIds(new Set());
      pushToast(`已删除 ${count} 条任务`, "info");
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  function deleteAllFailedJobs() {
    return deleteAllJobs(
      "delete-failed",
      authSummary.deletableFailed,
      "失败/无法登录的授权任务",
      "对应的本地记录也会被清理（不会删除进行中或已完成账号）。",
    );
  }

  function deleteAllFreeJobs() {
    return deleteAllJobs(
      "delete-free",
      authSummary.deletableFree,
      " free 账号",
      "本地保存的密码、2FA 密钥和授权文件会一起删除，无法恢复。正在登录的账号和 Sub2API 里的账号不受影响。",
    );
  }

  async function deleteAllJobs(action, count, label, consequence) {
    if (!count || batchAction) return;
    const scopeHint = emailFilter.length || debouncedSearch ? "当前筛选范围内的全部" : "全部";
    if (!window.confirm(`确定一键删除${scopeHint} ${count} 个${label}吗？${consequence}`)) return;
    setBatchAction(action);
    try {
      const payload = {};
      if (emailFilter.length) payload.emails = emailFilter;
      if (debouncedSearch) payload.search = debouncedSearch;
      const data = await apiFetch(token, `/api/jobs/${action}`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const removed = new Set(data.ids || []);
      if (removed.size > 0) {
        setJobs((current) => current.filter((job) => !removed.has(job.id)));
        setSelectedJobIds((current) => {
          const next = new Set([...current].filter((id) => !removed.has(id)));
          return next.size === current.size ? current : next;
        });
      }
      pushToast(`已一键删除 ${data.deleted || 0} 个${label}`, "info");
      setError("");
      setCredentialFailure(credentialFailureText(data));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function cancelAllRunningJobs() {
    const runningCount = (stats.active || 0) + (stats.queued || 0);
    if (!runningCount || batchAction) return;
    if (!window.confirm(`确定停止全部 ${runningCount} 条进行中和排队任务吗？`)) return;
    setBatchAction("cancel-all");
    try {
      await apiFetch(token, "/api/jobs/cancel-all", { method: "POST" });
      setSelectedJobIds(new Set());
      pushToast(`已停止 ${runningCount} 条运行中任务`, "info");
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  return (
    <main className="app-shell">
      <div className="ambient-backdrop" aria-hidden="true" />

      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-block">
            <div className="brand-mark">
              <Zap size={19} strokeWidth={2.4} />
            </div>
            <div>
              <div className="brand-title-row">
                <h1>toSub2 控制台</h1>
                <span className={`live-pill ${token ? "online" : ""}`}>
                  <i className="live-dot" />
                  {token ? "ONLINE" : "CONNECTING"}
                </span>
              </div>
              <p>协议登录 · 自动入池 Sub2API · MFA 安全修改</p>
            </div>
          </div>

          <div className="topbar-right">
            {activeSection === "auth" ? (
              <div className="summary" aria-label="授权任务统计">
                <span className={`summary-pill ${stats.active > 0 ? "is-pulsing" : ""}`}>
                  <i className="status-dot active" />进行中 <strong>{stats.active}</strong>
                </span>
                <span className="summary-pill">
                  <i className="status-dot queued" />排队 <strong>{stats.queued || 0}</strong>
                </span>
                <span className="summary-pill">
                  <i className="status-dot complete" />已完成 <strong>{stats.completed}</strong>
                </span>
              </div>
            ) : (
              <div className="summary" aria-label="MFA 任务统计">
                <span className={`summary-pill ${mfaSummaryBadge.active > 0 ? "is-pulsing" : ""}`}>
                  <i className="status-dot active" />进行中 <strong>{mfaSummaryBadge.active}</strong>
                </span>
                <span className="summary-pill">
                  <i className="status-dot queued" />排队 <strong>{mfaSummaryBadge.queued || 0}</strong>
                </span>
                <span className="summary-pill">
                  <i className="status-dot complete" />已重设 <strong>{mfaSummaryBadge.resetDone || 0}</strong>
                </span>
              </div>
            )}
            <button
              type="button"
              className="theme-toggle-btn"
              onClick={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "切换为明亮模式" : "切换为暗夜科技模式"}
              aria-label="切换明暗主题"
            >
              {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
        </div>
      </header>

      <section className={`workspace ${(activeSection === "auth" ? selectedJobIds.size > 0 : mfaDockOpen) ? "has-dock" : ""}`}>
        {/* 2-Part Animated Workbench Switcher (pinned at top so tabs never jump) */}
        <nav className="workbench-switcher" data-active={activeSection} role="tablist" aria-label="工作台功能分区">
          <div className="workbench-slider" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === "auth"}
            className={`workbench-tab ${activeSection === "auth" ? "active" : ""}`}
            onClick={() => switchSection("auth")}
          >
            <div className="workbench-tab-icon"><LogIn size={19} /></div>
            <div className="workbench-tab-body">
              <div className="workbench-tab-title">
                <span className="tab-index">01</span>
                <strong>账号授权</strong>
                <span className="workbench-tab-badge">
                  {(pagination.totalAll ?? authSummary.total) ? `${pagination.totalAll ?? authSummary.total} 账号` : "就绪"}
                </span>
                {authSummary.attention > 0 && (
                  <span className="workbench-tab-badge attention">待输入 {authSummary.attention}</span>
                )}
              </div>
              <p>批量导入登录、实时协议进度、导出 OAuth 与 Sub2API 自动上传</p>
            </div>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSection === "mfa"}
            className={`workbench-tab ${activeSection === "mfa" ? "active" : ""}`}
            onClick={() => switchSection("mfa")}
          >
            <div className="workbench-tab-icon mfa"><ShieldCheck size={19} /></div>
            <div className="workbench-tab-body">
              <div className="workbench-tab-title">
                <span className="tab-index">02</span>
                <strong>MFA 与密码修改</strong>
                {mfaSummaryBadge.attention > 0 ? (
                  <span className="workbench-tab-badge attention">待输入 {mfaSummaryBadge.attention}</span>
                ) : (
                  <span className="workbench-tab-badge">
                    {mfaSummaryBadge.total ? `${mfaSummaryBadge.total} 账号 · 已重设 ${mfaSummaryBadge.resetDone}` : "独立数据"}
                  </span>
                )}
              </div>
              <p>独立安全控制台（数据不互通）：批量重设 2FA、退出全设备与导出新凭据</p>
            </div>
          </button>
        </nav>

        {/* Environment Config Strip */}
        <div className={`config-strip ${activeSection === "mfa" ? "single-col" : ""}`} aria-label="运行环境配置">
          {activeSection === "auth" && (
            <div className="config-card sub2api-card" aria-label="Sub2API 配置与号池监控">
              <div className="config-card-main">
                <div className="provider-heading">
                  <span className="provider-icon-chip cyan"><Send size={13} /></span>
                  <strong>Sub2API</strong>
                </div>
                {sub2apiProfiles.length > 1 ? (
                  <select
                    className="sub2api-pool-switcher"
                    value={activeSub2ApiProfile.id}
                    onChange={(event) => selectActiveSub2ApiProfile(event.target.value)}
                    aria-label="切换当前 Sub2API 池子"
                    title={`当前池子：${activeSub2ApiProfile.name}（共 ${sub2apiProfiles.length} 个池子）`}
                  >
                    {sub2apiProfiles.map((profile) => {
                      const ready = Boolean(profile.baseUrl.trim() && profile.adminApiKey.trim());
                      return (
                        <option key={profile.id} value={profile.id}>
                          {profile.name}{ready ? "" : "（待配置）"}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <span className="sub2api-pool-badge" title={`当前池子：${activeSub2ApiProfile.name}`}>
                    {activeSub2ApiProfile.name}
                  </span>
                )}
                <span className="provider-name" title={sub2apiSettings.baseUrl || "未配置后端"}>
                  {sub2apiSettings.baseUrl || "未配置后端地址"}
                </span>
                <span className={`provider-ready ${sub2apiConfigured ? "" : "incomplete"}`}>
                  {sub2apiConfigured ? <Check size={13} /> : <CircleAlert size={13} />}
                  {sub2apiConfigured
                    ? `${sub2apiSettings.groupIds.length ? `${sub2apiSettings.groupIds.length} 个号池` : "默认号池"}${sub2apiSettings.proxyPoolMode === "auto_all" ? " · 动态代理池" : sub2apiSettings.proxyPoolMode === "selected" && sub2apiSettings.proxyIds.length > 1 ? ` · 代理池 ${sub2apiSettings.proxyIds.length} 个` : sub2apiSettings.proxyPoolMode === "selected" && sub2apiSettings.proxyIds.length === 1 ? " · 指定代理" : ""}`
                    : "待配置"}
                </span>
                {features.sub2apiMonitor && (
                  <span className={`provider-ready monitor-ready ${sub2apiMonitorStatus.enabled ? "" : "incomplete"}`}>
                    {sub2apiMonitorStatus.running
                      ? <LoaderCircle className="spin" size={13} />
                      : sub2apiMonitorStatus.enabled ? <Activity size={13} /> : <CircleAlert size={13} />}
                    {sub2apiMonitorStatus.running
                      ? "巡检中"
                      : sub2apiMonitorStatus.enabled
                        ? `监控中${sub2apiMonitorStatus.poolCount > 1 ? ` (${sub2apiMonitorStatus.poolCount} 池)` : ""}${sub2apiMonitorStatus.lastCheckAt ? ` · ${formatRelativeMonitorTime(sub2apiMonitorStatus.lastCheckAt)}` : ""}`
                        : "监控关闭"}
                  </span>
                )}
              </div>
              <div className="config-card-actions">
                {features.sub2apiMonitor && sub2apiMonitorStatus.enabled && (
                  <button
                    type="button"
                    className="icon-button monitor-check-button"
                    onClick={checkSub2ApiMonitorNow}
                    disabled={sub2apiMonitorChecking || sub2apiMonitorStatus.running}
                    title="立即检查 Sub2API 异常账号"
                  >
                    <RefreshCw className={sub2apiMonitorChecking || sub2apiMonitorStatus.running ? "spin" : ""} size={14} />
                  </button>
                )}
                <button type="button" className="secondary-button compact-btn" onClick={() => openSub2ApiSettings()} disabled={!token}>
                  <Settings2 size={14} />{sub2apiProfiles.length > 1 ? `池子 (${sub2apiProfiles.length})` : "池子配置"}
                </button>
              </div>
            </div>
          )}

          <div className="config-card proxy-card" aria-label="代理 IP 配置">
            <div className="config-card-main proxy-card-main">
              <div className="provider-heading">
                <span className="provider-icon-chip indigo"><Globe2 size={13} /></span>
                <strong>代理出口</strong>
              </div>
              <label className="provider-field account-proxy-field" title="支持 http://、https://、socks5:// 和 socks5h://；启用 Sub2API 代理池登录时将优先使用分配到的 Sub2API 代理 IP">
                <input
                  value={accountProxyUrl}
                  onChange={(event) => setAccountProxyUrl(event.target.value)}
                  placeholder={
                    activeSection === "auth" && sub2apiConfigured && sub2apiSettings.proxyPoolMode !== "none" && sub2apiSettings.useProxyPoolForLogin
                      ? "已启用 Sub2API 代理池登录（此处填备用代理）"
                      : "socks5h://用户名:密码@主机:端口"
                  }
                  spellCheck="false"
                  aria-label="代理 IP 地址"
                />
              </label>
              {activeSection === "auth" && sub2apiConfigured && sub2apiSettings.proxyPoolMode !== "none" && sub2apiSettings.useProxyPoolForLogin ? (
                <span className="provider-ready">
                  <Check size={13} />
                  Sub2API 代理池
                </span>
              ) : (
                <span className={`provider-ready ${accountProxyUrl.trim() ? "" : "incomplete"}`}>
                  {accountProxyUrl.trim() ? <Check size={13} /> : <CircleAlert size={13} />}
                  {accountProxyUrl.trim() ? "代理" : "直连"}
                </span>
              )}
            </div>
          </div>
        </div>

        {activeSection === "auth" && error && (
          <div className="global-error" role="alert">
            <CircleAlert size={17} />
            <span>{error}</span>
            <button type="button" onClick={() => setError("")} title="关闭"><X size={15} /></button>
          </div>
        )}
        {activeSection === "auth" && credentialFailure && (
          <div className="global-error" role="alert">
            <CircleAlert size={17} />
            <span>{credentialFailure}</span>
            <button type="button" onClick={() => setCredentialFailure("")} title="关闭"><X size={15} /></button>
          </div>
        )}

        {/* Section 1: 账号授权 (kept mounted to prevent flicker on tab switch) */}
        <section className="workbench-panel" hidden={activeSection !== "auth"} aria-label="账号授权工作区">
            <div className="composer-card">
              <div className="composer-header">
                <div>
                  <h2>快速录入账号</h2>
                  <p>{emailFilter.length
                    ? `精确筛选命中 ${pagination.total} / ${pagination.totalAll ?? pagination.total} 条任务`
                    : (pagination.total ? `当前共管理 ${pagination.total} 条账号任务` : "支持单条录入或粘贴整批账号自动排队登录")}</p>
                </div>
                <div className="composer-header-actions">
                  <button
                    className="primary-button batch-cta-button"
                    type="button"
                    onClick={() => { setBatchError(""); setBatchOpen(true); }}
                    disabled={!token}
                  >
                    <ListPlus size={16} />
                    批量添加账号
                    {batchAutoUpload && sub2apiConfigured && (
                      <span className="cta-chip"><Sparkles size={11} />自动上传</span>
                    )}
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
                    <button className="selection-text-button clear-filter-button" type="button" onClick={clearEmailFilter}>
                      重置筛选
                    </button>
                  )}
                </div>
              </div>

              <form className="add-form" onSubmit={createJob}>
                <div className="add-form-grid">
                  <div className="email-field">
                    <Mail size={15} aria-hidden="true" />
                    <input
                      type="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="输入邮箱地址"
                      autoComplete="email"
                      aria-label="邮箱地址"
                      required
                    />
                  </div>
                  <div className="email-field">
                    <KeyRound size={15} aria-hidden="true" />
                    <input
                      type={showPassword ? "text" : "password"}
                      value={loginPassword}
                      onChange={(event) => setLoginPassword(event.target.value)}
                      placeholder="账号密码（留空走邮箱验证码）"
                      autoComplete="new-password"
                      aria-label="账号密码"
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
                      value={loginTotpSecret}
                      onChange={(event) => setLoginTotpSecret(event.target.value)}
                      placeholder="2FA 密钥（可选）"
                      autoComplete="off"
                      spellCheck="false"
                      aria-label="2FA 密钥"
                    />
                  </div>
                  <div className="email-field">
                    <Link2 size={15} aria-hidden="true" />
                    <input
                      type="url"
                      value={loginMailApiUrl}
                      onChange={(event) => setLoginMailApiUrl(event.target.value)}
                      placeholder="收码地址（可选）"
                      autoComplete="off"
                      spellCheck="false"
                      aria-label="收码地址"
                      title="填写后，需要邮箱验证码时会自动从这个地址获取"
                    />
                  </div>
                  <button className="secondary-button add-submit-button" type="submit" disabled={!token || busy}>
                    {busy ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />}
                    单条添加
                  </button>
                </div>
              </form>
            </div>

            {/* Filter + Instant Search + Quick Select Bar */}
            <div className="table-controls">
              <div className="filter-pills" role="tablist" aria-label="授权状态筛选">
                {[
                  ["all", "全部", authSummary.total],
                  ["running", "进行中", authSummary.running],
                  ["attention", "待输入", authSummary.attention],
                  ["completed", "已完成", authSummary.completed],
                  ["healthy", "正常运行", authSummary.healthy, "已完成、已上传到 Sub2API 且不是 free 的账号"],
                  ["failed", "失败", authSummary.failed],
                  ...(features.qualityCheck ? [
                    ["full", "满血", authSummary.full, "智商测试结果为满血的付费账号"],
                    ["degraded", "降智", authSummary.degraded, "智商测试结果为降智的付费账号，不会自动上传到 Sub2API"],
                    ["untested", "未测", authSummary.untested, "已登录完成、还没有智商测试结果的付费账号"],
                  ] : []),
                ].map(([key, label, count, title]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={authFilter === key}
                    className={`${authFilter === key ? "active" : ""} ${key === "attention" && count > 0 ? "has-attention" : ""} ${["failed", "degraded"].includes(key) && count > 0 ? "has-danger" : ""} ${key === "full" && count > 0 ? "has-full" : ""}`}
                    title={title}
                    onClick={() => setAuthFilter(key)}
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
                    placeholder="搜索全部邮箱或任务 ID"
                    aria-label="快速搜索全部账号"
                  />
                  {quickSearch ? (
                    <button type="button" className="search-clear" onClick={() => setQuickSearch("")} title="清空搜索">
                      <X size={13} />
                    </button>
                  ) : (
                    <kbd className="kbd-hint">/</kbd>
                  )}
                </div>

                {features.qualityCheck && (qualityTargetCount > 0 || qualityCheckingCount > 0) && (
                  <button
                    type="button"
                    className="ghost-chip-btn"
                    onClick={() => checkQuality()}
                    disabled={Boolean(batchAction) || qualityCheckingCount > 0}
                    title="测试当前筛选结果里全部已登录的付费账号，自动跳过 free"
                  >
                    {qualityCheckingCount > 0 ? <LoaderCircle className="spin" size={14} /> : <Gauge size={14} />}
                    {qualityCheckingCount > 0 ? `智商测试中，剩余 ${qualityCheckingCount}` : `一键智商测试 (${qualityTargetCount})`}
                  </button>
                )}
                {features.bulkActions && (jobSelectionIndex.length > authJobs.length || authSummary.deletableFailed > 0 || authSummary.deletableFree > 0 || (features.cancelAll && (stats.active || stats.queued) > 0)) && (
                  <div className="quick-select-group">
                    {jobSelectionIndex.length > authJobs.length && (
                      <button
                        type="button"
                        className="ghost-chip-btn"
                        onClick={() => {
                          setSelectedJobIds(new Set(jobSelectionIndex.map((job) => job.id)));
                          pushToast(`已选中当前筛选的全部 ${jobSelectionIndex.length} 个任务`, "info");
                        }}
                        title="跨分页选中当前筛选结果中的全部任务"
                      >
                        全选筛选 ({jobSelectionIndex.length})
                      </button>
                    )}
                    {authSummary.deletableFailed > 0 && (
                      <button
                        type="button"
                        className="delete-failed-button"
                        onClick={deleteAllFailedJobs}
                        disabled={Boolean(batchAction)}
                        title="一键删除全部失败/无法登录的授权任务"
                      >
                        {batchAction === "delete-failed" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                        清理失败 ({authSummary.deletableFailed})
                      </button>
                    )}
                    {authSummary.deletableFree > 0 && (
                      <button
                        type="button"
                        className="delete-failed-button"
                        onClick={deleteAllFreeJobs}
                        disabled={Boolean(batchAction)}
                        title="一键删除全部 free 账号的本地任务和登录资料"
                      >
                        {batchAction === "delete-free" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                        清理 free ({authSummary.deletableFree})
                      </button>
                    )}
                    {features.cancelAll && (stats.active || stats.queued) > 0 && (
                      <button
                        type="button"
                        className="stop-all-button"
                        onClick={cancelAllRunningJobs}
                        disabled={Boolean(batchAction)}
                      >
                        {batchAction === "cancel-all" ? <LoaderCircle className="spin" size={14} /> : <Ban size={14} />}
                        停止全部
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className={`table-frame auth-table-frame ${isAuthFilterSwitching ? "is-switching" : ""}`}>
              <table className="auth-table">
                <thead>
                  <tr>
                    <th className="select-heading">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleAllVisible}
                        disabled={!features.bulkActions || !visibleJobIds.length}
                        aria-label="选择当前列表全部任务"
                      />
                    </th>
                    <th>账号与方式</th>
                    <th>状态</th>
                    <th>当前进度与交互</th>
                    <th>最近操作</th>
                    <th className="actions-heading">授权操作</th>
                  </tr>
                </thead>
                <tbody>
                  {!authJobs.length && (
                    <EmptyState
                      colSpan={6}
                      filtered={emailFilter.length > 0 || authFilter !== "all" || Boolean(normalizedSearch)}
                      section="auth"
                    />
                  )}
                  {authJobs.map((rawJob) => {
                    const job = mergeClientAutoUploadState(rawJob, clientAutoUploadMap, features);
                    return (
                      <React.Fragment key={job.id}>
                        <AuthJobRow
                          job={job}
                          token={token}
                          expanded={expandedJobId === job.id}
                          onToggleLogs={() => setExpandedJobId((current) => current === job.id ? null : job.id)}
                          onError={setError}
                          onToast={pushToast}
                          selected={selectedJobIds.has(job.id)}
                          onToggleSelected={() => toggleJobSelection(job.id)}
                          selectionSupported={Boolean(features.bulkActions)}
                          onUpload={() => uploadSelected([job.id])}
                          sub2apiUploadAvailable={Boolean(features.sub2apiUpload && sub2apiConfigured)}
                          sub2apiSettings={sub2apiConfigured ? sub2apiSettings : null}
                          onQueueClientAutoUpload={(target) => queueClientAutoUpload(target, "relogin")}
                          forceReloginAvailable={Boolean(features.forceRelogin)}
                          accountProxyUrl={accountProxyUrl}
                        />
                        {expandedJobId === job.id && (
                          <tr className="log-row">
                            <td colSpan="6"><JobLogs token={token} jobId={job.id} onToast={pushToast} /></td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {features.pagination && pagination.totalPages > 1 && (
              <nav className="pagination" aria-label="任务分页">
                <button type="button" className="icon-button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1} title="上一页">
                  <ChevronLeft size={16} />
                </button>
                <span>第 <strong>{pagination.page}</strong> / {pagination.totalPages} 页</span>
                <button type="button" className="icon-button" onClick={() => setPage((current) => Math.min(pagination.totalPages, current + 1))} disabled={page >= pagination.totalPages} title="下一页">
                  <ChevronRight size={16} />
                </button>
              </nav>
            )}

            {features.bulkActions && selectedJobIds.size > 0 && (
              <div className="floating-dock-wrap" role="region" aria-label="批量操作栏">
                <div className="floating-dock">
                  <div className="dock-selection">
                    <span className="dock-count-badge">{selectedJobIds.size}</span>
                    <span className="dock-label">已选 · 可下载 {downloadableSelectedCount}</span>
                    <button type="button" className="dock-clear-btn" onClick={() => setSelectedJobIds(new Set())} title="清除选择 (Esc)">
                      清空
                    </button>
                  </div>

                  <div className="dock-divider" aria-hidden="true" />

                  <div className="dock-actions">
                    <button type="button" className="download-button dock-btn" onClick={downloadSelected} disabled={!canDownloadSelected || Boolean(batchAction)}>
                      {batchAction === "download" ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />}
                      批量下载
                    </button>
                    {features.sub2apiUpload && (
                      <button
                        type="button"
                        className="relogin-button dock-btn"
                        onClick={() => uploadSelected([...selectedJobIds])}
                        disabled={!canUploadSelected || Boolean(batchAction)}
                        title={sub2apiProfiles.length > 1 ? `上传至池子「${activeSub2ApiProfile.name}」` : "上传至 Sub2API"}
                      >
                        {batchAction === "upload" ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}
                        上传 Sub2API
                      </button>
                    )}
                    {features.qualityCheck && (
                      <button
                        type="button"
                        className="secondary-button dock-btn"
                        onClick={() => checkQuality([...selectedJobIds])}
                        disabled={!selectedJobs.some((job) => job.canCheckQuality) || Boolean(batchAction)}
                      >
                        {batchAction === "quality" ? <LoaderCircle className="spin" size={14} /> : <Gauge size={14} />}
                        智商测试
                      </button>
                    )}
                    <button type="button" className="regenerate-button dock-btn" onClick={reauthorizeSelected} disabled={!canReauthorizeSelected || Boolean(batchAction)}>
                      {batchAction === "reauthorize" ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                      重新授权
                    </button>
                    {features.forceRelogin && (
                      <button type="button" className="secondary-button dock-btn" onClick={forceReloginSelected} disabled={!canForceReloginSelected || Boolean(batchAction)}>
                        {batchAction === "relogin" ? <LoaderCircle className="spin" size={14} /> : <LogIn size={14} />}
                        重新登录
                      </button>
                    )}
                    {features.sourceExport && (
                      <button type="button" className="secondary-button dock-btn" onClick={exportSelectedSource} disabled={Boolean(batchAction)}>
                        {batchAction === "source" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                        导出凭据
                      </button>
                    )}
                    <button type="button" className="delete-button dock-btn" onClick={deleteSelected} disabled={Boolean(batchAction)}>
                      {batchAction === "delete" ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                      删除
                    </button>
                  </div>
                </div>
              </div>
            )}
        </section>

        {/* Section 2: 独立 MFA 与密码修改工作区（保持挂载避免切换抖动） */}
        <MfaWorkspace
          active={activeSection === "mfa"}
          token={token}
          features={features}
          accountProxyUrl={accountProxyUrl}
          onToast={pushToast}
          onSummaryChange={setMfaSummaryBadge}
          onDockChange={setMfaDockOpen}
        />
      </section>

      {/* Floating Toast Stack */}
      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast-item ${toast.kind}`}>
              <span className="toast-icon">
                {toast.kind === "error" ? <CircleAlert size={15} /> : toast.kind === "info" ? <Sparkles size={15} /> : <Check size={15} />}
              </span>
              <span className="toast-text">{toast.text}</span>
              <button type="button" onClick={() => dismissToast(toast.id)} title="关闭"><X size={13} /></button>
              <i className="toast-progress" />
            </div>
          ))}
        </div>
      )}

      {/* Batch Add Modal */}
      {batchOpen && createPortal(
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !batchBusy) setBatchOpen(false);
        }}>
          <form className="batch-dialog" onSubmit={createBatch} role="dialog" aria-modal="true" aria-labelledby="batch-title">
            <div className="dialog-header">
              <div>
                <h2 id="batch-title">批量添加账号</h2>
                <span>{countBatchLines(batchText)} 条，超出并发上限自动排队</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setBatchOpen(false)} disabled={batchBusy} title="关闭 (Esc)">
                <X size={17} />
              </button>
            </div>
            <label className="batch-label" htmlFor="batch-input">
              每行一个账号，格式：<code>邮箱----密码----2FA密钥----收码地址</code>。收码地址可不填，填写后会自动获取邮箱验证码；无密码账号仅填邮箱
            </label>
            <textarea
              id="batch-input"
              value={batchText}
              onChange={(event) => setBatchText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && batchText.trim() && !batchBusy) {
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={"name@example.com----账号密码----JBSWY3DPEHPK3PXP----http://mail.example/getcode?id=name@example.com\nname2@example.com----账号密码----JBSWY3DPEHPK3PXP\nname3@example.com----账号密码\nname4@example.com"}
              spellCheck="false"
              autoFocus
            />
            {features.sub2apiUpload !== false && (
              <div className={`batch-auto-upload-box ${sub2apiConfigured ? "ready" : "incomplete"}`}>
                <label className="batch-auto-upload-toggle">
                  <input
                    type="checkbox"
                    checked={batchAutoUpload}
                    onChange={(event) => setBatchAutoUpload(event.target.checked)}
                    disabled={batchBusy}
                  />
                  <span>
                    <strong>新账号全部登录完后自动批量上传到 Sub2API</strong>
                    <small>
                      {sub2apiConfigured
                        ? `目标：${activeSub2ApiProfile.name} · ${sub2apiSettings.baseUrl}（${sub2apiSettings.groupIds.length ? `${sub2apiSettings.groupIds.length} 个号池` : "默认号池"}），仅对本次新建账号生效`
                        : "当前尚未配置 Sub2API，勾选后会在登录完成时自动跳过"}
                    </small>
                  </span>
                </label>
                <div className="batch-auto-upload-actions">
                  {sub2apiProfiles.length > 1 && (
                    <select
                      className="batch-pool-select"
                      value={activeSub2ApiProfile.id}
                      onChange={(event) => selectActiveSub2ApiProfile(event.target.value, { silent: true })}
                      disabled={batchBusy}
                      aria-label="选择目标 Sub2API 池子"
                    >
                      {sub2apiProfiles.map((profile) => {
                        const ready = Boolean(profile.baseUrl.trim() && profile.adminApiKey.trim());
                        return (
                          <option key={profile.id} value={profile.id}>
                            {profile.name}{ready ? "" : "（待配置）"}
                          </option>
                        );
                      })}
                    </select>
                  )}
                  {!sub2apiConfigured && (
                    <button
                      type="button"
                      className="secondary-button compact-btn"
                      onClick={() => openSub2ApiSettings()}
                      disabled={batchBusy}
                    >
                      <Settings2 size={14} />去配置
                    </button>
                  )}
                </div>
              </div>
            )}
            {batchError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{batchError}</div>}
            <div className="dialog-footer">
              <span className="dialog-shortcut-hint">快捷键 ⌘/Ctrl + Enter 提交</span>
              <button type="button" className="cancel-button" onClick={() => setBatchOpen(false)} disabled={batchBusy}>取消</button>
              <button type="submit" className="primary-button" disabled={!batchText.trim() || batchBusy || countBatchLines(batchText) > 500}>
                {batchBusy ? <LoaderCircle className="spin" size={16} /> : <ListPlus size={16} />}
                创建 {countBatchLines(batchText) || ""} 条任务
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {/* Sub2API Settings Modal */}
      {sub2apiSettingsOpen && createPortal(
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !sub2apiSettingsSaving) setSub2apiSettingsOpen(false);
        }}>
          <form className="batch-dialog sub2api-settings-dialog" onSubmit={saveSub2ApiSettings} role="dialog" aria-modal="true" aria-labelledby="sub2api-settings-title">
            <div className="dialog-header">
              <div>
                <h2 id="sub2api-settings-title">Sub2API 多池配置</h2>
                <span>支持多个 Sub2API 服务或号池预设；点击保存后将以当前选中池子作为默认目标</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setSub2apiSettingsOpen(false)} disabled={sub2apiSettingsSaving} title="关闭 (Esc)"><X size={17} /></button>
            </div>
            <div className="sub2api-profiles-bar" aria-label="Sub2API 池子列表">
              <div className="sub2api-profiles-tabs" role="tablist" aria-label="切换编辑中的池子">
                {sub2apiProfilesDraft.map((profile, idx) => {
                  const isSelected = profile.id === sub2apiSettingsDraft.id;
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className={`sub2api-profile-tab ${isSelected ? "active" : ""}`}
                      onClick={() => {
                        setSub2apiDraftProfileId(profile.id);
                        setSub2apiProxySearch("");
                        setSub2apiSettingsError("");
                      }}
                    >
                      {profile.monitorEnabled && <i className="profile-monitor-dot" title="已开启监控" />}
                      <span>{profile.name.trim() || `池子 ${idx + 1}`}</span>
                    </button>
                  );
                })}
              </div>
              <div className="sub2api-profile-actions">
                <button
                  type="button"
                  className="ghost-chip-btn sub2api-profile-btn"
                  onClick={addSub2ApiProfileDraft}
                  disabled={sub2apiSettingsSaving}
                  title="新增空白 Sub2API 池子"
                >
                  <Plus size={13} />新增池子
                </button>
                <button
                  type="button"
                  className="ghost-chip-btn sub2api-profile-btn"
                  onClick={duplicateSub2ApiProfileDraft}
                  disabled={sub2apiSettingsSaving}
                  title="复制当前池子配置（同服务器分不同号池/代理池时非常方便）"
                >
                  <Copy size={13} />复制
                </button>
                {sub2apiProfilesDraft.length > 1 && (
                  <button
                    type="button"
                    className="ghost-chip-btn sub2api-profile-btn danger"
                    onClick={() => deleteSub2ApiProfileDraft(sub2apiSettingsDraft.id)}
                    disabled={sub2apiSettingsSaving}
                    title="删除当前池子"
                  >
                    <Trash2 size={13} />删除
                  </button>
                )}
              </div>
            </div>
            <div className="provider-config-grid sub2api-config-grid">
              <label className="settings-field wide-settings-field">
                <span>池子名称</span>
                <input
                  type="text"
                  value={sub2apiSettingsDraft.name}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, name: event.target.value }))}
                  placeholder="例如：主力池 / 备用池 / 日本节点池"
                  maxLength={40}
                />
              </label>
              <label className="settings-field wide-settings-field">
                <span>Sub2API 后端地址</span>
                <input
                  type="url"
                  value={sub2apiSettingsDraft.baseUrl}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, baseUrl: event.target.value }))}
                  placeholder="例如 http://127.0.0.1:8080"
                  autoComplete="url"
                />
              </label>
              {features.sub2apiMonitor && (
                <label className="settings-field wide-settings-field sub2api-monitor-toggle">
                  <input
                    type="checkbox"
                    checked={Boolean(sub2apiSettingsDraft.monitorEnabled)}
                    onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, monitorEnabled: event.target.checked }))}
                  />
                  <span>
                    <strong>每 5 分钟监控此池子的异常账号</strong>
                    <small>可为多个池子分别开启，后台每 5 分钟自动巡检所有已启用的池子，对报错或 401 冷却的账号重新登录并更新（仅处理无需人工输入的任务）</small>
                  </span>
                </label>
              )}
              <label className="settings-field wide-settings-field">
                <span>管理员 API Key</span>
                <input
                  type="password"
                  value={sub2apiSettingsDraft.adminApiKey}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, adminApiKey: event.target.value }))}
                  placeholder="输入 sub2api 管理员 API Key"
                  autoComplete="off"
                />
              </label>
              <fieldset className="settings-field wide-settings-field sub2api-group-field">
                <div className="sub2api-field-header">
                  <legend>目标分组 / 号池（可多选）</legend>
                  <button
                    type="button"
                    className="ghost-chip-btn sub2api-inline-fetch-btn"
                    onClick={() => loadSub2ApiOptions(sub2apiSettingsDraft)}
                    disabled={sub2apiGroupsLoading || !token}
                    title="从当前池子的 Sub2API 后端拉取最新分组与代理列表"
                  >
                    {sub2apiGroupsLoading ? <LoaderCircle className="spin" size={12} /> : <RotateCcw size={12} />}
                    {sub2apiGroupsLoading ? "拉取中…" : "拉取分组"}
                  </button>
                </div>
                <section className="sub2api-group-picker" aria-label="目标分组">
                  {sub2apiGroupsLoading ? (
                    <div className="sub2api-group-empty">
                      <LoaderCircle className="spin" size={14} /> 正在拉取分组与代理列表…
                    </div>
                  ) : sub2apiGroups.length ? sub2apiGroups.map((group) => {
                    const groupId = String(group.id);
                    return (
                      <label key={group.id} className="sub2api-group-option">
                        <input
                          type="checkbox"
                          checked={sub2apiSettingsDraft.groupIds.includes(groupId)}
                          onChange={(event) => setSub2ApiGroupChecked(groupId, event.target.checked)}
                        />
                        <span>
                          {group.name}
                          {group.platform && String(group.platform).toLowerCase() !== "openai" ? ` [${group.platform}]` : ""}
                        </span>
                        <small>ID: {group.id}</small>
                      </label>
                    );
                  }) : currentDraftRemoteError ? (
                    <div className="sub2api-group-empty is-error">{currentDraftRemoteError}</div>
                  ) : isDraftRemoteStale ? (
                    <div className="sub2api-group-empty">后端地址或 API Key 已修改，请点击上方「拉取分组」重新读取</div>
                  ) : rawDraftRemote?.loaded ? (
                    <div className="sub2api-group-empty">该 Sub2API 暂未返回可用分组，请确认后端已创建分组后点击「拉取分组」</div>
                  ) : (
                    <div className="sub2api-group-empty">填写后端地址与管理员 API Key 后点击「拉取分组」</div>
                  )}
                </section>
                {(() => {
                  const loadedIds = new Set(sub2apiGroups.map((group) => String(group.id)));
                  const orphanIds = sub2apiSettingsDraft.groupIds.filter((id) => !loadedIds.has(String(id)));
                  if (!orphanIds.length) return null;
                  return (
                    <div className="sub2api-saved-group-chips" aria-label="已保存但未在当前列表中的分组 ID">
                      <span>已保存分组 ID：</span>
                      {orphanIds.map((gid) => (
                        <button
                          key={gid}
                          type="button"
                          className="sub2api-saved-chip"
                          onClick={() => setSub2ApiGroupChecked(gid, false)}
                          title="点击移除此分组 ID"
                        >
                          #{gid} <X size={11} />
                        </button>
                      ))}
                    </div>
                  );
                })()}
                {currentDraftRemoteWarning && (
                  <div className="sub2api-inline-warning">{currentDraftRemoteWarning}</div>
                )}
                <section className="sub2api-group-selection" aria-label="号池选择操作">
                  <span>已选 {sub2apiSettingsDraft.groupIds.length} 个</span>
                  <button
                    type="button"
                    onClick={() => updateSub2ApiDraft((current) => ({ ...current, groupIds: sub2apiGroups.map((group) => String(group.id)) }))}
                    disabled={!sub2apiGroups.length || sub2apiGroups.every((group) => sub2apiSettingsDraft.groupIds.includes(String(group.id)))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={() => updateSub2ApiDraft((current) => ({ ...current, groupIds: [] }))}
                    disabled={!sub2apiSettingsDraft.groupIds.length}
                  >
                    清空
                  </button>
                </section>
              </fieldset>
              <fieldset className="settings-field wide-settings-field sub2api-group-field">
                <legend>代理池策略（每账号按顺序分配 1 个）</legend>
                <div className="sub2api-proxy-mode-row" role="radiogroup" aria-label="代理池模式">
                  {[
                    ["auto_all", "每批自动获取最新池", "每批任务开始自动拉取 Sub2API 全部可用代理"],
                    ["selected", "手动勾选指定代理", "仅从下方勾选列表中按顺序轮询"],
                    ["none", "不指定代理", "使用账号原有配置"],
                  ].map(([modeValue, modeTitle, modeDesc]) => (
                    <label
                      key={modeValue}
                      className={`mfa-mode-option ${sub2apiSettingsDraft.proxyPoolMode === modeValue ? "selected" : ""}`}
                    >
                      <input
                        type="radio"
                        name="sub2api-proxy-pool-mode"
                        value={modeValue}
                        checked={sub2apiSettingsDraft.proxyPoolMode === modeValue}
                        onChange={() => updateSub2ApiDraft((current) => ({
                          ...current,
                          proxyPoolMode: modeValue,
                          ...(modeValue === "none"
                            ? { proxyIds: [], proxyId: "", useProxyPoolForLogin: false }
                            : { useProxyPoolForLogin: current.proxyPoolMode === "none" ? true : current.useProxyPoolForLogin }),
                        }))}
                      />
                      <span>
                        <strong>{modeTitle}</strong>
                        <small>{modeDesc}</small>
                      </span>
                    </label>
                  ))}
                </div>

                {sub2apiSettingsDraft.proxyPoolMode === "auto_all" && (
                  <div className="sub2api-auto-proxy-hint">
                    <Sparkles size={14} />
                    <span>
                      每次批量添加、批量重登/重授或上传开始时，都会自动请求 Sub2API 获取最新可用代理池，并按顺序给每个账号分配 1 个代理（账号数超过代理数时循环复用）；即使不定时更换代理池也无需重新配置。
                      {sub2apiProxies.length > 0 ? `（当前已读取到 ${sub2apiProxies.length} 个代理）` : ""}
                    </span>
                  </div>
                )}

                {sub2apiSettingsDraft.proxyPoolMode === "selected" && (
                  <>
                    {sub2apiProxies.length > 6 && (
                      <input
                        type="text"
                        className="sub2api-proxy-search"
                        value={sub2apiProxySearch}
                        onChange={(event) => setSub2apiProxySearch(event.target.value)}
                        placeholder={`搜索代理 IP / 名称（共 ${sub2apiProxies.length} 个）`}
                        aria-label="搜索代理"
                      />
                    )}
                    <section className="sub2api-group-picker" aria-label="目标代理池">
                      {(() => {
                        const keyword = sub2apiProxySearch.trim().toLowerCase();
                        const filteredProxies = keyword
                          ? sub2apiProxies.filter((proxy) => formatSub2ApiProxy(proxy).toLowerCase().includes(keyword) || String(proxy.id).includes(keyword))
                          : sub2apiProxies;
                        if (!sub2apiProxies.length) {
                          return <div className="sub2api-group-empty">暂无可选代理，请先点击下方「读取配置」</div>;
                        }
                        if (!filteredProxies.length) {
                          return <div className="sub2api-group-empty">没有匹配的代理</div>;
                        }
                        return filteredProxies.map((proxy) => {
                          const pid = String(proxy.id);
                          const checked = sub2apiSettingsDraft.proxyIds.includes(pid);
                          const orderIndex = checked ? sub2apiSettingsDraft.proxyIds.indexOf(pid) + 1 : 0;
                          return (
                            <label key={proxy.id} className="sub2api-group-option">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(event) => setSub2ApiProxyChecked(pid, event.target.checked)}
                              />
                              <span>
                                {formatSub2ApiProxy(proxy)}
                                {proxy.status && proxy.status !== "active" ? `（${proxy.status}）` : ""}
                              </span>
                              <small>{orderIndex ? `#${orderIndex} · ` : ""}ID: {proxy.id}</small>
                            </label>
                          );
                        });
                      })()}
                    </section>
                    <section className="sub2api-group-selection" aria-label="代理池选择操作">
                      <span>
                        已选 {sub2apiSettingsDraft.proxyIds.length} 个
                        {sub2apiSettingsDraft.proxyIds.length > 1
                          ? " · 账号数超出时按顺序循环使用"
                          : sub2apiSettingsDraft.proxyIds.length === 0
                            ? " · 未勾选则使用账号原配置"
                            : ""}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const activeProxies = sub2apiProxies.filter((proxy) => !proxy.status || proxy.status === "active");
                          const list = (activeProxies.length ? activeProxies : sub2apiProxies).map((proxy) => String(proxy.id));
                          updateSub2ApiDraft((current) => ({ ...current, proxyIds: list, proxyId: list[0] || "" }));
                        }}
                        disabled={!sub2apiProxies.length || sub2apiProxies.every((proxy) => sub2apiSettingsDraft.proxyIds.includes(String(proxy.id)))}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        onClick={() => updateSub2ApiDraft((current) => ({ ...current, proxyIds: [], proxyId: "" }))}
                        disabled={!sub2apiSettingsDraft.proxyIds.length}
                      >
                        清空
                      </button>
                    </section>
                  </>
                )}

                {sub2apiSettingsDraft.proxyPoolMode !== "none" && (
                  <label className="settings-field wide-settings-field sub2api-monitor-toggle sub2api-login-proxy-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(sub2apiSettingsDraft.useProxyPoolForLogin)}
                      onChange={(event) => updateSub2ApiDraft((current) => ({
                        ...current,
                        useProxyPoolForLogin: event.target.checked,
                      }))}
                    />
                    <span>
                      <strong>登录时直接使用分配到的代理池 IP（推荐）</strong>
                      <small>每个账号在登录阶段直接使用 Sub2API 代理池中为其分配的 IP，上传时自动绑定同一代理，保证登录与使用 IP 一致</small>
                    </span>
                  </label>
                )}
              </fieldset>
              <label className="settings-field wide-settings-field">
                <span>Codex 指纹收敛</span>
                <select
                  value={sub2apiSettingsDraft.codexFingerprintMode}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, codexFingerprintMode: event.target.value }))}
                >
                  <option value="off">关闭（透传，推荐）</option>
                  <option value="device">仅设备</option>
                  <option value="session">设备+会话</option>
                  <option value="full">完全收敛</option>
                </select>
              </label>
              <label className="settings-field">
                <span>并发数</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.concurrency}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, concurrency: event.target.value }))}
                  placeholder="留空默认 30，仅用于新账号"
                />
              </label>
              <label className="settings-field">
                <span>负载因子</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.loadFactor}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, loadFactor: event.target.value }))}
                  placeholder="留空使用账号原值"
                />
              </label>
              <label className="settings-field">
                <span>优先级</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.priority}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, priority: event.target.value }))}
                  placeholder="留空默认 1"
                />
              </label>
              <label className="settings-field wide-settings-field">
                <span>允许使用的模型</span>
                <textarea
                  className="sub2api-model-textarea"
                  value={sub2apiSettingsDraft.modelWhitelist}
                  onChange={(event) => updateSub2ApiDraft((current) => ({ ...current, modelWhitelist: event.target.value }))}
                  placeholder={"每行一个模型，也支持逗号分隔\n留空使用默认模型列表\n填写 * 表示不限制模型"}
                  rows="5"
                  spellCheck="false"
                />
              </label>
            </div>
            <div className="dialog-hint">分组为空时使用 Sub2API 默认号池；代理池多选时每个上传账号按顺序分配 1 个代理，账号数超过代理数则循环顺序使用。</div>
            {features.sub2apiMonitor && sub2apiMonitorStatus.configured && (
              <div className={`sub2api-monitor-status ${sub2apiMonitorStatus.lastError ? "error" : ""}`}>
                <ShieldCheck size={15} />
                <span>{sub2apiMonitorStatus.lastError
                  ? `上次巡检失败：${sub2apiMonitorStatus.lastError}`
                  : sub2apiMonitorStatus.lastCheckAt
                    ? formatMonitorResult(sub2apiMonitorStatus.lastResult)
                    : "尚未执行号池巡检"}</span>
              </div>
            )}
            {sub2apiSettingsError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{sub2apiSettingsError}</div>}
            <div className="dialog-actions sub2api-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => loadSub2ApiOptions()} disabled={sub2apiGroupsLoading || !token}>
                {sub2apiGroupsLoading ? <LoaderCircle className="spin" size={15} /> : <RotateCcw size={15} />}读取配置
              </button>
              {features.sub2apiMonitor && sub2apiMonitorStatus.enabled && (
                <button type="button" className="secondary-button" onClick={checkSub2ApiMonitorNow} disabled={sub2apiMonitorChecking || sub2apiMonitorStatus.running}>
                  {sub2apiMonitorChecking || sub2apiMonitorStatus.running ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}立即检查
                </button>
              )}
              <span className="dialog-actions-spacer" />
              <button type="button" className="cancel-button" onClick={() => setSub2apiSettingsOpen(false)} disabled={sub2apiSettingsSaving}>取消</button>
              <button type="submit" className="primary-button" disabled={sub2apiSettingsSaving}>
                {sub2apiSettingsSaving ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}保存配置
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {/* Filter Modal */}
      {filterOpen && createPortal(
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setFilterOpen(false);
        }}>
          <form className="batch-dialog filter-dialog" onSubmit={applyEmailFilter} role="dialog" aria-modal="true" aria-labelledby="filter-title">
            <div className="dialog-header">
              <div>
                <h2 id="filter-title">精确筛选账号</h2>
                <span>{countBatchLines(filterText)} 个邮箱</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setFilterOpen(false)} title="关闭 (Esc)">
                <X size={17} />
              </button>
            </div>
            <label className="batch-label" htmlFor="filter-input">每行输入一个完整邮箱地址</label>
            <textarea
              id="filter-input"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && filterText.trim()) {
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={"name1@icloud.com\nname2@icloud.com"}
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
    </main>
  );
}

function EmptyState({ colSpan = 6, filtered = false, section = "auth" }) {
  return (
    <tr>
      <td colSpan={colSpan}>
        <div className="empty-state">
          <div className="empty-icon-ring">{section === "mfa" ? <ShieldCheck size={24} /> : <Mail size={24} />}</div>
          <h3>{filtered ? "没有匹配的账号" : (section === "mfa" ? "暂无可管理的账号" : "暂无授权任务")}</h3>
          <p>
            {filtered
              ? "尝试清空搜索词或切换上方状态筛选。"
              : (section === "mfa" ? "请先在「01 账号授权」中添加并完成账号登录。" : "点击右上角「批量添加账号」或直接在上方单条录入开始。")}
          </p>
        </div>
      </td>
    </tr>
  );
}

function CopyableEmail({ email, onToast }) {
  const [copied, setCopied] = useState(false);

  async function copyEmail() {
    try {
      await navigator.clipboard.writeText(email);
      setCopied(true);
      onToast?.(`已复制邮箱：${email}`, "info");
      window.setTimeout(() => setCopied(false), 1500);
    } catch {}
  }

  return (
    <button type="button" className="copy-email-btn" onClick={copyEmail} title={`点击复制 ${email}`}>
      <strong>{email}</strong>
      <span className={`copy-indicator ${copied ? "copied" : ""}`}>
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </span>
    </button>
  );
}

function AuthJobRow({
  job,
  token,
  expanded,
  onToggleLogs,
  onError,
  onToast,
  selected,
  onToggleSelected,
  selectionSupported,
  onUpload,
  sub2apiUploadAvailable,
  sub2apiSettings,
  onQueueClientAutoUpload,
  forceReloginAvailable,
  accountProxyUrl,
}) {
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => setValue(""), [job.status]);

  async function sendInput(action, submittedValue = value) {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/input`, {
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

  async function cancel() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/cancel`, { method: "POST" });
      onToast?.(`已取消任务：${job.email}`, "info");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function retry() {
    setSubmitting(true);
    const snapshot = { id: job.id, status: job.status, completedAt: job.completedAt };
    try {
      await apiFetch(token, `/api/jobs/${job.id}/retry`, {
        method: "POST",
        body: JSON.stringify({
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: Boolean(sub2apiSettings),
          sub2apiConfig: sub2apiSettings || null,
        }),
      });
      onQueueClientAutoUpload?.(snapshot);
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function regenerate() {
    setSubmitting(true);
    const snapshot = { id: job.id, status: job.status, completedAt: job.completedAt };
    try {
      await apiFetch(token, `/api/jobs/${job.id}/regenerate`, {
        method: "POST",
        body: JSON.stringify({
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: Boolean(sub2apiSettings),
          sub2apiConfig: sub2apiSettings || null,
        }),
      });
      onQueueClientAutoUpload?.(snapshot);
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function forceRelogin() {
    setSubmitting(true);
    const snapshot = { id: job.id, status: job.status, completedAt: job.completedAt };
    try {
      await apiFetch(token, `/api/jobs/${job.id}/relogin`, {
        method: "POST",
        body: JSON.stringify({
          proxyUrl: accountProxyUrl.trim(),
          autoUploadSub2Api: Boolean(sub2apiSettings),
          sub2apiConfig: sub2apiSettings || null,
        }),
      });
      onQueueClientAutoUpload?.(snapshot);
      onToast?.(`已开始重登 ${job.email}${sub2apiSettings ? "，完成后自动上传 Sub2API" : ""}`, "info");
      onError("");
    } catch (requestError) {
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function download() {
    try {
      const response = await fetch(`/api/jobs/${job.id}/download`, {
        headers: { "x-console-token": token },
      });
      if (!response.ok) throw new Error((await response.json()).error || "下载失败");
      await saveDownloadResponse(response, `${job.email}-sub2api-import-oauth-${localTimestamp()}.json`);
      onToast?.(`已下载 ${job.email} 导入文件`);
    } catch (requestError) {
      onError(requestError.message);
    }
  }

  const inputConfig = getInputConfig(job.status, job.currentPhone);
  const terminal = ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
  const running = isRunningStatus(job.status);
  const attention = isAttentionStatus(job.status);

  return (
    <tr className={`job-row status-${job.status} ${selected ? "row-selected" : ""} ${running ? "row-running" : ""} ${attention ? "row-attention" : ""}`}>
      <td className="select-cell">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          disabled={!selectionSupported}
          aria-label={`选择 ${job.email}`}
        />
      </td>
      <td>
        <div className="account-cell">
          <div className={`account-avatar ${job.status === "completed" ? "done" : ""}`}>
            {job.email.slice(0, 1).toUpperCase()}
          </div>
          <div className="account-details">
            <CopyableEmail email={job.email} onToast={onToast} />
            <div className="account-meta-row">
              <span className="mono-id">{shortId(job.id)}</span>
              <LoginMethodBadge job={job} />
              {job.autoEmailOtp && (
                <span className="mail-mode" title="需要邮箱验证码时，自动从收码地址获取">
                  <Mail size={10} />自动收码
                </span>
              )}
              <PlanTypeBadge job={job} />
              {job.sub2apiProxyLabel && (
                <span className="proxy-ip-pill" title={`登录与 Sub2API 共用代理 #${job.sub2apiProxyId}`}>
                  <Globe2 size={10} />{job.sub2apiProxyLabel}
                </span>
              )}
              <AutoUploadBadge job={job} />
            </div>
          </div>
          <QualityBadge job={job} />
        </div>
      </td>
      <td><StatusBadge status={job.status} /></td>
      <td className="step-cell">
        <div className="prompt-line">{job.prompt}</div>
        {running && <div className="row-progress-rail" aria-hidden="true"><i /></div>}
        {job.lastError && <div className="row-error">{extractResponseMessage(job.lastError)}</div>}
        {job.status === "email_otp" && job.mailApiError && <div className="row-error">自动收码：{job.mailApiError}</div>}
        {job.autoUploadStatus === "failed" && job.autoUploadError && (
          <div className="row-error">自动上传失败：{extractResponseMessage(job.autoUploadError)}</div>
        )}
        {job.autoUploadStatus === "skipped" && job.autoUploadError && (
          <div className="row-error">{extractResponseMessage(job.autoUploadError)}</div>
        )}
        {job.autoRepairBlocked && (
          <div className="row-error">监控已永久跳过：{extractResponseMessage(job.autoRepairBlockedReason || "账号已不可用")}</div>
        )}
        {job.currentPhone && ["working", "phone", "phone_otp"].includes(job.status) && (
          <div className="phone-target"><Smartphone size={13} />手机号：<strong>{job.currentPhone}</strong></div>
        )}
        {job.phoneError && <div className="phone-error"><CircleAlert size={13} />{job.phoneError}</div>}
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
            {job.status === "phone_otp" && (
              <>
                <button type="button" className="text-action" onClick={() => sendInput("resend_phone", "")} disabled={submitting}>
                  <RefreshCw size={13} />重发
                </button>
                <button type="button" className="text-action" onClick={() => sendInput("change_phone", "")} disabled={submitting}>
                  <RotateCcw size={13} />换号
                </button>
              </>
            )}
          </div>
        )}
      </td>
      <td className="operation-time-cell">
        <time dateTime={job.lastOperationAt || job.createdAt} title={`创建于 ${formatDateTime(job.createdAt)}`}>
          {formatDateTime(job.lastOperationAt || job.createdAt)}
        </time>
        <span>{operationLabel(job.lastOperationType)}</span>
      </td>
      <td>
        <div className="row-actions">
          {job.canDownload && (
            <button type="button" className="download-button" onClick={download}>
              <Download size={14} />下载
            </button>
          )}
          {job.canDownload && sub2apiUploadAvailable && (
            <button type="button" className="secondary-button row-btn" onClick={onUpload} disabled={submitting} title="上传到已配置的 Sub2API 号池">
              <Send size={13} />上传
            </button>
          )}
          {job.canRegenerate && (
            <button type="button" className="regenerate-button" onClick={regenerate} disabled={submitting} title="重新授权：优先使用刷新令牌，失效后自动重新登录">
              {submitting ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
              重授
            </button>
          )}
          {forceReloginAvailable && job.canForceRelogin && (
            <button type="button" className="relogin-button" onClick={forceRelogin} disabled={submitting} title="跳过刷新令牌和旧检查点，完整重新登录后自动授权">
              {submitting ? <LoaderCircle className="spin" size={13} /> : <LogIn size={13} />}
              重登
            </button>
          )}
          {job.canRetry && (
            <button type="button" className="retry-button" onClick={retry} disabled={submitting}>
              {submitting ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />}
              {job.canResume ? "继续" : "重试"}
            </button>
          )}
          <button type="button" className={`icon-button ${expanded ? "active" : ""}`} onClick={onToggleLogs} title={expanded ? "收起日志" : "查看协议日志"}>
            <Terminal size={14} />
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
          {!terminal && (
            <button type="button" className="icon-button danger" onClick={cancel} disabled={submitting} title="取消任务">
              <Ban size={14} />
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function JobLogs({ token, jobId, onToast }) {
  const [logs, setLogs] = useState("正在读取日志...");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const data = await apiFetch(token, `/api/jobs/${jobId}/logs`);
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
      onToast?.("协议日志已复制到剪贴板", "info");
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
          <span>PROTOCOL STREAM</span>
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

function StatusBadge({ status }) {
  const config = {
    queued: ["排队中", <LoaderCircle size={12} />],
    starting: ["启动中", <LoaderCircle className="spin" size={12} />],
    working: ["处理中", <LoaderCircle className="spin" size={12} />],
    password: ["待密码", <KeyRound size={12} />],
    mfa_otp: ["待 2FA", <ShieldCheck size={12} />],
    totp_starting: ["准备 2FA", <LoaderCircle className="spin" size={12} />],
    password_add_starting: ["准备密码", <LoaderCircle className="spin" size={12} />],
    totp_setup_otp: ["激活 2FA", <ShieldCheck size={12} />],
    email_otp: ["待邮箱码", <Mail size={12} />],
    phone: ["待手机号", <Smartphone size={12} />],
    phone_otp: ["待手机码", <Smartphone size={12} />],
    finalizing: ["生成中", <LoaderCircle className="spin" size={12} />],
    refreshing: ["刷新授权", <RefreshCw className="spin" size={12} />],
    completed: ["已完成", <Check size={12} />],
    failed: ["失败", <CircleAlert size={12} />],
    canceled: ["已取消", <Ban size={12} />],
    reauth_required: ["待重授", <RefreshCw size={12} />],
    resume_available: ["可继续", <RotateCcw size={12} />],
  }[status] || [status, null];
  return <span className={`status-badge ${status}`}>{config[1]}{config[0]}</span>;
}

function LoginMethodBadge({ job }) {
  if (job.loginMode === "password") {
    const methods = ["密码", job.hasTotpKey ? "2FA" : ""].filter(Boolean);
    return (
      <span className="mail-mode password-mode">
        {job.hasTotpKey ? <ShieldCheck size={10} /> : <KeyRound size={10} />}
        {methods.join(" + ")}
      </span>
    );
  }
  if (job.loginMode === "manual") {
    return (
      <span className="mail-mode unknown-mode">
        <CircleAlert size={10} />未记录
      </span>
    );
  }
  if (!job.hasTotpKey) return null;
  return (
    <span className="mail-mode">
      <ShieldCheck size={10} />邮箱码 + 2FA
    </span>
  );
}

function PlanTypeBadge({ job }) {
  const plan = String(job.planType || "").trim().toLowerCase();
  if (!plan) return null;
  if (plan === "free") {
    return <span className="plan-pill free" title="首次登录为 free 时会自动重登 3 次，之后不再自动重登，可手动重新登录">FREE</span>;
  }
  const label = plan.includes("business")
    ? "BUSINESS"
    : plan.includes("team")
      ? "TEAM"
      : plan.includes("enterprise")
        ? "ENTERPRISE"
        : plan.includes("plus")
          ? "PLUS"
          : plan.toUpperCase();
  return <span className="plan-pill paid">{label}</span>;
}

function QualityBadge({ job }) {
  if (!job.quality) return null;
  if (job.qualityChecking) {
    return <span className="quality-badge checking"><LoaderCircle className="spin" size={14} />测试中</span>;
  }
  const lastError = job.qualityError ? `最近一次没测出来：${job.qualityError}` : "";
  // 限流时保留原来的满血或降智标签，另外标出限流。
  const errorBadge = lastError && (job.quality === "untested" || job.qualityLimited)
    ? <span className="quality-badge unknown" title={lastError}><Gauge size={14} />{job.qualityLimited ? "限流" : "未测出"}</span>
    : null;
  if (job.quality === "untested") return errorBadge;
  const isFull = job.quality === "full";
  const title = [`${job.qualityReason || ""}（${formatDateTime(job.qualityCheckedAt)}）`, lastError].filter(Boolean).join("\n");
  return (
    <div className="quality-badges">
      <span className={`quality-badge ${isFull ? "full" : "degraded"}`} title={title}>
        <Gauge size={16} />{isFull ? "满血" : "降智"}
      </span>
      {errorBadge}
    </div>
  );
}

function AutoUploadBadge({ job }) {
  if (job.autoUploadStatus === "uploaded") {
    return (
      <span className="auto-upload-pill uploaded" title={job.autoUploadedAt ? `上传于 ${formatDateTime(job.autoUploadedAt)}` : ""}>
        <UploadCloud size={10} />已上传
      </span>
    );
  }
  if (job.autoUploadStatus === "uploading") {
    return (
      <span className="auto-upload-pill pending">
        <LoaderCircle className="spin" size={10} />上传中
      </span>
    );
  }
  if (job.autoUploadSub2Api || job.autoUploadStatus === "pending") {
    return (
      <span className="auto-upload-pill pending">
        <UploadCloud size={10} />{job.autoUploadWaiting ? "等待批量上传" : "自动上传"}
      </span>
    );
  }
  if (job.autoUploadStatus === "skipped" && job.planType === "free") {
    return (
      <span className="auto-upload-pill skipped">
        <CircleAlert size={10} />未上传
      </span>
    );
  }
  if (job.autoUploadStatus === "failed") {
    return (
      <span className="auto-upload-pill failed">
        <CircleAlert size={10} />上传失败
      </span>
    );
  }
  return null;
}

function isMfaWorkflowStatus(status) {
  return ["totp_starting", "totp_setup_otp", "password_add_starting"].includes(status);
}

function isRunningStatus(status) {
  return ["queued", "starting", "working", "finalizing", "refreshing", "totp_starting", "password_add_starting"].includes(status);
}

function isAttentionStatus(status) {
  return ["password", "mfa_otp", "email_otp", "phone", "phone_otp", "totp_setup_otp"].includes(status);
}

function isHealthyJob(job) {
  return job.status === "completed"
    && job.autoUploadStatus === "uploaded"
    && String(job.planType || "").trim().toLowerCase() !== "free"
    && !job.autoRepairBlocked;
}

function isPasswordConfigured(job) {
  return Boolean(job.hasPassword || job.loginMode === "password" || job.passwordAddedAt);
}

function getInputConfig(status, currentPhone) {
  if (status === "password") {
    return { action: "password", placeholder: "输入账号密码", submitLabel: "提交密码", inputMode: "text", type: "password", autoComplete: "current-password", icon: <KeyRound size={14} /> };
  }
  if (status === "mfa_otp") {
    return { action: "mfa_otp", placeholder: "6 位 2FA 验证码", submitLabel: "提交 2FA 验证码", inputMode: "numeric", icon: <ShieldCheck size={14} /> };
  }
  if (status === "totp_setup_otp") {
    return { action: "totp_setup_otp", placeholder: "新 2FA 的 6 位验证码", submitLabel: "激活新的 2FA", inputMode: "numeric", icon: <ShieldCheck size={14} /> };
  }
  if (status === "email_otp") {
    return { action: "email_otp", placeholder: "6 位邮箱验证码", submitLabel: "提交邮箱验证码", inputMode: "numeric", icon: <Mail size={14} /> };
  }
  if (status === "phone") {
    return { action: "phone", placeholder: "+60123456789", submitLabel: "发送手机验证码", inputMode: "tel", icon: <Smartphone size={14} /> };
  }
  if (status === "phone_otp") {
    return { action: "phone_otp", placeholder: currentPhone ? `${currentPhone} 的验证码` : "手机验证码", submitLabel: "提交手机验证码", inputMode: "numeric", icon: <Smartphone size={14} /> };
  }
  return null;
}

async function saveDownloadResponse(response, fallbackName) {
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = downloadFilename(response.headers.get("content-disposition")) || fallbackName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

function downloadFilename(contentDisposition) {
  if (!contentDisposition) return "";
  const encodedMatch = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(contentDisposition);
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(contentDisposition);
  const rawName = encodedMatch?.[1] || plainMatch?.[1] || plainMatch?.[2] || "";
  try {
    return decodeURIComponent(rawName.trim().replace(/^"|"$/g, "")).replace(/[\\/]/g, "_");
  } catch {
    return rawName.trim().replace(/^"|"$/g, "").replace(/[\\/]/g, "_");
  }
}

function localTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatMonitorResult(result) {
  if (!result || typeof result !== "object") return "号池巡检已完成";
  const parts = [];
  if (Number(result.pools || 0) > 1) parts.push(`巡检 ${result.pools} 个池子`);
  parts.push(`检查 ${Number(result.checked || 0)} 条异常记录`);
  if (result.started) parts.push(`已启动自动修复 ${result.started} 条`);
  if (result.updated) parts.push(`已更新 ${result.updated} 条`);
  if (result.blocked) parts.push(`永久跳过 ${result.blocked} 条`);
  if (result.freePlan) parts.push(`跳过 free 账号 ${result.freePlan} 条`);
  if (result.degraded) parts.push(`跳过降智账号 ${result.degraded} 条`);
  if (result.ineligible) parts.push(`需人工 ${result.ineligible} 条`);
  if (result.missingTask) parts.push(`本地无任务 ${result.missingTask} 条`);
  if (result.busy) parts.push(`正在运行 ${result.busy} 条`);
  if (result.cooldown) parts.push(`冷却中 ${result.cooldown} 条`);
  return parts.join("，");
}

function formatRelativeMonitorTime(value) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "刚刚";
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}m 前`;
  return `${Math.floor(elapsed / (60 * 60_000))}h 前`;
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
  return readResponse(response);
}

async function readResponse(response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败：HTTP ${response.status}`);
  return data;
}

function shortId(id) {
  return `#${id.slice(0, 8)}`;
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

function operationLabel(type) {
  return ({
    initial_authorization: "首次授权",
    reauthorize: "重新授权",
    relogin: "重新登录并授权",
    free_plan_relogin: "free 账号自动重登",
    automatic_relogin: "号池自动重登",
    resume: "继续中断流程",
    setup_2fa: "设置 2FA",
    add_password: "添加密码",
    account_update: "更新账号资料",
    proxy_update: "更新代理 IP",
  })[type] || "账号操作";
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
  lines.forEach((email, index) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new Error(`第 ${index + 1} 行邮箱格式错误`);
    }
  });
  return [...new Set(lines)];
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

function readLocalSetting(key) {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function readLocalTextSetting(key) {
  let value = readLocalSetting(key).trim();
  for (let attempt = 0; attempt < 4 && value; attempt += 1) {
    if (!(value.startsWith('"') && value.endsWith('"'))) return value;
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded !== "string") return value;
      value = decoded.trim();
    } catch {
      return value;
    }
  }
  return value;
}

function readThemeSetting() {
  const stored = readLocalTextSetting(THEME_STORAGE_KEY);
  return stored === "light" ? "light" : "dark";
}

function readBatchAutoUploadSetting() {
  try {
    const raw = window.localStorage.getItem(BATCH_AUTO_UPLOAD_STORAGE_KEY);
    if (raw === null) return true;
    return JSON.parse(raw) === true;
  } catch {
    return true;
  }
}

function readClientAutoUploadMap() {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(CLIENT_AUTO_UPLOAD_STORAGE_KEY) || "null");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      const cleaned = {};
      Object.entries(stored).forEach(([id, entry]) => {
        if (!entry || typeof entry !== "object") return;
        cleaned[id] = entry.status === "uploading" ? { status: "pending" } : entry;
      });
      return cleaned;
    }
  } catch {}
  return {};
}

function writeSessionJson(key, value) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function mergeClientAutoUploadState(job, clientMap, features = {}) {
  const local = clientMap?.[job.id];
  if (!local) return job;
  const source = local.source || "batch";
  const backendHandles = source === "relogin"
    ? Boolean(features.sub2apiReloginAutoUpload)
    : Boolean(features.sub2apiAutoUpload);
  if (backendHandles) return job;
  return {
    ...job,
    autoUploadSub2Api: local.status === "pending",
    autoUploadStatus: local.status,
    autoUploadError: local.error || null,
    autoUploadedAt: local.uploadedAt || null,
  };
}

function normalizeSub2ApiSettings(value) {
  const stored = value && typeof value === "object" ? value : {};
  const rawGroupIds = Array.isArray(stored.groupIds)
    ? stored.groupIds
    : String(stored.groupId || "").trim()
      ? [stored.groupId]
      : [];
  const rawProxyIds = Array.isArray(stored.proxyIds)
    ? stored.proxyIds
    : String(stored.proxyId || "").trim()
      ? [stored.proxyId]
      : [];
  const proxyIds = [...new Set(rawProxyIds.map((id) => String(id).trim()).filter(Boolean))];
  const rawMode = String(stored.proxyPoolMode || "").trim().toLowerCase();
  const proxyPoolMode = ["auto_all", "selected", "none"].includes(rawMode)
    ? rawMode
    : (proxyIds.length > 0 ? "selected" : "auto_all");
  const useProxyPoolForLogin = proxyPoolMode === "none"
    ? false
    : (stored.useProxyPoolForLogin !== undefined ? stored.useProxyPoolForLogin === true : true);
  return {
    baseUrl: String(stored.baseUrl || ""),
    adminApiKey: String(stored.adminApiKey || ""),
    groupIds: [...new Set(rawGroupIds.map((id) => String(id).trim()).filter(Boolean))],
    proxyIds,
    proxyId: proxyIds[0] || "",
    proxyPoolMode,
    useProxyPoolForLogin,
    concurrency: String(stored.concurrency ?? ""),
    loadFactor: String(stored.loadFactor ?? ""),
    priority: String(stored.priority ?? ""),
    modelWhitelist: String(stored.modelWhitelist || ""),
    codexFingerprintMode: ["off", "device", "session", "full"].includes(stored.codexFingerprintMode)
      ? stored.codexFingerprintMode
      : "off",
    monitorEnabled: stored.monitorEnabled === true,
  };
}

function readSub2ApiSettings(value) {
  try {
    const stored = value || JSON.parse(window.localStorage.getItem(SUB2API_UPLOAD_SETTINGS_KEY) || "null");
    if (stored && typeof stored === "object") return normalizeSub2ApiSettings(stored);
  } catch {}
  return normalizeSub2ApiSettings({});
}

function sub2ApiUploadError(result) {
  const failure = Array.isArray(result?.results) ? result.results.find((item) => item?.error) : null;
  return String(failure?.error || result?.error || "");
}

function createSub2ApiProfileId() {
  return `pool-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function sub2ApiEndpointKey(cfg) {
  const url = String(cfg?.baseUrl || "").trim().replace(/\/+$/, "");
  const key = String(cfg?.adminApiKey || "").trim();
  return url && key ? `${url}::${key}` : "";
}

function nextSub2ApiProfileName(existing = [], preferred = "") {
  const names = new Set(existing.map((item) => String(item?.name || "").trim()));
  if (preferred && !names.has(preferred)) return preferred;
  const base = preferred || "池子";
  let index = existing.length + 1;
  while (names.has(preferred ? `${base} ${index}` : `池子 ${index}`)) {
    index += 1;
  }
  return preferred ? `${base} ${index}` : `池子 ${index}`;
}

function normalizeSub2ApiProfile(value, index = 0) {
  const raw = value && typeof value === "object" ? value : {};
  const id = String(raw.id || "").trim() || (index === 0 ? "default" : createSub2ApiProfileId());
  const name = String(raw.name || "").trim() || (index === 0 ? "默认池子" : `池子 ${index + 1}`);
  return {
    id,
    name,
    ...normalizeSub2ApiSettings(raw),
  };
}

function readSub2ApiProfileStore() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(SUB2API_PROFILES_STORAGE_KEY) || "null");
    if (stored && typeof stored === "object" && Array.isArray(stored.profiles) && stored.profiles.length > 0) {
      const seenIds = new Set();
      const profiles = stored.profiles.map((entry, idx) => {
        const normalized = normalizeSub2ApiProfile(entry, idx);
        let id = normalized.id;
        while (seenIds.has(id)) id = createSub2ApiProfileId();
        seenIds.add(id);
        return { ...normalized, id };
      });
      const activeId = profiles.some((item) => item.id === stored.activeId)
        ? stored.activeId
        : profiles[0].id;
      return { activeId, profiles };
    }
  } catch {}
  const legacy = readSub2ApiSettings();
  const defaultProfile = normalizeSub2ApiProfile({ ...legacy, id: "default", name: "默认池子" }, 0);
  return { activeId: defaultProfile.id, profiles: [defaultProfile] };
}

function formatSub2ApiProxy(proxy) {
  const protocol = String(proxy.protocol || "http").replace(/:\/\/$/, "");
  const host = String(proxy.host || "");
  const port = proxy.port ? `:${proxy.port}` : "";
  const endpoint = host ? `${protocol}://${host}${port}` : "地址未知";
  const ip = String(proxy.ipAddress || "").trim();
  return `${proxy.name || `代理 ${proxy.id}`} | ${endpoint}${ip ? ` | 出口 IP：${ip}` : ""}`;
}

function writeLocalJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function writeLocalTextSetting(key, value) {
  try {
    window.localStorage.setItem(key, String(value || ""));
  } catch {}
}

function mergeJobs(...groups) {
  const unique = new Map();
  groups.flat().forEach((job) => {
    if (!unique.has(job.id)) unique.set(job.id, job);
  });
  return [...unique.values()];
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

const appRoot = globalThis.__chatgptOnboardingRoot || createRoot(document.getElementById("root"));
globalThis.__chatgptOnboardingRoot = appRoot;
appRoot.render(<App />);
