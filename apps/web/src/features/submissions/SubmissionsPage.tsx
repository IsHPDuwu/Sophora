import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import DiffMatchPatch from "diff-match-patch";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileDown,
  FilePenLine,
  FileText,
  Image as ImageIcon,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  Moon,
  Pencil,
  Plus,
  RotateCcw,
  Sun,
  Trash2,
  X,
  ZoomIn,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiDownloadFile, extractErrorMessage } from "@/lib/api";
import { cn, formatBytes, formatDateTime, SUBMISSION_STATUS_META } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { OnlyOfficeEditor } from "@/features/submissions/OnlyOfficeEditor";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";

function estimatePages(words: number | null | undefined): number {
  if (!words || words <= 0) return 1;
  return Math.max(1, Math.ceil(words / 1200));
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall back to legacy execCommand copy below
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

const AUTO_SLOT_SECTION_NAMES = new Set(["跨页外封", "扉页与版权页", "总目录"]);

interface PreflightFindingGroup {
  key: string;
  level: string;
  title: string;
  suggestion: string | null;
  items: Array<Record<string, unknown>>;
}

function groupPreflightFindings(
  findings: Array<Record<string, unknown>>
): PreflightFindingGroup[] {
  const map = new Map<string, PreflightFindingGroup>();
  for (const f of findings) {
    const level = String(f.level ?? "WARNING").toUpperCase();
    const msg = String(f.message ?? "").trim();
    const suggestion =
      typeof f.suggestion === "string" && f.suggestion.trim() ? f.suggestion.trim() : null;

    let key: string;
    let baseTitle: string;

    if (msg.includes("配图分辨率不足")) {
      const reqMatch = msg.match(/要求\s*(\d+px)/);
      const threshold = reqMatch ? reqMatch[1] : "1200px";
      key = `${level}::low_res::${threshold}`;
      baseTitle = `配图长边不足 ${threshold}`;
    } else if (msg.includes("未替换占位符")) {
      key = `${level}::placeholder`;
      baseTitle = "存在疑似未替换占位符";
    } else {
      const prefix = msg.split(/[：:]/, 1)[0]?.trim() || msg.slice(0, 24) || "预检提示";
      key = `${level}::${prefix}`;
      baseTitle = prefix;
    }

    const existing = map.get(key);
    if (existing) {
      existing.items.push(f);
    } else {
      map.set(key, {
        key,
        level,
        title: baseTitle,
        suggestion,
        items: [f],
      });
    }
  }

  return Array.from(map.values()).map((g) => {
    if (g.items.length >= 2) {
      const unit = g.key.includes("::low_res::")
        ? `共 ${g.items.length} 张${g.title}`
        : `共 ${g.items.length} 处${g.title}`;
      return { ...g, title: unit };
    }
    return g;
  });
}

type SlotType = "cover" | "front_matter" | "toc" | "article";
type CoverPos = "FULL_SPREAD" | "C1" | "C2" | "C3" | "C4";
type DeliveryStructureMode = "standard" | "p1_blank_p2_cond_cover";

export function SubmissionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const { activePublicationId, activeIssueId, resolvedTheme, commandPaletteOpen } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const isEditor = roles.has("chief_editor") || roles.has("text_editor");

  const [statusFilter, setStatusFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(
    () => searchParams.get("submissionId")
  );
  const [mobileView, setMobileView] = useState<"list" | "detail">(() =>
    searchParams.get("submissionId") ? "detail" : "list"
  );
  const lastInternalSubIdRef = useRef<string | null>(searchParams.get("submissionId"));
  const lastPubIdRef = useRef<string | null>(activePublicationId);
  const leavingOnlyOfficeRef = useRef(false);

  // Converged 2-Tab State: "word" (OnlyOffice / MS Preview) | "media" (Images & Preflight)
  const [canvasTab, setCanvasTab] = useState<"word" | "media">("word");
  const [wordViewMode, setWordViewMode] = useState<"onlyoffice" | "ms">("onlyoffice");
  const [msDarkFilter, setMsDarkFilter] = useState(false);
  const [msPreviewLoading, setMsPreviewLoading] = useState(false);
  const [onlyOfficeDirty, setOnlyOfficeDirty] = useState(false);
  const onlyOfficeDirtyRef = useRef(false);
  const [forcingSave, setForcingSave] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Version Diff Modal state
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffBaseVerNum, setDiffBaseVerNum] = useState<number | null>(null);

  // Downloads & Preflight Folding
  const [downloadingBundle, setDownloadingBundle] = useState(false);
  const [downloadingSource, setDownloadingSource] = useState(false);
  const [downloadingAttachmentsZip, setDownloadingAttachmentsZip] = useState(false);
  const [expandedPreflightGroups, setExpandedPreflightGroups] = useState<Record<string, boolean>>(
    {}
  );

  // Image Gallery Lightbox state
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [brokenPreviewKeys, setBrokenPreviewKeys] = useState<Record<string, boolean>>({});

  // Create Issue Slot (+ optional invite) dialog
  const [createSlotOpen, setCreateSlotOpen] = useState(false);
  const [slotSectionName, setSlotSectionName] = useState("");
  const [slotType, setSlotType] = useState<SlotType>("article");
  const [slotCoverPos, setSlotCoverPos] = useState<CoverPos>("FULL_SPREAD");
  const [slotExpectedPages, setSlotExpectedPages] = useState("2");
  const [slotStructureMode, setSlotStructureMode] = useState<DeliveryStructureMode>("standard");
  const [slotDesignerId, setSlotDesignerId] = useState("");
  const [slotSuppressPg, setSlotSuppressPg] = useState(false);
  const [slotIncludeToc, setSlotIncludeToc] = useState(true);
  const [alsoCreateInvite, setAlsoCreateInvite] = useState(true);
  const [slotInviteeName, setSlotInviteeName] = useState("");

  // Unlock finalized submission confirmation dialog (Chief Editor only)
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockTargetStatus, setUnlockTargetStatus] = useState<"under_review" | "revision_needed">(
    "under_review"
  );

  // Invite Generator dialog (global or scoped to a single submission)
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteScope, setInviteScope] = useState<{
    submissionId: string;
    title: string;
    authorName: string;
  } | null>(null);
  const [invName, setInvName] = useState("");
  const [invSection, setInvSection] = useState("");
  const [invDays, setInvDays] = useState("14");
  const [invMaxUses, setInvMaxUses] = useState("5");
  const [editingInviteId, setEditingInviteId] = useState<string | null>(null);
  const [editingMaxUses, setEditingMaxUses] = useState("");
  const [confirmDeleteInviteId, setConfirmDeleteInviteId] = useState<string | null>(null);

  const openGlobalInviteDialog = () => {
    setInviteScope(null);
    setInvName("");
    setInvSection("");
    setInvDays("14");
    setInvMaxUses("5");
    setEditingInviteId(null);
    setEditingMaxUses("");
    setConfirmDeleteInviteId(null);
    setInviteOpen(true);
  };

  const openSubmissionInviteDialog = (sub: {
    id: string;
    title: string;
    author_name: string;
  }) => {
    setInviteScope({
      submissionId: sub.id,
      title: sub.title,
      authorName: sub.author_name,
    });
    setInvName(sub.author_name && sub.author_name !== "待定作者" ? sub.author_name : "");
    setInvSection("");
    setInvDays("14");
    setInvMaxUses("5");
    setEditingInviteId(null);
    setEditingMaxUses("");
    setConfirmDeleteInviteId(null);
    setInviteOpen(true);
  };

  // Reset local workspace selection & overlays cleanly when switching publication
  useEffect(() => {
    if (lastPubIdRef.current === activePublicationId) return;
    lastPubIdRef.current = activePublicationId;
    lastInternalSubIdRef.current = null;
    onlyOfficeDirtyRef.current = false;
    setSelectedId(null);
    setStatusFilter("");
    setMobileView("list");
    setOnlyOfficeDirty(false);
    setIsFullscreen(false);
    setDiffOpen(false);
    setDiffBaseVerNum(null);
    setLightboxIdx(null);
    setInviteOpen(false);
    setInviteScope(null);
    setUnlockOpen(false);
    setCreateSlotOpen(false);
    setExpandedPreflightGroups({});
    setBrokenPreviewKeys({});
    setSearchParams(
      (prev) => {
        if (!prev.has("submissionId")) return prev;
        const next = new URLSearchParams(prev);
        next.delete("submissionId");
        return next;
      },
      { replace: true }
    );
  }, [activePublicationId, setSearchParams]);

  // Exit fullscreen via Escape key & lock background page scroll while active
  useEffect(() => {
    if (!isFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !diffOpen &&
        !inviteOpen &&
        !unlockOpen &&
        !createSlotOpen &&
        !commandPaletteOpen &&
        lightboxIdx === null
      ) {
        setIsFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isFullscreen, diffOpen, inviteOpen, unlockOpen, createSlotOpen, commandPaletteOpen, lightboxIdx]);

  // React to external deep-link URL params (?submissionId=... / ?action=new-invite)
  useEffect(() => {
    const paramSubId = searchParams.get("submissionId");
    const action = searchParams.get("action");
    if (paramSubId && paramSubId !== lastInternalSubIdRef.current) {
      lastInternalSubIdRef.current = paramSubId;
      setSelectedId(paramSubId);
      setStatusFilter("");
      setMobileView("detail");
    }
    if (action === "new-invite" && isEditor) {
      setInviteScope(null);
      setInvName("");
      setInvSection("");
      setInvDays("14");
      setInvMaxUses("5");
      setEditingInviteId(null);
      setConfirmDeleteInviteId(null);
      setInviteOpen(true);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete("action");
          return next;
        },
        { replace: true }
      );
    }
  }, [searchParams, isEditor, setSearchParams]);

  const subsQuery = useQuery({
    queryKey: ["submissions", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const invitesQuery = useQuery({
    queryKey: ["submission-invites", activePublicationId, inviteScope?.submissionId ?? "all"],
    enabled: Boolean(activePublicationId && isEditor && inviteOpen),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submission-invites", {
        params: {
          query: inviteScope ? { submission_id: inviteScope.submissionId } : {},
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const membersQuery = useQuery({
    queryKey: ["pub-members", activePublicationId],
    enabled: Boolean(activePublicationId && isEditor),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications/current/members");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const issuesQuery = useQuery({
    queryKey: ["issues", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const activeIssue = useMemo(
    () => (issuesQuery.data ?? []).find((iss) => iss.id === activeIssueId) ?? null,
    [issuesQuery.data, activeIssueId]
  );

  const applySlotTypeDefaults = (nextType: SlotType) => {
    setSlotType(nextType);
    const trimmedName = slotSectionName.trim();
    const canReplaceName = !trimmedName || AUTO_SLOT_SECTION_NAMES.has(trimmedName);
    if (nextType !== "article") setSlotStructureMode("standard");
    if (nextType === "cover") {
      setSlotExpectedPages("1");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (canReplaceName) setSlotSectionName("跨页外封");
    } else if (nextType === "front_matter") {
      setSlotExpectedPages("2");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (canReplaceName) setSlotSectionName("扉页与版权页");
    } else if (nextType === "toc") {
      setSlotExpectedPages("2");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (canReplaceName) setSlotSectionName("总目录");
    } else {
      setSlotExpectedPages("2");
      setSlotSuppressPg(false);
      setSlotIncludeToc(true);
      if (AUTO_SLOT_SECTION_NAMES.has(trimmedName)) setSlotSectionName("");
    }
  };

  const allSubs = subsQuery.data ?? [];
  const filteredSubs = useMemo(
    () => (statusFilter ? allSubs.filter((s) => s.status === statusFilter) : allSubs),
    [allSubs, statusFilter]
  );

  const activeSubId =
    selectedId && allSubs.some((s) => s.id === selectedId)
      ? selectedId
      : filteredSubs[0]?.id ?? allSubs[0]?.id ?? null;

  const triggerOnlyOfficeForceSave = async (subId: string, versionId: string): Promise<boolean> => {
    setForcingSave(true);
    try {
      const { data, error } = await apiClient.POST(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/onlyoffice-forcesave",
        {
          params: { path: { submission_id: subId, version_id: versionId } },
        }
      );
      if (error || !data || !data.ok || !data.synced) {
        toast.warning(
          `同步在线编辑内容未确认落盘：${
            data?.message ||
            (data?.ok && !data.synced
              ? "等待落盘超时，请稍候或在文档中按 Ctrl+S 保存后重试"
              : extractErrorMessage(error))
          }`
        );
        return false;
      }
      onlyOfficeDirtyRef.current = false;
      setOnlyOfficeDirty(false);
      await queryClient.invalidateQueries({ queryKey: ["submission-detail", subId] });
      queryClient.invalidateQueries({ queryKey: ["submissions", activePublicationId] });
      return true;
    } catch (err) {
      toast.warning(`同步在线编辑内容失败：${extractErrorMessage(err)}`);
      return false;
    } finally {
      setForcingSave(false);
    }
  };

  const detailQuery = useQuery({
    queryKey: ["submission-detail", activeSubId],
    enabled: Boolean(activeSubId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions/{submission_id}", {
        params: { path: { submission_id: activeSubId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const detail = detailQuery.data ?? null;
  const detailVersions = detail?.versions ?? [];
  const latestVersion = detailVersions[0] ?? null;
  const sourceFileUrl = latestVersion?.source_file_url ?? null;
  const hasWordSource = Boolean(sourceFileUrl);
  const msPreviewUrl = sourceFileUrl
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(sourceFileUrl)}`
    : null;

  const ensureOnlyOfficeSavedBeforeLeave = async (
    loadingMsg: string,
    confirmMsg: string
  ): Promise<boolean> => {
    if (
      !onlyOfficeDirtyRef.current ||
      !detail ||
      !latestVersion ||
      !hasWordSource ||
      canvasTab !== "word" ||
      wordViewMode !== "onlyoffice"
    ) {
      return true;
    }
    if (leavingOnlyOfficeRef.current) return false;
    leavingOnlyOfficeRef.current = true;
    const toastId = toast.loading(loadingMsg);
    try {
      const ok = await triggerOnlyOfficeForceSave(detail.id, latestVersion.id);
      toast.dismiss(toastId);
      if (!ok) {
        const proceed = window.confirm(confirmMsg);
        if (!proceed) return false;
        onlyOfficeDirtyRef.current = false;
        setOnlyOfficeDirty(false);
      } else {
        toast.success("已自动同步当前稿件修改");
      }
      return true;
    } finally {
      toast.dismiss(toastId);
      leavingOnlyOfficeRef.current = false;
    }
  };

  const selectSubmission = async (id: string) => {
    if (id !== activeSubId) {
      const canLeave = await ensureOnlyOfficeSavedBeforeLeave(
        "正在自动同步当前稿件未保存修改...",
        "当前稿件在 OnlyOffice 中有未保存修改且自动落盘未成功，确定仍要切换稿件吗？"
      );
      if (!canLeave) return;
    }
    lastInternalSubIdRef.current = id;
    setSelectedId(id);
    setMobileView("detail");
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("submissionId", id);
        return next;
      },
      { replace: true }
    );
  };

  // Fetch signed OnlyOffice Docs config when editing/viewing a Word submission.
  // Only text_locked toggles edit/view permissions; keep intermediate review transitions seamless.
  const isDetailLocked = detail?.status === "text_locked";
  const onlyOfficeConfigQuery = useQuery({
    queryKey: [
      "submission-onlyoffice-config",
      detail?.id ?? "none",
      latestVersion?.id ?? "none",
      isDetailLocked ? "locked" : "editable",
      resolvedTheme,
    ],
    enabled: Boolean(
      detail && latestVersion && hasWordSource && canvasTab === "word" && wordViewMode === "onlyoffice"
    ),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/onlyoffice-config",
        {
          params: {
            path: { submission_id: detail!.id, version_id: latestVersion!.id },
            query: { theme: resolvedTheme },
          },
        }
      );
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const detailInvitesQuery = useQuery({
    queryKey: ["submission-invites", activePublicationId, detail?.id ?? "none"],
    enabled: Boolean(activePublicationId && isEditor && detail && !latestVersion),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submission-invites", {
        params: { query: { submission_id: detail!.id } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  useEffect(() => {
    onlyOfficeDirtyRef.current = false;
    setOnlyOfficeDirty(false);
    setMsPreviewLoading(false);
    setExpandedPreflightGroups({});
    setLightboxIdx(null);
    setBrokenPreviewKeys({});

    if (latestVersion) {
      setDiffBaseVerNum(detailVersions.length > 1 ? detailVersions[1].version_num : null);
      setCanvasTab("word");
      setWordViewMode("onlyoffice");
    } else {
      setDiffBaseVerNum(null);
      setIsFullscreen(false);
      setDiffOpen(false);
      setUnlockOpen(false);
    }
  }, [activeSubId, latestVersion?.id]);

  useEffect(() => {
    if (canvasTab === "word" && wordViewMode === "ms" && msPreviewUrl) {
      setMsPreviewLoading(true);
    } else {
      setMsPreviewLoading(false);
    }
  }, [canvasTab, wordViewMode, msPreviewUrl]);

  const latestAttachments = latestVersion?.attachments_meta ?? [];
  const latestPreflightReport = latestVersion?.preflight_report ?? [];
  const preflightErrorCount = useMemo(
    () =>
      latestPreflightReport.filter((f) => String(f.level ?? "").toUpperCase() === "ERROR").length,
    [latestPreflightReport]
  );
  const groupedPreflight = useMemo(
    () => groupPreflightFindings(latestPreflightReport),
    [latestPreflightReport]
  );
  const activeLightboxAtt =
    lightboxIdx !== null && lightboxIdx >= 0 && lightboxIdx < latestAttachments.length
      ? latestAttachments[lightboxIdx]
      : null;

  useEffect(() => {
    if (lightboxIdx === null || latestAttachments.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setLightboxIdx((i) =>
          i === null ? null : (i - 1 + latestAttachments.length) % latestAttachments.length
        );
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setLightboxIdx((i) => (i === null ? null : (i + 1) % latestAttachments.length));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxIdx, latestAttachments.length]);

  const effectiveDiffBaseVerNum = useMemo(() => {
    if (detailVersions.length < 2) return null;
    if (
      diffBaseVerNum !== null &&
      detailVersions.slice(1).some((v) => v.version_num === diffBaseVerNum)
    ) {
      return diffBaseVerNum;
    }
    return detailVersions[1].version_num;
  }, [detailVersions, diffBaseVerNum]);

  const diffResult = useMemo(() => {
    if (!diffOpen || !detail || !latestVersion || effectiveDiffBaseVerNum === null) return null;
    const baseVer = detailVersions.find((v) => v.version_num === effectiveDiffBaseVerNum);
    if (!baseVer) return null;
    const dmp = new DiffMatchPatch();
    const diffs = dmp.diff_main(baseVer.clean_markdown ?? "", latestVersion.clean_markdown ?? "");
    dmp.diff_cleanupSemantic(diffs);
    let addedChars = 0;
    let removedChars = 0;
    for (const [op, text] of diffs) {
      if (op === 1) addedChars += text.length;
      else if (op === -1) removedChars += text.length;
    }
    return {
      chunks: diffs,
      addedChars,
      removedChars,
      hasChanges: addedChars > 0 || removedChars > 0,
    };
  }, [diffOpen, detail, detailVersions, latestVersion, effectiveDiffBaseVerNum]);

  const createSlotMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先在顶部栏新建或选择当前在编刊期");
      const trimmedSection = slotSectionName.trim();
      if (!trimmedSection) throw new Error("请填写所属栏目名");
      const parsedPages = slotType === "cover" ? 1 : Number(slotExpectedPages);
      if (!Number.isInteger(parsedPages) || parsedPages < 1 || parsedPages > 200) {
        throw new Error("预计占页数须为 1～200 之间的整数");
      }
      const trimmedInvitee = slotInviteeName.trim();

      const { data: createdSub, error: subError } = await apiClient.POST("/api/v1/submissions", {
        body: {
          title: trimmedSection,
          author_name: trimmedInvitee || "待定作者",
          status: "draft",
          clean_markdown: "",
        },
      });
      if (subError || !createdSub) throw new Error(extractErrorMessage(subError));

      const { data: createdSlot, error } = await apiClient.POST("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          section_name: trimmedSection,
          slot_type: slotType,
          cover_position: slotType === "cover" ? slotCoverPos : null,
          delivery_structure_mode: slotType === "article" ? slotStructureMode : "standard",
          expected_pages: parsedPages,
          suppress_page_number: slotType === "cover" ? true : slotSuppressPg,
          include_in_toc: slotType === "article" ? slotIncludeToc : false,
          submission_id: createdSub.id,
          designer_id: slotDesignerId || null,
        },
      });
      if (error || !createdSlot) throw new Error(extractErrorMessage(error));

      let inviteUrl: string | null = null;
      let inviteErrorMsg: string | null = null;
      if (alsoCreateInvite) {
        const { data: createdInvite, error: invError } = await apiClient.POST(
          "/api/v1/submission-invites",
          {
            body: {
              invitee_name: trimmedInvitee || null,
              target_section: createdSlot.section_name,
              submission_id: createdSub.id,
              expires_in_days: 14,
              max_uses: 5,
            },
          }
        );
        if (invError || !createdInvite) {
          inviteErrorMsg = extractErrorMessage(invError, "生成约稿链接失败");
        } else {
          inviteUrl = createdInvite.invite_url;
        }
      }

      return { createdSub, createdSlot, inviteUrl, inviteErrorMsg };
    },
    onSuccess: async ({ createdSub, createdSlot, inviteUrl, inviteErrorMsg }) => {
      setCreateSlotOpen(false);
      setSlotSectionName("");
      setSlotType("article");
      setSlotCoverPos("FULL_SPREAD");
      setSlotExpectedPages("2");
      setSlotStructureMode("standard");
      setSlotDesignerId("");
      setSlotSuppressPg(false);
      setSlotIncludeToc(true);
      setSlotInviteeName("");
      setStatusFilter("");

      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
      queryClient.invalidateQueries({ queryKey: ["submission-detail", createdSub.id] });
      queryClient.invalidateQueries({ queryKey: ["submission-invites"] });

      await selectSubmission(createdSub.id);

      if (inviteErrorMsg) {
        toast.warning(
          `已创建坑位与待交稿条目「${createdSlot.section_name}」，但自动生成约稿链接失败（${inviteErrorMsg}），请在右侧重新生成`
        );
      } else if (inviteUrl) {
        const copied = await copyTextToClipboard(inviteUrl);
        toast.success(
          copied
            ? `已创建坑位与待交稿条目「${createdSlot.section_name}」，专属约稿链接已复制`
            : `已创建坑位与待交稿条目「${createdSlot.section_name}」，可在右侧直接复制约稿链接`
        );
      } else {
        toast.success(`已创建坑位与待交稿条目「${createdSlot.section_name}」`);
      }
    },
    onError: (err) => {
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      toast.error(extractErrorMessage(err));
    },
  });

  const updateStatusMutation = useMutation({
    mutationFn: async (nextStatus: "submitted" | "revision_needed" | "under_review" | "rejected") => {
      if (!detail) throw new Error("当前未选中稿件");
      const subId = detail.id;
      const verId = latestVersion?.id ?? null;
      if (
        verId &&
        hasWordSource &&
        canvasTab === "word" &&
        wordViewMode === "onlyoffice" &&
        (onlyOfficeDirtyRef.current || nextStatus === "revision_needed")
      ) {
        const wasDirty = onlyOfficeDirtyRef.current;
        const saved = await triggerOnlyOfficeForceSave(subId, verId);
        if (!saved && wasDirty) {
          throw new Error(
            "同步在线修改失败，已中止状态流转以避免丢失未落盘修改，请先在文档中按 Ctrl+S 保存后重试"
          );
        }
      }
      const { error } = await apiClient.PATCH("/api/v1/submissions/{submission_id}", {
        params: { path: { submission_id: subId } },
        body: { status: nextStatus },
      });
      if (error) throw new Error(extractErrorMessage(error));
      return { subId, nextStatus };
    },
    onSuccess: ({ subId }) => {
      toast.success("稿件三审状态已更新");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", subId] });
      queryClient.invalidateQueries({ queryKey: ["submissions", activePublicationId] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const lockBundleMutation = useMutation({
    mutationFn: async () => {
      if (!detail) throw new Error("当前未选中稿件");
      const subId = detail.id;
      const verId = latestVersion?.id ?? null;
      if (verId && hasWordSource) {
        const wasDirty = onlyOfficeDirtyRef.current;
        const saved = await triggerOnlyOfficeForceSave(subId, verId);
        if (!saved && wasDirty) {
          throw new Error(
            "同步在线修改失败，为避免定稿漏掉最新改动已中止锁定，请先在文档中按 Ctrl+S 保存后重试"
          );
        }
      }
      const { data, error } = await apiClient.POST("/api/v1/submissions/{submission_id}/lock", {
        params: { path: { submission_id: subId } },
        body: { issue_code: "POOL" },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return { subId, data };
    },
    onSuccess: ({ subId }) => {
      toast.success("已终审定稿锁定并生成《排版素材包》ZIP");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", subId] });
      queryClient.invalidateQueries({ queryKey: ["submissions", activePublicationId] });
      queryClient.invalidateQueries({ queryKey: ["submission-onlyoffice-config"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const unlockSubmissionMutation = useMutation({
    mutationFn: async () => {
      if (!detail) throw new Error("当前未选中稿件");
      const subId = detail.id;
      const { data, error } = await apiClient.POST("/api/v1/submissions/{submission_id}/unlock", {
        params: { path: { submission_id: subId } },
        body: { target_status: unlockTargetStatus },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return { subId, updated: data };
    },
    onSuccess: ({ subId, updated }) => {
      const label = updated.status === "revision_needed" ? "退修中" : "审校中";
      toast.success(`已撤回终审定稿锁定，稿件已退回「${label}」`);
      setUnlockOpen(false);
      queryClient.invalidateQueries({ queryKey: ["submission-detail", subId] });
      queryClient.invalidateQueries({ queryKey: ["submissions", activePublicationId] });
      queryClient.invalidateQueries({ queryKey: ["submission-onlyoffice-config"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createInviteMutation = useMutation({
    mutationFn: async () => {
      const parsedDays = Number(invDays);
      if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 180) {
        throw new Error("有效天数须为 1～180 之间的整数");
      }
      const parsedMaxUses = Number(invMaxUses);
      if (!Number.isInteger(parsedMaxUses) || parsedMaxUses < 1 || parsedMaxUses > 500) {
        throw new Error("最大提交 / 修订次数须为 1～500 之间的整数");
      }
      const { data, error } = await apiClient.POST("/api/v1/submission-invites", {
        body: {
          invitee_name: invName.trim() || null,
          target_section: inviteScope ? null : invSection.trim() || null,
          submission_id: inviteScope?.submissionId ?? null,
          expires_in_days: parsedDays,
          max_uses: parsedMaxUses,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async (inv) => {
      const copied = await copyTextToClipboard(inv.invite_url);
      toast.success(
        inviteScope
          ? copied
            ? `已生成《${inviteScope.title}》专属退修链接并复制到剪贴板`
            : `已生成《${inviteScope.title}》专属退修链接，请在下方列表中点击复制`
          : copied
            ? "已生成外部免登约稿链接并复制到剪贴板"
            : "已生成外部免登约稿链接，请在下方列表中点击复制"
      );
      setInvName(
        inviteScope?.authorName && inviteScope.authorName !== "待定作者"
          ? inviteScope.authorName
          : ""
      );
      setInvSection("");
      queryClient.invalidateQueries({ queryKey: ["submission-invites"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const updateInviteMutation = useMutation({
    mutationFn: async ({ inviteId, maxUses }: { inviteId: string; maxUses: number }) => {
      const { data, error } = await apiClient.PATCH("/api/v1/submission-invites/{invite_id}", {
        params: { path: { invite_id: inviteId } },
        body: { max_uses: maxUses },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (updated) => {
      toast.success(`已更新最大提交次数为 ${updated.max_uses} 次`);
      setEditingInviteId(null);
      setEditingMaxUses("");
      queryClient.invalidateQueries({ queryKey: ["submission-invites"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteInviteMutation = useMutation({
    mutationFn: async (inviteId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/submission-invites/{invite_id}", {
        params: { path: { invite_id: inviteId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("约稿链接已删除作废");
      setConfirmDeleteInviteId(null);
      setEditingInviteId(null);
      queryClient.invalidateQueries({ queryKey: ["submission-invites"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const handleDownloadBundle = async (subId: string) => {
    if (downloadingBundle) return;
    setDownloadingBundle(true);
    try {
      const { data, error } = await apiClient.GET("/api/v1/submissions/{submission_id}/bundle-download", {
        params: { path: { submission_id: subId } },
      });
      if (error || !data) {
        toast.error(extractErrorMessage(error, "获取排版素材包下载链接失败"));
        return;
      }
      window.open(data.download_url, "_blank", "noopener,noreferrer");
    } catch (err) {
      toast.error(extractErrorMessage(err, "获取排版素材包下载链接失败"));
    } finally {
      setDownloadingBundle(false);
    }
  };

  const handleDownloadSourceDocx = async (subId: string, versionId: string) => {
    if (downloadingSource) return;
    setDownloadingSource(true);
    try {
      if (hasWordSource && canvasTab === "word" && wordViewMode === "onlyoffice") {
        const wasDirty = onlyOfficeDirtyRef.current;
        const saved = await triggerOnlyOfficeForceSave(subId, versionId);
        if (!saved && wasDirty) {
          const proceed = window.confirm(
            "当前有未保存的在线修改且自动落盘未成功，直接下载可能得到旧版本，是否仍要继续下载？"
          );
          if (!proceed) return;
        }
      }
      const { data, error } = await apiClient.GET(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/source-download",
        {
          params: { path: { submission_id: subId, version_id: versionId } },
        }
      );
      if (error || !data) {
        toast.error(extractErrorMessage(error, "获取 DOCX 下载链接失败"));
        return;
      }
      window.open(data.download_url, "_blank", "noopener,noreferrer");
    } catch (err) {
      toast.error(extractErrorMessage(err, "获取 DOCX 下载链接失败"));
    } finally {
      setDownloadingSource(false);
    }
  };

  const handleDownloadAttachmentsZip = async (
    subId: string,
    versionId: string,
    title: string,
    versionNum: number,
    attachmentCount: number
  ) => {
    if (downloadingAttachmentsZip) return;
    setDownloadingAttachmentsZip(true);
    try {
      const fallback = `${title || "manuscript"}_v${versionNum}_配图(${attachmentCount}张).zip`;
      await apiDownloadFile(
        `/api/v1/submissions/${subId}/versions/${versionId}/attachments-zip`,
        fallback
      );
      toast.success("已开始下载全部原始配图 ZIP");
    } catch (err) {
      toast.error(extractErrorMessage(err, "打包下载配图失败"));
    } finally {
      setDownloadingAttachmentsZip(false);
    }
  };

  const handleSwitchCanvasTab = async (tab: "word" | "media") => {
    if (tab === canvasTab) return;
    if (canvasTab === "word" && tab === "media") {
      const canLeave = await ensureOnlyOfficeSavedBeforeLeave(
        "正在同步当前稿件未保存修改后再切换至配图与体检...",
        "当前稿件在 OnlyOffice 中有未保存修改且自动落盘未成功，切换至「配图与体检」将关闭编辑器并可能丢失未保存内容，是否继续？"
      );
      if (!canLeave) return;
    }
    setCanvasTab(tab);
  };

  const handleSwitchWordViewMode = async (mode: "onlyoffice" | "ms") => {
    if (mode === wordViewMode) return;
    if (mode === "ms" && wordViewMode === "onlyoffice" && detail && latestVersion) {
      const canLeave = await ensureOnlyOfficeSavedBeforeLeave(
        "正在同步最新修改后再切换 MS 预览...",
        "当前有未保存修改且自动落盘未成功，切到 MS 预览可能看到旧版本，是否继续？"
      );
      if (!canLeave) return;
      setWordViewMode("ms");
      // Refresh detail so MS preview always gets the newest presigned URL after OnlyOffice edits
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail.id] });
      return;
    }
    setWordViewMode(mode);
  };

  const handleMobileBackToList = async () => {
    const canLeave = await ensureOnlyOfficeSavedBeforeLeave(
      "正在自动同步当前稿件未保存修改...",
      "当前稿件在 OnlyOffice 中有未保存修改且自动落盘未成功，返回列表将关闭编辑器，确定返回吗？"
    );
    if (!canLeave) return;
    setMobileView("list");
  };

  const handleSelectStatusFilter = async (nextStatus: string) => {
    if (isMobile && mobileView === "detail") {
      const canLeave = await ensureOnlyOfficeSavedBeforeLeave(
        "正在自动同步当前稿件未保存修改...",
        "当前稿件在 OnlyOffice 中有未保存修改且自动落盘未成功，切换筛选并返回列表将关闭编辑器，确定继续吗？"
      );
      if (!canLeave) return;
      setStatusFilter(nextStatus);
      setMobileView("list");
      return;
    }
    setStatusFilter(nextStatus);
  };

  const countByStatus = (st: string) =>
    st ? allSubs.filter((s) => s.status === st).length : allSubs.length;

  const listPanelBody = (
    <>
      {filteredSubs.map((s) => {
        const st = SUBMISSION_STATUS_META[s.status] ?? SUBMISSION_STATUS_META.submitted;
        const estP = estimatePages(s.latest_word_count);
        return (
          <button
            key={s.id}
            type="button"
            onClick={() => void selectSubmission(s.id)}
            className={cn(
              "w-full text-left px-3.5 py-3 hover:bg-secondary/50 transition-colors cursor-pointer space-y-1.5",
              activeSubId === s.id && "bg-accent/65 border-l-2 border-primary"
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <span className="font-semibold text-base line-clamp-1">{s.title}</span>
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-xs font-medium shrink-0",
                  st.className
                )}
              >
                {st.label}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="truncate">{s.author_name}</span>
              <span className="tabular-nums shrink-0">
                {s.latest_version_num
                  ? `${(s.latest_word_count ?? 0).toLocaleString()}字 ≈ ${estP}P · v${s.latest_version_num}`
                  : "等待作者交稿"}
              </span>
            </div>
          </button>
        );
      })}
      {filteredSubs.length === 0 && (
        <div className="py-12 text-center text-sm text-muted-foreground">
          当前筛选状态下暂无稿件
        </div>
      )}
    </>
  );

  const detailTopBar = detail ? (
    <div className="px-3.5 sm:px-5 py-2.5 sm:py-3 border-b border-border bg-card flex flex-wrap items-center justify-between gap-2.5 shrink-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <h2 className="font-editorial text-lg sm:text-xl font-bold truncate">{detail.title}</h2>
          <span
            className={cn(
              "rounded-full px-2.5 py-0.5 text-xs font-medium shrink-0",
              (SUBMISSION_STATUS_META[detail.status] ?? SUBMISSION_STATUS_META.submitted).className
            )}
          >
            {(SUBMISSION_STATUS_META[detail.status] ?? SUBMISSION_STATUS_META.submitted).label}
          </span>
        </div>
        <div className="text-sm text-muted-foreground tabular-nums mt-0.5">
          作者：{detail.author_name}
          {detail.author_contact ? ` (${detail.author_contact})` : ""}
          {latestVersion
            ? ` · v${latestVersion.version_num} · ${latestVersion.word_count.toLocaleString()}字 ≈ ${estimatePages(latestVersion.word_count)}P · 配图 ${latestVersion.attachments_meta.length} 张`
            : " · 尚未收到作者交稿（已关联当前刊期坑位）"}
        </div>
      </div>

      {/* Unified Editorial Action Bar */}
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        {!latestVersion ? (
          isEditor && (
            <Button
              size="sm"
              onClick={() => openSubmissionInviteDialog(detail)}
              title="查看或生成仅绑定本稿件的专属约稿链接"
            >
              <Link2 className="h-3.5 w-3.5" /> 约稿/退修链接
            </Button>
          )
        ) : detail.status === "text_locked" ? (
          <>
            {detail.asset_package_key && (
              <Button
                size="sm"
                disabled={downloadingBundle}
                onClick={() => void handleDownloadBundle(detail.id)}
              >
                {downloadingBundle ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}{" "}
                下载《排版素材包》ZIP
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!hasWordSource || downloadingSource}
              onClick={() => void handleDownloadSourceDocx(detail.id, latestVersion.id)}
              title={hasWordSource ? "下载当前最新版本真 .docx 文件" : "当前版本无 Word 原稿"}
            >
              {downloadingSource ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )}{" "}
              下载 DOCX
            </Button>
            {isEditor && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => openSubmissionInviteDialog(detail)}
                title="查看或生成仅绑定本稿件的专属约稿/退修链接"
              >
                <Link2 className="h-3.5 w-3.5" /> 约稿/退修链接
              </Button>
            )}
            {isChief && (
              <Button
                size="sm"
                variant="outline"
                className="border-amber-300 text-amber-800 hover:bg-amber-50 hover:text-amber-900 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/50"
                onClick={() => {
                  setUnlockTargetStatus("under_review");
                  setUnlockOpen(true);
                }}
                title="主编权限：撤回终审定稿锁定并重新开放编辑或作者退修"
              >
                <LockOpen className="h-3.5 w-3.5" /> 解锁定稿
              </Button>
            )}
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={!hasWordSource || downloadingSource}
              onClick={() => void handleDownloadSourceDocx(detail.id, latestVersion.id)}
              title={hasWordSource ? "下载当前最新版本真 .docx 文件" : "当前版本无 Word 原稿"}
            >
              {downloadingSource ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )}{" "}
              下载 DOCX
            </Button>
            {isEditor && detail.status === "submitted" && (
              <Button
                size="sm"
                variant="secondary"
                disabled={updateStatusMutation.isPending || forcingSave}
                onClick={() => updateStatusMutation.mutate("under_review")}
              >
                <Check className="h-3.5 w-3.5" /> 通过初审
              </Button>
            )}
            {isEditor && detail.status === "revision_needed" && (
              <Button
                size="sm"
                variant="secondary"
                disabled={updateStatusMutation.isPending || forcingSave}
                onClick={() => updateStatusMutation.mutate("under_review")}
                title="将稿件从退修中收回编辑部继续审校（同时锁定外部作者在线编辑权限）"
              >
                <Check className="h-3.5 w-3.5" /> 转回审校中
              </Button>
            )}
            {isEditor && detail.status !== "revision_needed" && (
              <Button
                size="sm"
                variant="outline"
                disabled={updateStatusMutation.isPending || forcingSave}
                onClick={() => updateStatusMutation.mutate("revision_needed")}
              >
                <RotateCcw className="h-3.5 w-3.5" /> 退修作者
              </Button>
            )}
            {isEditor && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => openSubmissionInviteDialog(detail)}
                title="查看或生成仅绑定本稿件的专属约稿/退修链接"
              >
                <Link2 className="h-3.5 w-3.5" /> 约稿/退修链接
              </Button>
            )}
            {isChief && (
              <Button
                size="sm"
                onClick={() => lockBundleMutation.mutate()}
                disabled={lockBundleMutation.isPending || forcingSave}
              >
                <Lock className="h-3.5 w-3.5" />{" "}
                {lockBundleMutation.isPending
                  ? "锁定打包中..."
                  : "终审定稿并打《排版素材包》"}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  ) : null;

  // Full-width 2-Tab Editorial Stage (elevates smoothly to 100vw × 100vh in fullscreen without remounting OnlyOffice)
  const editorStage = detail ? (
    !latestVersion ? (
      <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5">
        <div className="rounded-2xl border border-dashed border-border bg-card p-6 sm:p-8 space-y-5 max-w-3xl">
          <div className="flex items-start gap-3.5">
            <div className="h-11 w-11 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Link2 className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h3 className="font-editorial text-xl font-bold">等待外部作者提交首版原稿</h3>
              <p className="text-sm text-muted-foreground leading-relaxed">
                该条目已与当前刊期坑位完成绑定。将下方专属免登交稿链接发给作者后，作者上传的{" "}
                <code className="font-mono">.docx</code> 原稿与高清配图将自动回填至此并转为「待初审 v1」，同时自动同步至电子落版总控台。
              </p>
            </div>
          </div>

          {detailInvitesQuery.isLoading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在查询本稿专属交稿链接...
            </div>
          ) : detailInvitesQuery.isError ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
              <span>加载本稿约稿链接失败：{extractErrorMessage(detailInvitesQuery.error)}</span>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs shrink-0"
                onClick={() => detailInvitesQuery.refetch()}
              >
                重试
              </Button>
            </div>
          ) : (detailInvitesQuery.data ?? []).length > 0 ? (
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                本稿专属免登交稿链接（{(detailInvitesQuery.data ?? []).length}）
              </div>
              {(detailInvitesQuery.data ?? []).map((inv) => (
                <div
                  key={inv.id}
                  className="rounded-xl border border-border bg-background/70 p-3 flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-mono text-xs text-foreground truncate">
                      {inv.invite_url}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      已用 {inv.used_count} / {inv.max_uses} 次 · 有效期至{" "}
                      {formatDateTime(inv.expires_at)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        const copied = await copyTextToClipboard(inv.invite_url);
                        if (copied) {
                          toast.success("已复制本稿专属交稿链接");
                        } else {
                          toast.error("复制失败，请手动选中链接复制");
                        }
                      }}
                    >
                      <Copy className="h-3.5 w-3.5" /> 复制链接
                    </Button>
                    <Button size="sm" variant="outline" asChild>
                      <a href={inv.invite_url} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="h-3.5 w-3.5" /> 打开交稿页
                      </a>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            isEditor && (
              <div className="pt-1">
                <Button size="sm" onClick={() => openSubmissionInviteDialog(detail)}>
                  <Link2 className="h-4 w-4" /> 生成本稿专属免登交稿链接
                </Button>
              </div>
            )
          )}
        </div>
      </div>
    ) : (
      <div
        className={cn(
          isFullscreen
            ? "fixed inset-0 z-40 w-screen h-screen bg-background flex flex-col p-2.5 sm:p-3 gap-2.5 overflow-hidden"
            : "flex-1 min-h-0 flex flex-col overflow-hidden p-3.5 sm:p-4 gap-3"
        )}
      >
        {/* Minimalist 2-Tab Bar + Mode Switcher + Diff + Fullscreen Controls */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {/* Fullscreen Context Pill */}
            {isFullscreen && (
              <span className="hidden md:inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-sm font-editorial font-bold max-w-[240px] truncate">
                《{detail.title}》
                <span className="font-mono text-xs text-muted-foreground font-normal">
                  v{latestVersion.version_num}
                </span>
              </span>
            )}

            {/* 2-Tab Main Switcher */}
            <div className="inline-flex items-center rounded-lg border border-border bg-secondary/60 p-0.5 gap-0.5">
              <button
                type="button"
                onClick={() => void handleSwitchCanvasTab("word")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                  canvasTab === "word"
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <FilePenLine className="h-3.5 w-3.5" />
                <span>在线审校 (Word)</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSwitchCanvasTab("media")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                  canvasTab === "media"
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <ImageIcon className="h-3.5 w-3.5" />
                <span>配图与体检</span>
                <span className="rounded-full bg-secondary px-1.5 py-0.5 text-xs font-mono leading-none text-foreground/80">
                  {latestAttachments.length}
                </span>
                {latestPreflightReport.length > 0 && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-xs font-mono leading-none font-semibold",
                      preflightErrorCount > 0
                        ? "bg-red-100 text-red-700 dark:bg-red-950/80 dark:text-red-300"
                        : "bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300"
                    )}
                    title={`${latestPreflightReport.length} 条文稿/配图预检告警`}
                  >
                    <AlertTriangle className="h-3 w-3" />
                    {latestPreflightReport.length}
                  </span>
                )}
              </button>
            </div>

            {/* Word Sub-mode Pill: [ OnlyOffice 编辑 | MS 预览 ] */}
            {canvasTab === "word" && hasWordSource && (
              <div className="inline-flex items-center rounded-lg border border-border bg-secondary/45 p-0.5 gap-0.5">
                <button
                  type="button"
                  onClick={() => void handleSwitchWordViewMode("onlyoffice")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                    wordViewMode === "onlyoffice"
                      ? "bg-primary text-primary-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  OnlyOffice 编辑
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchWordViewMode("ms")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                    wordViewMode === "ms"
                      ? "bg-primary text-primary-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Eye className="h-3.5 w-3.5" /> MS 预览
                </button>
              </div>
            )}

            {/* Live Save Indicator for OnlyOffice */}
            {canvasTab === "word" && wordViewMode === "onlyoffice" && hasWordSource && (
              <span className="hidden lg:inline-flex items-center gap-1 text-xs text-muted-foreground">
                {forcingSave ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin text-primary" />
                    正在强制同步最新修改...
                  </>
                ) : onlyOfficeDirty ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                    有未保存修改（自动同步中 / Ctrl+S 立即落盘）
                  </>
                ) : detail.status === "text_locked" ? (
                  <>
                    <Lock className="h-3 w-3" /> 已定稿只读
                  </>
                ) : (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    实时同步就绪
                  </>
                )}
              </span>
            )}
          </div>

          {/* Right Toolbar Actions: Eye-Care Dark (MS only) | Version Diff | Fullscreen */}
          <div className="flex flex-wrap items-center gap-1.5">
            {canvasTab === "word" && wordViewMode === "ms" && hasWordSource && (
              <Button
                type="button"
                size="sm"
                variant={msDarkFilter ? "secondary" : "outline"}
                className="h-8 text-xs"
                onClick={() => setMsDarkFilter((v) => !v)}
                title="切换 MS 预览器护眼暗色滤镜"
              >
                {msDarkFilter ? (
                  <>
                    <Sun className="h-3.5 w-3.5" /> 退出护眼暗色
                  </>
                ) : (
                  <>
                    <Moon className="h-3.5 w-3.5" /> 护眼暗色
                  </>
                )}
              </Button>
            )}

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              onClick={() => setDiffOpen(true)}
              title="查看各版本纯文本红绿逐字差异"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" /> 历史版本对比 ({detailVersions.length})
            </Button>

            <Button
              type="button"
              size="sm"
              variant={isFullscreen ? "secondary" : "outline"}
              className="h-8 text-xs"
              onClick={() => setIsFullscreen((v) => !v)}
              title={isFullscreen ? "退出全屏审校 (Esc)" : "全屏铺满整个视窗审校"}
            >
              {isFullscreen ? (
                <>
                  <Minimize2 className="h-3.5 w-3.5" /> 退出全屏 (Esc)
                </>
              ) : (
                <>
                  <Maximize2 className="h-3.5 w-3.5" /> 全屏审校
                </>
              )}
            </Button>
          </div>
        </div>

        {/* Full-Height Active Tab Canvas */}
        {canvasTab === "word" ? (
          !hasWordSource ? (
            <div className="flex-1 min-h-0 flex flex-col rounded-xl border border-border bg-card overflow-hidden">
              <div className="shrink-0 border-b border-border bg-secondary/40 px-4 py-2 text-xs text-muted-foreground flex items-center justify-between gap-2">
                <span>该稿件未附带 .docx Word 原稿，当前展示纯文本只读视图</span>
                <span>如需在线 Word 审校，请让作者通过约稿链接上传 .docx 原稿</span>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto p-5 text-base leading-relaxed whitespace-pre-wrap font-serif">
                {latestVersion.clean_markdown || "（正文为空）"}
              </div>
            </div>
          ) : wordViewMode === "onlyoffice" ? (
            onlyOfficeConfigQuery.isPending ? (
              <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
                <Loader2 className="h-7 w-7 animate-spin text-primary" />
                <div className="text-sm font-medium">正在签发 OnlyOffice 安全编辑会话...</div>
              </div>
            ) : onlyOfficeConfigQuery.isError ? (
              <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-card/60 p-6 text-center">
                <AlertTriangle className="h-8 w-8 text-destructive" />
                <div className="text-sm font-medium text-destructive">
                  获取 OnlyOffice 配置失败：{extractErrorMessage(onlyOfficeConfigQuery.error)}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onlyOfficeConfigQuery.refetch()}
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> 重试
                  </Button>
                  <Button size="sm" onClick={() => void handleSwitchWordViewMode("ms")}>
                    <Eye className="h-3.5 w-3.5" /> 切换至 MS 预览
                  </Button>
                </div>
              </div>
            ) : (
              <OnlyOfficeEditor
                submissionId={detail.id}
                versionId={latestVersion.id}
                documentServerUrl={onlyOfficeConfigQuery.data.document_server_url}
                config={onlyOfficeConfigQuery.data.config}
                documentKey={onlyOfficeConfigQuery.data.document_key}
                onDirtyChange={(dirty) => {
                  onlyOfficeDirtyRef.current = dirty;
                  setOnlyOfficeDirty(dirty);
                }}
                onDocumentSaved={() => {
                  queryClient.invalidateQueries({ queryKey: ["submission-detail", detail.id] });
                  queryClient.invalidateQueries({ queryKey: ["submissions", activePublicationId] });
                }}
                onRetry={() => onlyOfficeConfigQuery.refetch()}
                onFallbackMsPreview={() => void handleSwitchWordViewMode("ms")}
                onHistoryClose={async () => {
                  await onlyOfficeConfigQuery.refetch();
                }}
              />
            )
          ) : (
            /* MS Office Online High-Fidelity Read-Only Preview + Optional Eye-Care Dark Filter */
            <div className="relative flex-1 min-h-0 flex flex-col rounded-xl border border-border bg-card overflow-hidden shadow-xs">
              {msPreviewLoading && (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-card/95 backdrop-blur-xs p-6 text-center">
                  <Loader2 className="h-7 w-7 animate-spin text-primary" />
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">
                      正在通过 Microsoft Office Online 加载高保真对照预览...
                    </div>
                    <div className="text-xs text-muted-foreground">
                      适用于核对极复杂的 Word 公式与微软原生排版；编辑改字请切回「OnlyOffice 编辑」
                    </div>
                  </div>
                </div>
              )}
              {msPreviewUrl && (
                <iframe
                  key={msPreviewUrl}
                  src={msPreviewUrl}
                  title={`${detail.title} MS 对照预览`}
                  style={
                    msDarkFilter
                      ? { filter: "invert(0.88) hue-rotate(180deg) contrast(0.95)" }
                      : undefined
                  }
                  className="w-full h-full flex-1 border-0 bg-white transition-[filter] duration-200"
                  onLoad={() => setMsPreviewLoading(false)}
                />
              )}
            </div>
          )
        ) : (
          /* Tab 2: Original High-Res Images Gallery & Deduplicated Collapsible Preflight */
          <div className="flex-1 min-h-0 overflow-y-auto space-y-4 pr-0.5">
            {/* Preflight Summary Section */}
            <div className="rounded-xl border border-border bg-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold flex items-center gap-1.5">
                  <AlertTriangle className="h-4 w-4 text-primary shrink-0" />
                  文稿与配图预检结果
                </div>
                {latestPreflightReport.length === 0 ? (
                  <Badge variant="success" className="text-xs">
                    <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> 全部预检通过
                  </Badge>
                ) : (
                  <Badge
                    variant={preflightErrorCount > 0 ? "destructive" : "warning"}
                    className="text-xs tabular-nums"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 mr-1" /> 共{" "}
                    {latestPreflightReport.length} 条告警
                  </Badge>
                )}
              </div>

              {latestPreflightReport.length === 0 ? (
                <div className="rounded-lg border border-emerald-200/80 bg-emerald-50/60 dark:border-emerald-900/60 dark:bg-emerald-950/25 px-3.5 py-2.5 text-sm text-emerald-900 dark:text-emerald-200 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>字数、占位符与全部配图清晰度均通过自动预检。</span>
                </div>
              ) : (
                <div className="space-y-2">
                  {groupedPreflight.map((group) => {
                    const isError = group.level === "ERROR";
                    const isFoldable = group.items.length >= 2;
                    const isExpanded = Boolean(expandedPreflightGroups[group.key]);

                    if (!isFoldable) {
                      const f = group.items[0];
                      return (
                        <div
                          key={group.key}
                          className={cn(
                            "rounded-lg border px-3 py-2 text-sm flex items-start justify-between gap-2",
                            isError
                              ? "border-red-200 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30"
                              : "border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30"
                          )}
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div>
                              <span className="font-semibold mr-1.5">
                                [{String(f.location ?? "体检")}]
                              </span>
                              <span>{String(f.message ?? "")}</span>
                            </div>
                            {group.suggestion && (
                              <div className="text-xs text-muted-foreground">
                                建议：{group.suggestion}
                              </div>
                            )}
                          </div>
                          <Badge
                            variant={isError ? "destructive" : "warning"}
                            className="shrink-0"
                          >
                            {group.level}
                          </Badge>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={group.key}
                        className={cn(
                          "rounded-lg border overflow-hidden",
                          isError
                            ? "border-red-200 bg-red-50/65 dark:border-red-900/60 dark:bg-red-950/25"
                            : "border-amber-200 bg-amber-50/65 dark:border-amber-900/60 dark:bg-amber-950/25"
                        )}
                      >
                        <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-2 flex-wrap">
                              <Badge
                                variant={isError ? "destructive" : "warning"}
                                className="text-xs"
                              >
                                {group.level}
                              </Badge>
                              <span className="text-sm font-semibold text-foreground">
                                {group.title}
                              </span>
                            </div>
                            {group.suggestion && (
                              <div className="text-xs text-muted-foreground">
                                建议：{group.suggestion}
                              </div>
                            )}
                          </div>

                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs bg-card/85 shrink-0"
                            onClick={() =>
                              setExpandedPreflightGroups((prev) => ({
                                ...prev,
                                [group.key]: !prev[group.key],
                              }))
                            }
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" /> 收起详情
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" /> 展开详情 (
                                {group.items.length})
                              </>
                            )}
                          </Button>
                        </div>

                        {isExpanded && (
                          <div className="max-h-60 overflow-y-auto border-t border-border/70 bg-card/90 divide-y divide-border/60">
                            {group.items.map((item, idx) => (
                              <div
                                key={`${group.key}-${idx}`}
                                className="px-3.5 py-2 text-xs flex items-start justify-between gap-2"
                              >
                                <div className="min-w-0 leading-relaxed">
                                  <span className="font-semibold text-foreground mr-1.5">
                                    [{String(item.location ?? `#${idx + 1}`)}]
                                  </span>
                                  <span className="text-muted-foreground">
                                    {String(item.message ?? "")}
                                  </span>
                                </div>
                                <span className="font-mono text-muted-foreground shrink-0">
                                  #{idx + 1}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Original High-Res Images Gallery */}
            <div className="rounded-xl border border-border bg-card p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="text-sm font-semibold flex items-center gap-1.5">
                    <ImageIcon className="h-4 w-4 text-primary shrink-0" />
                    原始高清配图画廊（{latestAttachments.length} 张）
                  </div>
                  {latestAttachments.length > 0 && (
                    <span className="text-xs text-muted-foreground hidden sm:inline">
                      点击缩略图放大预览（支持 ← / → 切换）
                    </span>
                  )}
                </div>
                {latestAttachments.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    disabled={downloadingAttachmentsZip}
                    onClick={() =>
                      void handleDownloadAttachmentsZip(
                        detail.id,
                        latestVersion.id,
                        detail.title,
                        latestVersion.version_num,
                        latestAttachments.length
                      )
                    }
                  >
                    {downloadingAttachmentsZip ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> 打包中...
                      </>
                    ) : (
                      <>
                        <Download className="h-3.5 w-3.5" /> 下载全部配图 (ZIP)
                      </>
                    )}
                  </Button>
                )}
              </div>

              {latestAttachments.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                  {latestAttachments.map((att, idx) => {
                    const w = Number(att.width ?? 0);
                    const h = Number(att.height ?? 0);
                    const maxEdge = Math.max(w, h);
                    const hasDims = maxEdge > 0;
                    const lowRes = hasDims && maxEdge < 1200;
                    const filename = String(att.filename ?? "image");
                    const previewUrl =
                      typeof att.preview_url === "string" && att.preview_url ? att.preview_url : "";
                    const downloadUrl =
                      typeof att.download_url === "string" && att.download_url
                        ? att.download_url
                        : previewUrl;
                    const imgKey = `${latestVersion.id}-${idx}-${String(att.file_key ?? filename)}`;
                    const isBroken = Boolean(brokenPreviewKeys[imgKey]);
                    const caption = typeof att.caption === "string" ? att.caption.trim() : "";

                    return (
                      <div
                        key={imgKey}
                        className="rounded-xl border border-border bg-background/60 overflow-hidden flex flex-col hover:border-primary/45 transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => setLightboxIdx(idx)}
                          className="group relative aspect-[16/10] w-full bg-neutral-100 border-b border-border/70 overflow-hidden flex items-center justify-center cursor-zoom-in p-1"
                          title={`点击放大预览：${filename}`}
                        >
                          {previewUrl && !isBroken ? (
                            <>
                              <img
                                src={previewUrl}
                                alt={filename}
                                loading="lazy"
                                onError={() =>
                                  setBrokenPreviewKeys((prev) => ({ ...prev, [imgKey]: true }))
                                }
                                className="w-full h-full object-contain bg-neutral-100 transition-transform duration-200 group-hover:scale-[1.03]"
                              />
                              <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors flex items-center justify-center">
                                <span className="opacity-0 group-hover:opacity-100 transition-opacity inline-flex items-center gap-1 rounded-full bg-black/70 text-white px-2.5 py-1 text-xs font-medium shadow-sm">
                                  <ZoomIn className="h-3.5 w-3.5" /> 预览大图
                                </span>
                              </div>
                            </>
                          ) : (
                            <div className="flex flex-col items-center justify-center gap-1 text-muted-foreground p-3 text-center">
                              <ImageIcon className="h-6 w-6 opacity-50" />
                              <span className="text-xs">暂不支持内嵌预览</span>
                            </div>
                          )}
                          <Badge
                            variant={!hasDims ? "secondary" : lowRes ? "destructive" : "success"}
                            className="absolute top-2 right-2 text-xs shadow-xs"
                          >
                            {!hasDims ? "尺寸未知" : lowRes ? "低清" : "达标"}
                          </Badge>
                        </button>

                        <div className="p-2.5 text-sm space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium truncate" title={filename}>
                              {filename}
                            </span>
                            {downloadUrl && (
                              <a
                                href={downloadUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="rounded p-1 text-muted-foreground hover:text-primary hover:bg-accent transition-colors shrink-0"
                                title="下载原始高清图"
                                aria-label={`下载原始高清图 ${filename}`}
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                            )}
                          </div>
                          <div className="font-mono text-xs text-muted-foreground">
                            {hasDims ? `${w}×${h}px` : "尺寸未知"} · {String(att.mode ?? "RGB")} ·{" "}
                            {formatBytes(Number(att.file_size ?? 0))}
                          </div>
                          {caption && (
                            <div
                              className="text-xs text-muted-foreground line-clamp-1"
                              title={caption}
                            >
                              图注：{caption}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-sm text-muted-foreground py-4">本版本未附带配图文件</div>
              )}
            </div>
          </div>
        )}
      </div>
    )
  ) : null;

  return (
    <div className="h-full flex flex-col">
      {/* Top Filter & Action Toolbar */}
      <div className="min-h-12 shrink-0 border-b border-border bg-card/60 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 overflow-x-auto max-w-full pb-0.5 sm:pb-0 whitespace-nowrap">
          {[
            { k: "", label: "全部" },
            { k: "draft", label: "待交稿" },
            { k: "submitted", label: "待初审" },
            { k: "under_review", label: "审校中" },
            { k: "revision_needed", label: "退修中" },
            { k: "text_locked", label: "终审定稿" },
          ].map((item) => (
            <button
              key={item.k}
              type="button"
              onClick={() => void handleSelectStatusFilter(item.k)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium transition-colors cursor-pointer shrink-0",
                statusFilter === item.k
                  ? "bg-primary text-primary-foreground"
                  : "bg-secondary/70 text-muted-foreground hover:text-foreground"
              )}
            >
              <span>{item.label}</span>
              <span className="font-mono text-xs opacity-80">{countByStatus(item.k)}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {isEditor && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-sm"
              onClick={openGlobalInviteDialog}
            >
              <Link2 className="h-3.5 w-3.5" /> 约稿链接
            </Button>
          )}
          {isEditor && (
            <Button size="sm" className="h-8 text-sm" onClick={() => setCreateSlotOpen(true)}>
              <Plus className="h-3.5 w-3.5" /> 新建坑位
            </Button>
          )}
        </div>
      </div>

      {/* Loading / Error / Zero Dead-End Empty State */}
      {subsQuery.isLoading ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-muted-foreground">
          <Loader2 className="h-7 w-7 animate-spin text-primary" />
          <div className="text-sm">正在加载文稿池...</div>
        </div>
      ) : subsQuery.isError ? (
        <div className="flex-1 flex items-center justify-center p-4 sm:p-8">
          <div className="max-w-md text-center rounded-2xl border border-destructive/30 bg-card p-6 sm:p-8 space-y-3">
            <div className="mx-auto h-11 w-11 rounded-xl bg-destructive/10 text-destructive flex items-center justify-center">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <h2 className="font-editorial text-xl font-bold">加载投稿列表失败</h2>
            <p className="text-sm text-muted-foreground">
              {extractErrorMessage(subsQuery.error, "请检查网络连接后重试")}
            </p>
            <Button size="sm" variant="outline" onClick={() => subsQuery.refetch()}>
              <RotateCcw className="h-3.5 w-3.5" /> 重新加载
            </Button>
          </div>
        </div>
      ) : allSubs.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-4 sm:p-8">
          <div className="max-w-lg text-center rounded-2xl border border-dashed border-border bg-card p-6 sm:p-8 space-y-4">
            <div className="mx-auto h-12 w-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <FileText className="h-6 w-6" />
            </div>
            <h2 className="font-editorial text-2xl font-bold">当前刊物文稿池为空</h2>
            <p className="text-sm text-muted-foreground leading-relaxed">
              可在当前刊期新建栏目坑位并顺带生成外部作者免登约稿链接，作者提交的 .docx 原稿与高清配图将自动汇入此处审校。
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              {isEditor && (
                <Button onClick={() => setCreateSlotOpen(true)}>
                  <Plus className="h-4 w-4" /> 新建坑位 / 约稿
                </Button>
              )}
              {isEditor && (
                <Button variant="outline" onClick={openGlobalInviteDialog}>
                  <Link2 className="h-4 w-4" /> 管理约稿链接
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : isMobile ? (
        /* Mobile Portrait Master ↔ Detail Navigation */
        mobileView === "list" || (!detail && !detailQuery.isLoading && !detailQuery.isError) ? (
          <div className="flex-1 min-h-0 overflow-y-auto bg-card/50 divide-y divide-border/70">
            {listPanelBody}
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="shrink-0 border-b border-border bg-secondary/40 px-3 py-1.5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void handleMobileBackToList()}
                className="inline-flex items-center gap-1 text-sm font-medium text-primary cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" /> 返回列表
              </button>
            </div>
            {detailQuery.isLoading ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground p-6">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
                <div className="text-sm">正在加载稿件详情...</div>
              </div>
            ) : detailQuery.isError ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <AlertTriangle className="h-7 w-7 text-destructive" />
                <div className="text-sm text-destructive">
                  加载稿件详情失败：{extractErrorMessage(detailQuery.error)}
                </div>
                <Button size="sm" variant="outline" onClick={() => detailQuery.refetch()}>
                  <RotateCcw className="h-3.5 w-3.5" /> 重试
                </Button>
              </div>
            ) : (
              <>
                {detailTopBar}
                {editorStage}
              </>
            )}
          </div>
        )
      ) : (
        /* Desktop Fluid Resizable Master-Detail Split Workspace (24% : 76%, 100% full-width Word stage) */
        <ResizablePanelGroup
          storageId="sophora-submissions-outer"
          orientation="horizontal"
          className="flex-1 min-h-0"
        >
          <ResizablePanel
            id="subs-list"
            defaultSize="24%"
            minSize="17%"
            maxSize="38%"
            className="bg-card/50 overflow-y-auto divide-y divide-border/70"
          >
            {listPanelBody}
          </ResizablePanel>

          <ResizableHandle />

          <ResizablePanel
            id="subs-detail"
            defaultSize="76%"
            minSize="58%"
            className="flex flex-col min-w-0 overflow-hidden"
          >
            {detailQuery.isLoading ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 text-muted-foreground">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
                <div className="text-sm">正在加载稿件详情...</div>
              </div>
            ) : detailQuery.isError ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
                <AlertTriangle className="h-7 w-7 text-destructive" />
                <div className="text-sm text-destructive">
                  加载稿件详情失败：{extractErrorMessage(detailQuery.error)}
                </div>
                <Button size="sm" variant="outline" onClick={() => detailQuery.refetch()}>
                  <RotateCcw className="h-3.5 w-3.5" /> 重试
                </Button>
              </div>
            ) : detail ? (
              <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                {detailTopBar}
                {editorStage}
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
                请选择左侧稿件开始三审校对
              </div>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Historical Version Plain-Text Diff Modal */}
      <Dialog open={diffOpen} onOpenChange={setDiffOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <ArrowLeftRight className="h-4.5 w-4.5 text-primary" />
              <span>历史版本纯文本差异对比</span>
              {detail && (
                <span className="text-sm font-normal text-muted-foreground truncate">
                  《{detail.title}》
                </span>
              )}
            </DialogTitle>
            <DialogDescription>
              使用逐字差异比对快速核对各版本正文增删（绿色为新增，红色删除线为移除）；如需文档级排版对比，也可在 OnlyOffice 顶部「协作 → 比较」中使用。
            </DialogDescription>
          </DialogHeader>

          {!latestVersion || detailVersions.length < 2 ? (
            <div className="rounded-xl border border-dashed border-border py-12 text-center text-sm text-muted-foreground">
              当前仅有 {detailVersions.length} 个版本（v{latestVersion?.version_num ?? 1}），作者上传新修订版后即可在此查看红绿逐字差异高亮。
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-muted-foreground">基准版本：</span>
                  <select
                    value={effectiveDiffBaseVerNum ?? ""}
                    onChange={(e) => setDiffBaseVerNum(Number(e.target.value))}
                    className="h-8 rounded border border-input bg-card px-2 font-mono text-xs"
                    aria-label="选择对比基准版本"
                  >
                    {detailVersions.slice(1).map((v) => (
                      <option key={v.id} value={v.version_num}>
                        v{v.version_num} ({formatDateTime(v.created_at)})
                      </option>
                    ))}
                  </select>
                  <span className="font-mono text-muted-foreground">
                    → 最新版 v{latestVersion.version_num}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-xs font-mono">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-emerald-300 dark:bg-emerald-800" />
                    新增 +{diffResult?.addedChars ?? 0}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2.5 w-2.5 rounded-xs bg-red-300 dark:bg-red-800" />
                    删除 -{diffResult?.removedChars ?? 0}
                  </span>
                </div>
              </div>

              {diffResult && !diffResult.hasChanges && (
                <div className="rounded-lg border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
                  两个版本的纯文本内容完全一致（本次修订可能仅涉及排版样式、Word 批注或配图调整）。
                </div>
              )}

              <div className="max-h-[60dvh] overflow-y-auto rounded-xl border border-border bg-card p-4 sm:p-5 text-base leading-relaxed whitespace-pre-wrap font-serif">
                {(diffResult?.chunks ?? []).map(([op, text], i) => {
                  if (op === 1) {
                    return (
                      <ins
                        key={i}
                        className="bg-emerald-200/75 dark:bg-emerald-900/60 text-emerald-950 dark:text-emerald-200 no-underline px-0.5 rounded"
                      >
                        {text}
                      </ins>
                    );
                  }
                  if (op === -1) {
                    return (
                      <del
                        key={i}
                        className="bg-red-200/75 dark:bg-red-900/60 text-red-950 dark:text-red-200 px-0.5 rounded"
                      >
                        {text}
                      </del>
                    );
                  }
                  return <span key={i}>{text}</span>;
                })}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Attachment Image Lightbox Preview Dialog */}
      <Dialog
        open={Boolean(activeLightboxAtt)}
        onOpenChange={(open) => {
          if (!open) setLightboxIdx(null);
        }}
      >
        <DialogContent className="max-w-4xl">
          {activeLightboxAtt &&
            (() => {
              const w = Number(activeLightboxAtt.width ?? 0);
              const h = Number(activeLightboxAtt.height ?? 0);
              const maxEdge = Math.max(w, h);
              const hasDims = maxEdge > 0;
              const lowRes = hasDims && maxEdge < 1200;
              const filename = String(activeLightboxAtt.filename ?? "image");
              const previewUrl =
                typeof activeLightboxAtt.preview_url === "string"
                  ? activeLightboxAtt.preview_url
                  : "";
              const downloadUrl =
                typeof activeLightboxAtt.download_url === "string" &&
                activeLightboxAtt.download_url
                  ? activeLightboxAtt.download_url
                  : previewUrl;
              const imgKey = `${latestVersion?.id ?? ""}-${lightboxIdx}-${String(
                activeLightboxAtt.file_key ?? filename
              )}`;
              const isBroken = Boolean(brokenPreviewKeys[imgKey]);
              const caption =
                typeof activeLightboxAtt.caption === "string"
                  ? activeLightboxAtt.caption.trim()
                  : "";

              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="flex flex-wrap items-center gap-2 pr-8">
                      <span className="truncate">{filename}</span>
                      <Badge variant={!hasDims ? "secondary" : lowRes ? "destructive" : "success"}>
                        {!hasDims ? "尺寸未知" : lowRes ? "低清警示 (<1200px)" : "清晰度达标"}
                      </Badge>
                      {latestAttachments.length > 1 && lightboxIdx !== null && (
                        <span className="text-xs font-mono font-normal text-muted-foreground">
                          {lightboxIdx + 1} / {latestAttachments.length}
                        </span>
                      )}
                    </DialogTitle>
                    <DialogDescription className="font-mono">
                      {hasDims ? `${w}×${h}px` : "尺寸未知"} ·{" "}
                      {String(activeLightboxAtt.mode ?? "RGB")} ·{" "}
                      {formatBytes(Number(activeLightboxAtt.file_size ?? 0))}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="relative rounded-xl border border-border bg-neutral-100 flex items-center justify-center min-h-[260px] max-h-[70dvh] overflow-hidden p-3 sm:p-5">
                    {previewUrl && !isBroken ? (
                      <img
                        src={previewUrl}
                        alt={filename}
                        onError={() =>
                          setBrokenPreviewKeys((prev) => ({ ...prev, [imgKey]: true }))
                        }
                        className="max-h-[64dvh] max-w-full w-auto h-auto object-contain bg-neutral-100 rounded-lg shadow-sm"
                      />
                    ) : (
                      <div className="py-12 text-center space-y-2 text-muted-foreground">
                        <ImageIcon className="h-10 w-10 mx-auto opacity-45" />
                        <div className="text-sm">该图片格式暂不支持浏览器内嵌预览</div>
                        <div className="text-xs">可点击下方按钮下载原始高清文件本地查验</div>
                      </div>
                    )}

                    {latestAttachments.length > 1 && (
                      <>
                        <Button
                          type="button"
                          size="icon"
                          variant="secondary"
                          className="absolute left-2 sm:left-3 top-1/2 -translate-y-1/2 h-9 w-9 rounded-full shadow-md opacity-90 hover:opacity-100"
                          onClick={() =>
                            setLightboxIdx((i) =>
                              i === null
                                ? 0
                                : (i - 1 + latestAttachments.length) % latestAttachments.length
                            )
                          }
                          title="上一张 (←)"
                          aria-label="上一张配图"
                        >
                          <ChevronLeft className="h-5 w-5" />
                        </Button>
                        <Button
                          type="button"
                          size="icon"
                          variant="secondary"
                          className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 h-9 w-9 rounded-full shadow-md opacity-90 hover:opacity-100"
                          onClick={() =>
                            setLightboxIdx((i) =>
                              i === null ? 0 : (i + 1) % latestAttachments.length
                            )
                          }
                          title="下一张 (→)"
                          aria-label="下一张配图"
                        >
                          <ChevronRight className="h-5 w-5" />
                        </Button>
                      </>
                    )}
                  </div>

                  {caption && (
                    <div className="text-sm text-muted-foreground bg-secondary/40 rounded-lg px-3 py-2">
                      图注：{caption}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {previewUrl && (
                      <Button variant="outline" size="sm" asChild>
                        <a href={previewUrl} target="_blank" rel="noopener noreferrer">
                          <ExternalLink className="h-3.5 w-3.5" /> 新标签页打开原图
                        </a>
                      </Button>
                    )}
                    {downloadUrl && (
                      <Button size="sm" asChild>
                        <a href={downloadUrl} target="_blank" rel="noopener noreferrer">
                          <Download className="h-3.5 w-3.5" /> 下载原始高清图
                        </a>
                      </Button>
                    )}
                  </div>
                </>
              );
            })()}
        </DialogContent>
      </Dialog>

      {/* Create Issue Slot (+ Optional Commission Invite) Dialog */}
      <Dialog open={createSlotOpen} onOpenChange={setCreateSlotOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>新建刊期坑位 / 约稿</DialogTitle>
            <DialogDescription>
              {activeIssue
                ? `将在当前在编刊期「${activeIssue.name} (${activeIssue.issue_code})」中新增坑位并自动重算全刊页码。`
                : "请先在顶部上下文栏新建或选择一个在编刊期。"}
            </DialogDescription>
          </DialogHeader>

          {!activeIssueId ? (
            <div className="rounded-xl border border-amber-300/70 bg-amber-50/75 dark:border-amber-800/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <span>当前未选中任何刊期，请先在顶部栏切换或新建刊期后再创建坑位。</span>
            </div>
          ) : (
            <form
              className="space-y-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                createSlotMutation.mutate();
              }}
            >
              <div>
                <Label>所属栏目名 *</Label>
                <Input
                  required
                  placeholder="例如：风物志 / 卷首语 / 封面故事 / 总目录"
                  value={slotSectionName}
                  onChange={(e) => setSlotSectionName(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label>坑位类型 *</Label>
                  <select
                    value={slotType}
                    onChange={(e) => applySlotTypeDefaults(e.target.value as SlotType)}
                    className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                  >
                    <option value="article">正文栏目 (Article)</option>
                    <option value="cover">外封坑位 (Cover)</option>
                    <option value="front_matter">前置功能页 (占页不印码)</option>
                    <option value="toc">目录坑位 (TOC)</option>
                  </select>
                </div>

                {slotType === "cover" ? (
                  <div>
                    <Label>外封位置</Label>
                    <select
                      value={slotCoverPos}
                      onChange={(e) => setSlotCoverPos(e.target.value as CoverPos)}
                      className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                    >
                      <option value="FULL_SPREAD">FULL_SPREAD（封四+书脊+封一）</option>
                      <option value="C1">C1（封一）</option>
                      <option value="C2">C2（封二）</option>
                      <option value="C3">C3（封三）</option>
                      <option value="C4">C4（封四）</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <Label>
                      {slotType === "article" && slotStructureMode === "p1_blank_p2_cond_cover"
                        ? "正文基础页数（P3 起，触发 P2 +1P）*"
                        : "预计占页数 *"}
                    </Label>
                    <Input
                      type="number"
                      min={1}
                      max={200}
                      required
                      value={slotExpectedPages}
                      onChange={(e) => setSlotExpectedPages(e.target.value)}
                    />
                  </div>
                )}
              </div>

              {slotType === "article" && (
                <div>
                  <Label>交稿结构规范</Label>
                  <select
                    value={slotStructureMode}
                    onChange={(e) =>
                      setSlotStructureMode(e.target.value as DeliveryStructureMode)
                    }
                    className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                  >
                    <option value="standard">标准直排（按完整页数直接拼入）</option>
                    <option value="p1_blank_p2_cond_cover">
                      含 P1 留空与 P2 条件封面跨页（P3 起右页正文）
                    </option>
                  </select>
                  {slotStructureMode === "p1_blank_p2_cond_cover" && (
                    <p className="text-xs text-muted-foreground mt-1">
                      美编需交付完整 {Math.max(1, Number(slotExpectedPages) || 1) + 2}P（含 P1 留空与 P2
                      过渡封面）；合刊时自动剥离 P1，并根据前文奇偶性决定是否保留 P2 (+1P)。
                    </p>
                  )}
                </div>
              )}

              <div>
                <Label>指派美编（可选）</Label>
                <select
                  value={slotDesignerId}
                  onChange={(e) => setSlotDesignerId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">暂不指派</option>
                  {(membersQuery.data ?? []).map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.display_name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="rounded-xl border border-border bg-secondary/35 p-3.5 space-y-2.5">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={alsoCreateInvite}
                    onChange={(e) => setAlsoCreateInvite(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                  />
                  <div className="text-sm leading-snug">
                    <div className="font-medium text-foreground">
                      同时生成免登约稿链接并复制
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      自动预设栏目为「{slotSectionName.trim() || "上方所填栏目名"}」（默认 14 天有效 · 5 次提交额度）
                    </div>
                  </div>
                </label>

                {alsoCreateInvite && (
                  <div className="pl-6">
                    <Input
                      placeholder="约稿对象备注（可选，例如：特约作者-林先生）"
                      value={slotInviteeName}
                      onChange={(e) => setSlotInviteeName(e.target.value)}
                      className="h-8 text-sm bg-card"
                    />
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCreateSlotOpen(false)}
                >
                  取消
                </Button>
                <Button type="submit" disabled={createSlotMutation.isPending}>
                  {createSlotMutation.isPending ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" /> 创建中...
                    </>
                  ) : alsoCreateInvite ? (
                    <>
                      <Link2 className="h-4 w-4" /> 创建坑位并复制约稿链接
                    </>
                  ) : (
                    <>
                      <Plus className="h-4 w-4" /> 确认新建坑位
                    </>
                  )}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Invite Generator & Management Dialog (Global or Single-Submission Scoped) */}
      <Dialog
        open={inviteOpen}
        onOpenChange={(open) => {
          setInviteOpen(open);
          if (!open) {
            setInviteScope(null);
            setEditingInviteId(null);
            setEditingMaxUses("");
            setConfirmDeleteInviteId(null);
          }
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {inviteScope ? "本稿专属约稿 / 退修链接" : "生成免登约稿链接"}
            </DialogTitle>
            <DialogDescription>
              {inviteScope
                ? "生成的链接将直接绑定当前稿件，作者打开后即可回看最新版本并免登上传修订稿。"
                : "外部作者无需注册账号，凭链接直接提交 .docx 原稿与高清原图；退修时沿用同一链接上传修订版。"}
            </DialogDescription>
          </DialogHeader>

          {inviteScope && (
            <div className="rounded-lg border border-primary/25 bg-primary/5 px-3.5 py-2.5 flex items-center justify-between gap-2 text-sm">
              <div className="flex items-center gap-2 min-w-0">
                <FileText className="h-4 w-4 text-primary shrink-0" />
                <span className="font-semibold truncate">《{inviteScope.title}》</span>
              </div>
              <span className="text-xs text-muted-foreground shrink-0">
                作者：{inviteScope.authorName}
              </span>
            </div>
          )}

          <form
            className="grid grid-cols-1 sm:grid-cols-2 gap-3 pb-4 border-b border-border"
            onSubmit={(e) => {
              e.preventDefault();
              createInviteMutation.mutate();
            }}
          >
            <div className={cn(inviteScope && "sm:col-span-2")}>
              <Label>约稿对象备注</Label>
              <Input
                placeholder="例如：特约作者-林先生"
                value={invName}
                onChange={(e) => setInvName(e.target.value)}
              />
            </div>
            {!inviteScope && (
              <div>
                <Label>预设栏目</Label>
                <Input
                  placeholder="例如：风物志"
                  value={invSection}
                  onChange={(e) => setInvSection(e.target.value)}
                />
              </div>
            )}
            <div>
              <Label>有效天数</Label>
              <Input
                type="number"
                min={1}
                max={180}
                value={invDays}
                onChange={(e) => setInvDays(e.target.value)}
              />
            </div>
            <div>
              <Label>最大提交 / 修订次数</Label>
              <Input
                type="number"
                min={1}
                max={500}
                value={invMaxUses}
                onChange={(e) => setInvMaxUses(e.target.value)}
              />
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <Button type="submit" size="sm" disabled={createInviteMutation.isPending}>
                <Link2 className="h-4 w-4" />{" "}
                {inviteScope ? "生成并复制本稿退修链接" : "生成并复制免登链接"}
              </Button>
            </div>
          </form>

          {/* Existing Invites Section */}
          <div className="space-y-2.5 pt-1">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-foreground">
                {inviteScope ? "本稿已生成的链接" : "已生成的链接"} (
                {(invitesQuery.data ?? []).length})
              </h4>
              <span className="text-xs text-muted-foreground">
                支持随时调整提交次数、预览交稿页或作废链接
              </span>
            </div>

            <div className="space-y-2.5 max-h-80 overflow-y-auto pr-0.5">
              {invitesQuery.isLoading ? (
                <div className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground flex items-center justify-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" /> 正在加载约稿链接...
                </div>
              ) : invitesQuery.isError ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 py-6 px-4 text-center space-y-2">
                  <div className="text-sm text-destructive">
                    加载约稿链接失败：{extractErrorMessage(invitesQuery.error)}
                  </div>
                  <Button size="sm" variant="outline" onClick={() => invitesQuery.refetch()}>
                    <RotateCcw className="h-3.5 w-3.5" /> 重试
                  </Button>
                </div>
              ) : (invitesQuery.data ?? []).length === 0 ? (
                <div className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
                  {inviteScope
                    ? "本稿暂无专属约稿或退修链接，可点击上方一键生成"
                    : "暂无已生成的免登约稿链接"}
                </div>
              ) : (
                (invitesQuery.data ?? []).map((inv) => {
                  const isExpired = new Date(inv.expires_at).getTime() < Date.now();
                  const isExhausted = inv.used_count >= inv.max_uses;
                  const isBound = Boolean(inv.submission_id);
                  const isEditing = editingInviteId === inv.id;
                  const isConfirmingDelete = confirmDeleteInviteId === inv.id;

                  const statusBadge = isExpired
                    ? { label: "已过期", variant: "destructive" as const }
                    : isExhausted
                      ? { label: "已用尽", variant: "warning" as const }
                      : isBound
                        ? { label: "已绑定稿件", variant: "success" as const }
                        : { label: "未交稿", variant: "secondary" as const };

                  return (
                    <div
                      key={inv.id}
                      className="rounded-xl border border-border bg-card/70 p-3 space-y-2 text-sm"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold truncate">
                              {inv.invitee_name || "未命名约稿"}
                              {!inviteScope && ` · ${inv.target_section || "不限栏目"}`}
                            </span>
                            <Badge variant={statusBadge.variant} className="text-xs shrink-0">
                              {statusBadge.label}
                            </Badge>
                          </div>

                          {!inviteScope && inv.submission_id && (
                            <button
                              type="button"
                              onClick={() => {
                                setInviteOpen(false);
                                setStatusFilter("");
                                void selectSubmission(inv.submission_id!);
                              }}
                              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline cursor-pointer max-w-full"
                              title="关闭弹窗并定位至该稿件"
                            >
                              <FileText className="h-3.5 w-3.5 shrink-0" />
                              <span className="truncate">
                                绑定稿件：《{inv.submission_title || "查看关联稿件"}》
                              </span>
                            </button>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            onClick={async () => {
                              const copied = await copyTextToClipboard(inv.invite_url);
                              if (copied) {
                                toast.success("已复制约稿链接");
                              } else {
                                toast.error("复制失败，请手动选中链接复制");
                              }
                            }}
                          >
                            <Copy className="h-3 w-3" /> 复制
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            asChild
                          >
                            <a
                              href={inv.invite_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="新标签页预览该免登交稿页"
                            >
                              <ExternalLink className="h-3 w-3" /> 打开
                            </a>
                          </Button>
                          {isConfirmingDelete ? (
                            <div className="inline-flex items-center gap-1">
                              <Button
                                size="sm"
                                variant="destructive"
                                className="h-7 px-2 text-xs"
                                disabled={deleteInviteMutation.isPending}
                                onClick={() => deleteInviteMutation.mutate(inv.id)}
                              >
                                {deleteInviteMutation.isPending ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  "确认删除"
                                )}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 w-7 p-0"
                                onClick={() => setConfirmDeleteInviteId(null)}
                                title="取消删除"
                              >
                                <X className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                              onClick={() => {
                                setEditingInviteId(null);
                                setConfirmDeleteInviteId(inv.id);
                              }}
                              title="删除并作废该约稿链接"
                            >
                              <Trash2 className="h-3.5 w-3.5" /> 删除
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="font-mono text-xs text-muted-foreground truncate">
                        {inv.invite_url}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
                        {isEditing ? (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>已用 {inv.used_count} / 上限</span>
                            <Input
                              type="number"
                              min={Math.max(1, inv.used_count)}
                              max={500}
                              value={editingMaxUses}
                              onChange={(e) => setEditingMaxUses(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  const nextVal = Number(editingMaxUses);
                                  const minAllowed = Math.max(1, inv.used_count);
                                  if (
                                    !Number.isInteger(nextVal) ||
                                    nextVal < minAllowed ||
                                    nextVal > 500
                                  ) {
                                    toast.error(`最大次数须为 ${minAllowed}～500 之间的整数`);
                                    return;
                                  }
                                  updateInviteMutation.mutate({
                                    inviteId: inv.id,
                                    maxUses: nextVal,
                                  });
                                } else if (e.key === "Escape") {
                                  setEditingInviteId(null);
                                }
                              }}
                              className="h-7 w-20 px-2 font-mono text-xs"
                              autoFocus
                            />
                            <span>次</span>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs font-mono"
                              onClick={() => {
                                const cur = Number(editingMaxUses) || inv.max_uses;
                                setEditingMaxUses(String(Math.min(500, cur + 5)));
                              }}
                            >
                              +5
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              disabled={updateInviteMutation.isPending}
                              onClick={() => {
                                const nextVal = Number(editingMaxUses);
                                const minAllowed = Math.max(1, inv.used_count);
                                if (
                                  !Number.isInteger(nextVal) ||
                                  nextVal < minAllowed ||
                                  nextVal > 500
                                ) {
                                  toast.error(`最大次数须为 ${minAllowed}～500 之间的整数`);
                                  return;
                                }
                                updateInviteMutation.mutate({
                                  inviteId: inv.id,
                                  maxUses: nextVal,
                                });
                              }}
                            >
                              <Check className="h-3 w-3" /> 保存
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0"
                              onClick={() => setEditingInviteId(null)}
                              title="取消"
                            >
                              <X className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 flex-wrap tabular-nums">
                            <span>
                              已用 <strong className="text-foreground">{inv.used_count}</strong> /{" "}
                              <strong className="text-foreground">{inv.max_uses}</strong> 次
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteInviteId(null);
                                setEditingInviteId(inv.id);
                                setEditingMaxUses(String(inv.max_uses));
                              }}
                              className="inline-flex items-center justify-center rounded p-1 text-muted-foreground hover:text-primary hover:bg-accent transition-colors cursor-pointer"
                              title="修改最大提交次数"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              disabled={updateInviteMutation.isPending || inv.max_uses >= 500}
                              onClick={() =>
                                updateInviteMutation.mutate({
                                  inviteId: inv.id,
                                  maxUses: Math.min(500, inv.max_uses + 5),
                                })
                              }
                              className="rounded border border-border bg-secondary/60 px-1.5 py-0.5 font-mono text-xs leading-none text-foreground hover:border-primary hover:text-primary transition-colors cursor-pointer disabled:opacity-50"
                              title="一键增加 5 次额度"
                            >
                              +5
                            </button>
                          </div>
                        )}

                        <span className="tabular-nums">
                          有效期至 {formatDateTime(inv.expires_at)}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Chief Editor Unlock Finalized Submission Confirmation Dialog */}
      <Dialog open={unlockOpen} onOpenChange={setUnlockOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <LockOpen className="h-4.5 w-4.5 text-amber-600 dark:text-amber-400" />
              确认解锁终审定稿？
            </DialogTitle>
            <DialogDescription>
              解锁后《{detail?.title}》将恢复 OnlyOffice 在线 Word 编辑与外部作者重传权限，旧版《排版素材包》将失效，修订完成后需重新终审定稿打包。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="rounded-lg border border-amber-300/75 bg-amber-50/75 dark:border-amber-800/70 dark:bg-amber-950/35 p-3 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2 leading-relaxed">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <span>
                如美编已下载旧《排版素材包》开始排版，请在重新定稿后通知美编同步最新文稿。
              </span>
            </div>

            <div className="space-y-2">
              <Label>解锁后流转状态</Label>
              <div className="grid grid-cols-1 gap-2">
                <label
                  className={cn(
                    "flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer transition-colors",
                    unlockTargetStatus === "under_review"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-secondary/40"
                  )}
                >
                  <input
                    type="radio"
                    name="unlock-target"
                    checked={unlockTargetStatus === "under_review"}
                    onChange={() => setUnlockTargetStatus("under_review")}
                    className="mt-0.5 accent-primary"
                  />
                  <div className="text-sm">
                    <div className="font-medium">退回「审校中」</div>
                    <div className="text-xs text-muted-foreground">
                      编辑部直接在 OnlyOffice 中继续修改正文与修订批注，随后重新定稿
                    </div>
                  </div>
                </label>

                <label
                  className={cn(
                    "flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer transition-colors",
                    unlockTargetStatus === "revision_needed"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-secondary/40"
                  )}
                >
                  <input
                    type="radio"
                    name="unlock-target"
                    checked={unlockTargetStatus === "revision_needed"}
                    onChange={() => setUnlockTargetStatus("revision_needed")}
                    className="mt-0.5 accent-primary"
                  />
                  <div className="text-sm">
                    <div className="font-medium">退回「退修中」</div>
                    <div className="text-xs text-muted-foreground">
                      允许外部作者凭本稿专属退修链接重新上传修订版 .docx 原稿
                    </div>
                  </div>
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setUnlockOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                disabled={unlockSubmissionMutation.isPending}
                onClick={() => unlockSubmissionMutation.mutate()}
              >
                {unlockSubmissionMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> 解锁中...
                  </>
                ) : (
                  <>
                    <LockOpen className="h-4 w-4" /> 确认解锁定稿
                  </>
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
