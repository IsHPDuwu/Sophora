import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import DiffMatchPatch from "diff-match-patch";
import {
  AlertTriangle,
  ArrowLeft,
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
  FileText,
  GitCompare,
  Image as ImageIcon,
  Link2,
  Loader2,
  Lock,
  LockOpen,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  Plus,
  RotateCcw,
  Send,
  Trash2,
  X,
  ZoomIn,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiDownloadFile, extractErrorMessage } from "@/lib/api";
import { cn, formatBytes, formatDateTime, SUBMISSION_STATUS_META } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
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

function markdownToBasicHtml(md: string): string {
  return md
    .split(/\n\n+/)
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) return "";
      if (trimmed.startsWith("### ")) return `<h3>${trimmed.slice(4)}</h3>`;
      if (trimmed.startsWith("## ")) return `<h2>${trimmed.slice(3)}</h2>`;
      if (trimmed.startsWith("# ")) return `<h1>${trimmed.slice(2)}</h1>`;
      return `<p>${trimmed.replace(/\n/g, "<br/>")}</p>`;
    })
    .join("");
}

function htmlToCleanText(htmlStr: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlStr, "text/html");
  const blocks: string[] = [];
  doc.body.childNodes.forEach((node) => {
    const el = node as HTMLElement;
    const txt = (el.textContent ?? "").trim();
    if (!txt) return;
    const tag = el.tagName?.toLowerCase();
    if (tag === "h1") blocks.push(`# ${txt}`);
    else if (tag === "h2") blocks.push(`## ${txt}`);
    else if (tag === "h3") blocks.push(`### ${txt}`);
    else blocks.push(txt);
  });
  return blocks.join("\n\n");
}

function estimatePages(words: number | null | undefined): number {
  if (!words || words <= 0) return 1;
  return Math.max(1, Math.ceil(words / 1200));
}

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
    const suggestion = typeof f.suggestion === "string" && f.suggestion.trim() ? f.suggestion.trim() : null;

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
  const { activePublicationId, activeIssueId } = useAppStore();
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
  const [mobileDetailTab, setMobileDetailTab] = useState<"content" | "comments">("content");
  const [canvasTab, setCanvasTab] = useState<"edit" | "preview" | "annotated" | "diff" | "media">(
    "edit"
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [annotatedIframeLoading, setAnnotatedIframeLoading] = useState(false);
  const [downloadingSource, setDownloadingSource] = useState(false);
  const [downloadingAnnotated, setDownloadingAnnotated] = useState(false);
  const [downloadingAttachmentsZip, setDownloadingAttachmentsZip] = useState(false);
  const [expandedPreflightGroups, setExpandedPreflightGroups] = useState<Record<string, boolean>>(
    {}
  );
  const [diffBaseVerNum, setDiffBaseVerNum] = useState<number | null>(null);
  const [revisionNotes, setRevisionNotes] = useState("");
  const [commentText, setCommentText] = useState("");
  const [commentParaIdx, setCommentParaIdx] = useState("");
  const [commentQuote, setCommentQuote] = useState("");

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
    setEditingInviteId(null);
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
    setInvName(sub.author_name || "");
    setInvSection("");
    setEditingInviteId(null);
    setConfirmDeleteInviteId(null);
    setInviteOpen(true);
  };

  // React to deep-link URL params (?submissionId=... / ?action=new-invite)
  useEffect(() => {
    const paramSubId = searchParams.get("submissionId");
    const action = searchParams.get("action");
    if (paramSubId) {
      setSelectedId(paramSubId);
      setStatusFilter("");
      setMobileView("detail");
    }
    if (action === "new-invite" && isEditor) {
      setInviteScope(null);
      setInvName("");
      setInvSection("");
      setInviteOpen(true);
      searchParams.delete("action");
      setSearchParams(searchParams, { replace: true });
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
    if (nextType !== "article") setSlotStructureMode("standard");
    if (nextType === "cover") {
      setSlotExpectedPages("1");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (!slotSectionName) setSlotSectionName("跨页外封");
    } else if (nextType === "front_matter") {
      setSlotExpectedPages("2");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (!slotSectionName) setSlotSectionName("扉页与版权页");
    } else if (nextType === "toc") {
      setSlotExpectedPages("2");
      setSlotSuppressPg(true);
      setSlotIncludeToc(false);
      if (!slotSectionName) setSlotSectionName("总目录");
    } else {
      setSlotExpectedPages("2");
      setSlotSuppressPg(false);
      setSlotIncludeToc(true);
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

  const selectSubmission = (id: string) => {
    setSelectedId(id);
    setMobileView("detail");
    const next = new URLSearchParams(searchParams);
    next.set("submissionId", id);
    setSearchParams(next, { replace: true });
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
  const latestComments = latestVersion?.comments ?? [];
  const sourceFileUrl = latestVersion?.source_file_url ?? null;
  const hasWordSource = Boolean(sourceFileUrl);
  const isDocxSource = Boolean(latestVersion?.source_file_key?.toLowerCase().endsWith(".docx"));
  const officePreviewUrl = sourceFileUrl
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(sourceFileUrl)}`
    : null;

  const commentsFingerprint = useMemo(
    () =>
      latestComments
        .map((c) => `${c.id}:${c.paragraph_index ?? ""}:${c.is_resolved ? 1 : 0}`)
        .join("|"),
    [latestComments]
  );

  const annotatedDocxQuery = useQuery({
    queryKey: [
      "submission-annotated-docx",
      detail?.id ?? "none",
      latestVersion?.id ?? "none",
      commentsFingerprint,
    ],
    enabled: Boolean(detail && latestVersion && isDocxSource && canvasTab === "annotated"),
    staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await apiClient.GET(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/annotated-docx",
        {
          params: { path: { submission_id: detail!.id, version_id: latestVersion!.id } },
        }
      );
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const annotatedOfficeUrl = annotatedDocxQuery.data?.preview_url
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(
        annotatedDocxQuery.data.preview_url
      )}`
    : null;

  useEffect(() => {
    if (annotatedOfficeUrl) {
      setAnnotatedIframeLoading(true);
    } else {
      setAnnotatedIframeLoading(false);
    }
  }, [annotatedOfficeUrl]);

  const showCommentsSidebar = Boolean(detail && latestVersion && canvasTab === "edit");

  useEffect(() => {
    if (!showCommentsSidebar && mobileDetailTab === "comments") {
      setMobileDetailTab("content");
    }
  }, [showCommentsSidebar, mobileDetailTab]);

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

  const editor = useEditor({
    extensions: [StarterKit],
    content: "",
    editable: isEditor && detail?.status !== "text_locked",
  });

  useEffect(() => {
    if (editor && latestVersion) {
      editor.setEditable(isEditor && detail?.status !== "text_locked");
      editor.commands.setContent(markdownToBasicHtml(latestVersion.clean_markdown));
      if (detailVersions.length > 1) {
        setDiffBaseVerNum(detailVersions[1].version_num);
      } else {
        setDiffBaseVerNum(null);
      }
      setCanvasTab("edit");
      setPreviewLoading(false);
      setExpandedPreflightGroups({});
      setLightboxIdx(null);
      setBrokenPreviewKeys({});
    }
  }, [editor, latestVersion?.id, detail?.status, isEditor]);

  const latestAttachments = latestVersion?.attachments_meta ?? [];
  const latestPreflightReport = latestVersion?.preflight_report ?? [];
  const preflightErrorCount = useMemo(
    () => latestPreflightReport.filter((f) => String(f.level ?? "").toUpperCase() === "ERROR").length,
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
      if (e.key === "ArrowLeft") {
        setLightboxIdx((i) =>
          i === null ? null : (i - 1 + latestAttachments.length) % latestAttachments.length
        );
      } else if (e.key === "ArrowRight") {
        setLightboxIdx((i) => (i === null ? null : (i + 1) % latestAttachments.length));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxIdx, latestAttachments.length]);

  const diffChunks = useMemo(() => {
    if (!detail || !latestVersion || !diffBaseVerNum) return null;
    const baseVer = detailVersions.find((v) => v.version_num === diffBaseVerNum);
    if (!baseVer) return null;
    const dmp = new DiffMatchPatch();
    const diffs = dmp.diff_main(baseVer.clean_markdown, latestVersion.clean_markdown);
    dmp.diff_cleanupSemantic(diffs);
    return diffs;
  }, [detail, detailVersions, latestVersion, diffBaseVerNum]);

  const createSlotMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先在顶部栏新建或选择当前在编刊期");
      const trimmedSection = slotSectionName.trim();
      if (!trimmedSection) throw new Error("请填写所属栏目名");
      const trimmedInvitee = slotInviteeName.trim();

      // 1. Create a placeholder "draft" (待交稿) submission so the article immediately appears in /submissions
      const { data: createdSub, error: subError } = await apiClient.POST("/api/v1/submissions", {
        body: {
          title: trimmedSection,
          author_name: trimmedInvitee || "待定作者",
          status: "draft",
          clean_markdown: "",
        },
      });
      if (subError || !createdSub) throw new Error(extractErrorMessage(subError));

      // 2. Create the IssueSlot in Flatplan bound directly to this submission
      const { data: createdSlot, error } = await apiClient.POST("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          section_name: trimmedSection,
          slot_type: slotType,
          cover_position: slotType === "cover" ? slotCoverPos : null,
          delivery_structure_mode: slotType === "article" ? slotStructureMode : "standard",
          expected_pages: Number(slotExpectedPages) || 1,
          suppress_page_number: slotType === "cover" ? true : slotSuppressPg,
          include_in_toc: slotType === "article" ? slotIncludeToc : false,
          submission_id: createdSub.id,
          designer_id: slotDesignerId || null,
        },
      });
      if (error || !createdSlot) throw new Error(extractErrorMessage(error));

      // 3. Optionally generate an exclusive invite link bound directly to this submission
      let inviteUrl: string | null = null;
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
          throw new Error(`坑位与待交稿条目已创建，但生成约稿链接失败：${extractErrorMessage(invError)}`);
        }
        inviteUrl = createdInvite.invite_url;
      }

      return { createdSub, createdSlot, inviteUrl };
    },
    onSuccess: async ({ createdSub, createdSlot, inviteUrl }) => {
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
      selectSubmission(createdSub.id);

      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
      queryClient.invalidateQueries({ queryKey: ["submission-detail", createdSub.id] });
      queryClient.invalidateQueries({ queryKey: ["submission-invites"] });

      if (inviteUrl) {
        let copied = false;
        try {
          await navigator.clipboard.writeText(inviteUrl);
          copied = true;
        } catch {
          copied = false;
        }
        toast.success(
          copied
            ? `已创建坑位与待交稿条目「${createdSlot.section_name}」，专属约稿链接已复制`
            : `已创建坑位与待交稿条目「${createdSlot.section_name}」，可在右侧直接复制约稿链接`
        );
      } else {
        toast.success(`已创建坑位与待交稿条目「${createdSlot.section_name}」`);
      }
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const saveNewVersionMutation = useMutation({
    mutationFn: async () => {
      if (!detail || !editor) throw new Error("未加载文稿");
      const md = htmlToCleanText(editor.getHTML());
      const { data, error } = await apiClient.POST("/api/v1/submissions/{submission_id}/versions", {
        params: { path: { submission_id: detail.id } },
        body: {
          clean_markdown: md,
          editor_notes: revisionNotes.trim() || null,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (updated) => {
      toast.success(`已保存修订版本 v${updated.latest_version_num}`);
      setRevisionNotes("");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const updateStatusMutation = useMutation({
    mutationFn: async (nextStatus: "submitted" | "revision_needed" | "under_review" | "rejected") => {
      if (!detail) return;
      const { error } = await apiClient.PATCH("/api/v1/submissions/{submission_id}", {
        params: { path: { submission_id: detail.id } },
        body: { status: nextStatus },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("稿件三审状态已更新");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const lockBundleMutation = useMutation({
    mutationFn: async () => {
      if (!detail) return;
      const { data, error } = await apiClient.POST("/api/v1/submissions/{submission_id}/lock", {
        params: { path: { submission_id: detail.id } },
        body: { issue_code: "POOL" },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已终审定稿锁定并生成《排版素材包》ZIP");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const unlockSubmissionMutation = useMutation({
    mutationFn: async () => {
      if (!detail) return;
      const { data, error } = await apiClient.POST("/api/v1/submissions/{submission_id}/unlock", {
        params: { path: { submission_id: detail.id } },
        body: { target_status: unlockTargetStatus },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (updated) => {
      const label = updated?.status === "revision_needed" ? "退修中" : "审校中";
      toast.success(`已撤回终审定稿锁定，稿件已退回「${label}」`);
      setUnlockOpen(false);
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const addCommentMutation = useMutation({
    mutationFn: async () => {
      if (!detail || !latestVersion || !commentText.trim()) return;
      const { error } = await apiClient.POST(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/comments",
        {
          params: { path: { submission_id: detail.id, version_id: latestVersion.id } },
          body: {
            paragraph_index: commentParaIdx ? Number(commentParaIdx) : null,
            quote_text: commentQuote.trim() || null,
            comment: commentText.trim(),
          },
        }
      );
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已添加段落审校批注");
      setCommentText("");
      setCommentParaIdx("");
      setCommentQuote("");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const toggleCommentMutation = useMutation({
    mutationFn: async (commentId: string) => {
      const { error } = await apiClient.PATCH("/api/v1/submissions/comments/{comment_id}/toggle", {
        params: { path: { comment_id: commentId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
    },
  });

  const createInviteMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/submission-invites", {
        body: {
          invitee_name: invName.trim() || null,
          target_section: inviteScope ? null : invSection.trim() || null,
          submission_id: inviteScope?.submissionId ?? null,
          expires_in_days: Number(invDays) || 14,
          max_uses: Number(invMaxUses) || 5,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async (inv) => {
      await navigator.clipboard.writeText(inv.invite_url).catch(() => {});
      toast.success(
        inviteScope
          ? `已生成《${inviteScope.title}》专属退修链接并复制到剪贴板`
          : "已生成外部免登约稿链接并复制到剪贴板"
      );
      setInvName(inviteScope?.authorName ?? "");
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
    const { data, error } = await apiClient.GET("/api/v1/submissions/{submission_id}/bundle-download", {
      params: { path: { submission_id: subId } },
    });
    if (error || !data) {
      toast.error(extractErrorMessage(error));
      return;
    }
    window.open(data.download_url, "_blank", "noopener,noreferrer");
  };

  const handleDownloadSourceDocx = async (subId: string, versionId: string) => {
    setDownloadingSource(true);
    try {
      const { data, error } = await apiClient.GET(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/source-download",
        {
          params: { path: { submission_id: subId, version_id: versionId } },
        }
      );
      if (error || !data) {
        toast.error(extractErrorMessage(error));
        return;
      }
      window.open(data.download_url, "_blank", "noopener,noreferrer");
    } finally {
      setDownloadingSource(false);
    }
  };

  const handleDownloadAnnotatedDocx = async (subId: string, versionId: string) => {
    setDownloadingAnnotated(true);
    try {
      const { data, error } = await apiClient.GET(
        "/api/v1/submissions/{submission_id}/versions/{version_id}/annotated-docx",
        {
          params: { path: { submission_id: subId, version_id: versionId } },
        }
      );
      if (error || !data) {
        toast.error(extractErrorMessage(error));
        return;
      }
      window.open(data.download_url, "_blank", "noopener,noreferrer");
    } finally {
      setDownloadingAnnotated(false);
    }
  };

  const handleDownloadAttachmentsZip = async (subId: string, versionId: string) => {
    setDownloadingAttachmentsZip(true);
    try {
      const fallback = `${detail?.title || "manuscript"}_v${latestVersion?.version_num ?? 1}_配图(${latestAttachments.length}张).zip`;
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

  const captureSelectedQuote = () => {
    const sel = window.getSelection()?.toString().trim();
    if (sel) {
      setCommentQuote(sel.slice(0, 120));
      toast.info("已引用划选原文片段");
    }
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
            onClick={() => selectSubmission(s.id)}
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

      {/* Editorial Action Buttons */}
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
              <Button size="sm" onClick={() => handleDownloadBundle(detail.id)}>
                <Download className="h-3.5 w-3.5" /> 下载《排版素材包》ZIP
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={!hasWordSource || downloadingSource}
              onClick={() => handleDownloadSourceDocx(detail.id, latestVersion.id)}
              title={hasWordSource ? "下载作者原始 Word 文稿" : "当前版本无 Word 原稿"}
            >
              {downloadingSource ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )}{" "}
              下载原稿 DOCX
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!isDocxSource || downloadingAnnotated}
              onClick={() => handleDownloadAnnotatedDocx(detail.id, latestVersion.id)}
              title={
                isDocxSource
                  ? `下载注入 ${latestComments.length} 条原生 Word 批注的修订版 DOCX`
                  : "当前版本无 .docx 原稿"
              }
            >
              {downloadingAnnotated ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <MessageSquareText className="h-3.5 w-3.5" />
              )}{" "}
              下载带批注 DOCX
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
              onClick={() => handleDownloadSourceDocx(detail.id, latestVersion.id)}
              title={hasWordSource ? "下载作者原始 Word 文稿" : "当前版本无 Word 原稿"}
            >
              {downloadingSource ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileDown className="h-3.5 w-3.5" />
              )}{" "}
              下载原稿 DOCX
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!isDocxSource || downloadingAnnotated}
              onClick={() => handleDownloadAnnotatedDocx(detail.id, latestVersion.id)}
              title={
                isDocxSource
                  ? `下载注入 ${latestComments.length} 条原生 Word 批注的修订版 DOCX`
                  : "当前版本无 .docx 原稿"
              }
            >
              {downloadingAnnotated ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <MessageSquareText className="h-3.5 w-3.5" />
              )}{" "}
              下载带批注 DOCX
            </Button>
            {isEditor && detail.status === "submitted" && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => updateStatusMutation.mutate("under_review")}
              >
                <Check className="h-3.5 w-3.5" /> 通过初审
              </Button>
            )}
            {isEditor && (
              <Button
                size="sm"
                variant="outline"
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
                disabled={lockBundleMutation.isPending}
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

  const editorPanelBody = detail ? (
    !latestVersion ? (
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="rounded-2xl border border-dashed border-border bg-card p-6 sm:p-8 space-y-5">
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

          {(detailInvitesQuery.data ?? []).length > 0 ? (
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
                        await navigator.clipboard.writeText(inv.invite_url).catch(() => {});
                        toast.success("已复制本稿专属交稿链接");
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
      <>
        {/* Editor / Original Preview / Diff / Media & Preflight Mode Switcher */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex flex-wrap items-center rounded-lg border border-border bg-secondary/60 p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => setCanvasTab("edit")}
              className={cn(
                "rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                canvasTab === "edit"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              Tiptap 正文审校
            </button>
            <button
              type="button"
              onClick={() => {
                if (officePreviewUrl && canvasTab !== "preview") {
                  setPreviewLoading(true);
                }
                setCanvasTab("preview");
              }}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                canvasTab === "preview"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Eye className="h-3.5 w-3.5" /> 原稿预览
            </button>
            <button
              type="button"
              onClick={() => setCanvasTab("annotated")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                canvasTab === "annotated"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <MessageSquareText className="h-3.5 w-3.5" />
              <span>带批注修订预览</span>
              {latestComments.length > 0 && (
                <span className="rounded-full bg-primary/12 text-primary px-1.5 py-0.5 text-xs font-mono leading-none font-semibold">
                  {latestComments.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setCanvasTab("diff")}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-3 py-1 text-sm font-medium cursor-pointer transition-colors",
                canvasTab === "diff"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <GitCompare className="h-3.5 w-3.5" /> 版本对比 ({detailVersions.length})
            </button>
            <button
              type="button"
              onClick={() => setCanvasTab("media")}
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

          {canvasTab === "preview" && officePreviewUrl && (
            <span className="text-xs text-muted-foreground">
              Microsoft Office Online 原稿只读预览
            </span>
          )}

          {canvasTab === "annotated" && isDocxSource && (
            <span className="text-xs text-muted-foreground tabular-nums">
              Microsoft Office Online 带批注预览
              {annotatedDocxQuery.data
                ? `（已注入 ${annotatedDocxQuery.data.comments_count} 条批注）`
                : ""}
            </span>
          )}

          {canvasTab === "diff" && detailVersions.length > 1 && (
            <div className="flex items-center gap-2 text-sm flex-wrap">
              <span className="text-muted-foreground">基准版本：</span>
              <select
                value={diffBaseVerNum ?? ""}
                onChange={(e) => setDiffBaseVerNum(Number(e.target.value))}
                className="h-8 rounded border border-input bg-card px-2 font-mono text-xs"
              >
                {detailVersions.slice(1).map((v) => (
                  <option key={v.id} value={v.version_num}>
                    v{v.version_num} ({formatDateTime(v.created_at)})
                  </option>
                ))}
              </select>
              <span className="font-mono text-muted-foreground">
                → v{latestVersion.version_num}
              </span>
            </div>
          )}
        </div>

        {/* Full-Height Active Tab Canvas */}
        {canvasTab === "edit" ? (
          <div className="flex-1 min-h-0 flex flex-col gap-3">
            <div
              onMouseUp={captureSelectedQuote}
              className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-border bg-card p-4 sm:p-5 shadow-xs"
            >
              <EditorContent editor={editor} className="min-h-full" />
            </div>
            {isEditor && detail.status !== "text_locked" && (
              <div className="shrink-0 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <Input
                  placeholder="填写本次修改备注（可选）..."
                  value={revisionNotes}
                  onChange={(e) => setRevisionNotes(e.target.value)}
                  className="flex-1 h-9"
                />
                <Button
                  size="sm"
                  className="shrink-0"
                  onClick={() => saveNewVersionMutation.mutate()}
                  disabled={saveNewVersionMutation.isPending}
                >
                  <Send className="h-3.5 w-3.5" /> 保存为 v{latestVersion.version_num + 1}
                </Button>
              </div>
            )}
          </div>
        ) : canvasTab === "preview" ? (
          officePreviewUrl ? (
            <div className="relative flex-1 min-h-0 flex flex-col rounded-xl border border-border bg-card overflow-hidden shadow-xs">
              {previewLoading && (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-card/95 backdrop-blur-xs p-6 text-center">
                  <Loader2 className="h-7 w-7 animate-spin text-primary" />
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">
                      正在通过 Microsoft Office Online 加载 Word 原稿预览...
                    </div>
                    <div className="text-xs text-muted-foreground">
                      首次加载可能需要数秒；如网络受限，可点击右上角「下载 DOCX」本地查看
                    </div>
                  </div>
                </div>
              )}
              <iframe
                key={officePreviewUrl}
                src={officePreviewUrl}
                title={`${detail.title} 原稿预览`}
                className="w-full h-full flex-1 border-0 bg-white"
                onLoad={() => setPreviewLoading(false)}
              />
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex items-center justify-center rounded-xl border border-dashed border-border bg-card/50 p-6 text-center">
              <div className="space-y-2.5">
                <div className="mx-auto h-11 w-11 rounded-xl bg-secondary text-muted-foreground flex items-center justify-center">
                  <FileText className="h-5 w-5" />
                </div>
                <div className="text-base font-medium text-foreground">
                  当前版本无 Word 原稿可预览
                </div>
                <p className="text-sm text-muted-foreground max-w-md mx-auto">
                  仅通过 .doc / .docx 上传的稿件支持嵌入微软原稿预览器；纯 Markdown 或在线粘贴的文稿请在「Tiptap 正文审校」中查看。
                </p>
              </div>
            </div>
          )
        ) : canvasTab === "annotated" ? (
          !isDocxSource ? (
            <div className="flex-1 min-h-0 flex items-center justify-center rounded-xl border border-dashed border-border bg-card/50 p-6 text-center">
              <div className="space-y-2.5">
                <div className="mx-auto h-11 w-11 rounded-xl bg-secondary text-muted-foreground flex items-center justify-center">
                  <MessageSquareText className="h-5 w-5" />
                </div>
                <div className="text-base font-medium text-foreground">
                  当前版本无 .docx 原稿，无法生成带批注 Word 预览
                </div>
                <p className="text-sm text-muted-foreground max-w-md mx-auto">
                  带批注修订预览基于标准 .docx 原稿注入原生 Word 批注；请先上传 .docx 稿件。
                </p>
              </div>
            </div>
          ) : annotatedDocxQuery.isError ? (
            <div className="flex-1 min-h-0 flex items-center justify-center rounded-xl border border-dashed border-border bg-card/50 p-6 text-center">
              <div className="space-y-3">
                <AlertTriangle className="h-8 w-8 mx-auto text-destructive" />
                <div className="text-sm font-medium text-destructive">
                  生成带批注 Word 预览失败：{extractErrorMessage(annotatedDocxQuery.error)}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => annotatedDocxQuery.refetch()}
                >
                  <RotateCcw className="h-3.5 w-3.5" /> 重试生成
                </Button>
              </div>
            </div>
          ) : (
            <div className="relative flex-1 min-h-0 flex flex-col rounded-xl border border-border bg-card overflow-hidden shadow-xs">
              {(annotatedDocxQuery.isPending ||
                annotatedDocxQuery.isFetching ||
                annotatedIframeLoading ||
                !annotatedOfficeUrl) && (
                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-card/95 backdrop-blur-xs p-6 text-center">
                  <Loader2 className="h-7 w-7 animate-spin text-primary" />
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">
                      {annotatedDocxQuery.isPending || annotatedDocxQuery.isFetching
                        ? `正在向 .docx 原稿注入 ${latestComments.length} 条审校批注...`
                        : "正在通过 Microsoft Office Online 加载带批注 Word 预览..."}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      原生 Word 批注将在右侧边栏气泡呈现；也可点击右上角「下载带批注 DOCX」发给作者
                    </div>
                  </div>
                </div>
              )}
              {annotatedOfficeUrl && (
                <iframe
                  key={annotatedOfficeUrl}
                  src={annotatedOfficeUrl}
                  title={`${detail.title} 带批注修订预览`}
                  className="w-full h-full flex-1 border-0 bg-white"
                  onLoad={() => setAnnotatedIframeLoading(false)}
                />
              )}
            </div>
          )
        ) : canvasTab === "diff" ? (
          detailVersions.length < 2 ? (
            <div className="flex-1 min-h-0 flex items-center justify-center rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
              当前仅有 1 个版本（v1），保存修订版后即可在此查看红绿逐字差异高亮。
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-border bg-card p-4 sm:p-5 text-base leading-relaxed whitespace-pre-wrap font-serif">
              {(diffChunks ?? []).map(([op, text], i) => {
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
          )
        ) : (
          /* Tab 4: Original High-Res Images Gallery & Deduplicated Collapsible Preflight */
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
                        {/* Collapsed Summary Strip */}
                        <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-2 flex-wrap">
                              <Badge variant={isError ? "destructive" : "warning"} className="text-xs">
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
                                <ChevronDown className="h-3.5 w-3.5" /> 展开详情 ({group.items.length})
                              </>
                            )}
                          </Button>
                        </div>

                        {/* Independent Scrollable Detail List */}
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
                    onClick={() => handleDownloadAttachmentsZip(detail.id, latestVersion.id)}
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
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {latestAttachments.map((att, idx) => {
                    const w = Number(att.width ?? 0);
                    const h = Number(att.height ?? 0);
                    const lowRes = Math.max(w, h) > 0 && Math.max(w, h) < 1200;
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
                        {/* Clickable Thumbnail Preview (light neutral backdrop for transparent black formulas/line-art) */}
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
                            variant={lowRes ? "destructive" : "success"}
                            className="absolute top-2 right-2 text-xs shadow-xs"
                          >
                            {lowRes ? "低清" : "达标"}
                          </Badge>
                        </button>

                        {/* Metadata & Quick Download */}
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
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                            )}
                          </div>
                          <div className="font-mono text-xs text-muted-foreground">
                            {w}×{h}px · {String(att.mode ?? "RGB")} ·{" "}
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
      </>
    )
  ) : null;

  const commentsPanelBody = (
    <>
      <div className="px-3.5 py-2.5 border-b border-border flex items-center justify-between shrink-0">
        <span className="text-sm font-semibold">
          段落 / 划词审校批注 ({latestComments.length})
        </span>
        <span className="text-xs text-muted-foreground">划选正文自动引用</span>
      </div>

      <div className="p-3 border-b border-border space-y-2 shrink-0">
        {commentQuote && (
          <div className="rounded bg-accent/60 border-l-2 border-primary px-2 py-1 text-xs text-muted-foreground flex items-center justify-between gap-1">
            <span className="truncate">「{commentQuote}」</span>
            <button
              type="button"
              onClick={() => setCommentQuote("")}
              className="text-xs hover:text-foreground cursor-pointer shrink-0"
            >
              清除
            </button>
          </div>
        )}
        <div className="flex gap-1.5">
          <Input
            type="number"
            min={1}
            placeholder="段号"
            className="w-18 h-9 text-sm"
            value={commentParaIdx}
            onChange={(e) => setCommentParaIdx(e.target.value)}
          />
          <Input
            placeholder="输入审校修改意见..."
            className="flex-1 h-9 text-sm"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && commentText.trim()) {
                e.preventDefault();
                addCommentMutation.mutate();
              }
            }}
          />
        </div>
        <Button
          size="sm"
          className="w-full h-8 text-sm"
          onClick={() => addCommentMutation.mutate()}
          disabled={!latestVersion || !commentText.trim() || addCommentMutation.isPending}
        >
          <MessageSquarePlus className="h-3.5 w-3.5" /> 添加批注
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {latestComments.map((c) => (
          <div
            key={c.id}
            className={cn(
              "rounded-lg border border-border p-3 text-sm space-y-1.5 bg-background/60",
              c.is_resolved && "opacity-60"
            )}
          >
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1.5 min-w-0">
                {c.paragraph_index && (
                  <Badge variant="outline" className="font-mono text-xs px-1.5 py-0">
                    P{c.paragraph_index}
                  </Badge>
                )}
                <span className="font-medium truncate">{c.author_name || "责编"}</span>
              </div>
              <button
                type="button"
                onClick={() => toggleCommentMutation.mutate(c.id)}
                className="text-xs text-primary hover:underline cursor-pointer shrink-0"
              >
                {c.is_resolved ? "已销项 ✓" : "标为已处理"}
              </button>
            </div>
            {c.quote_text && (
              <div className="border-l-2 border-primary/50 pl-2 text-xs text-muted-foreground italic line-clamp-2">
                {c.quote_text}
              </div>
            )}
            <p className={cn("leading-relaxed", c.is_resolved && "line-through")}>{c.comment}</p>
          </div>
        ))}
        {latestComments.length === 0 && (
          <div className="py-10 text-center text-xs text-muted-foreground">
            暂无段落批注，划选正文可快速引用原文。
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className="h-full flex flex-col">
      {/* Top Filter & Action Toolbar (responsive wrap on mobile portrait) */}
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
              onClick={() => {
                setStatusFilter(item.k);
                if (isMobile) setMobileView("list");
              }}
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

      {/* Zero Dead-End Empty State when no submissions */}
      {allSubs.length === 0 && !subsQuery.isLoading ? (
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
        mobileView === "list" || !detail ? (
          <div className="flex-1 min-h-0 overflow-y-auto bg-card/50 divide-y divide-border/70">
            {listPanelBody}
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {/* Mobile Back + Detail Sub-Tabs */}
            <div className="shrink-0 border-b border-border bg-secondary/40 px-3 py-1.5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMobileView("list")}
                className="inline-flex items-center gap-1 text-sm font-medium text-primary cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" /> 返回列表
              </button>
              {showCommentsSidebar && (
                <div className="inline-flex rounded-md border border-border bg-card p-0.5">
                  <button
                    type="button"
                    onClick={() => setMobileDetailTab("content")}
                    className={cn(
                      "px-2.5 py-1 text-xs rounded font-medium cursor-pointer",
                      mobileDetailTab === "content"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground"
                    )}
                  >
                    正文审校
                  </button>
                  <button
                    type="button"
                    onClick={() => setMobileDetailTab("comments")}
                    className={cn(
                      "px-2.5 py-1 text-xs rounded font-medium cursor-pointer",
                      mobileDetailTab === "comments"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground"
                    )}
                  >
                    审校批注 ({latestComments.length})
                  </button>
                </div>
              )}
            </div>

            {detailTopBar}

            {!showCommentsSidebar || mobileDetailTab === "content" ? (
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-3.5 gap-3">
                {editorPanelBody}
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col bg-card/70 overflow-hidden">
                {commentsPanelBody}
              </div>
            )}
          </div>
        )
      ) : (
        /* Desktop Fluid Resizable Master-Detail Split Workspace (26% : 74%) */
        <ResizablePanelGroup
          storageId="sophora-submissions-outer"
          orientation="horizontal"
          className="flex-1 min-h-0"
        >
          {/* Left Dense List (default 26%, draggable) */}
          <ResizablePanel
            id="subs-list"
            defaultSize="26%"
            minSize="18%"
            maxSize="40%"
            className="bg-card/50 overflow-y-auto divide-y divide-border/70"
          >
            {listPanelBody}
          </ResizablePanel>

          <ResizableHandle />

          {/* Right Immersive Review Workspace (default 74%) */}
          <ResizablePanel
            id="subs-detail"
            defaultSize="74%"
            minSize="55%"
            className="flex flex-col min-w-0 overflow-hidden"
          >
            {detail ? (
              <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                {detailTopBar}

                {showCommentsSidebar ? (
                  /* Tiptap Editorial Mode: Inner Resizable Split (68% Editor | 32% Paragraph Comments) */
                  <ResizablePanelGroup
                    storageId="sophora-submissions-inner"
                    orientation="horizontal"
                    className="flex-1 min-h-0"
                  >
                    <ResizablePanel
                      id="subs-editor"
                      defaultSize="68%"
                      minSize="45%"
                      className="flex flex-col min-h-0 overflow-hidden p-4 sm:p-5 gap-3.5"
                    >
                      {editorPanelBody}
                    </ResizablePanel>

                    <ResizableHandle />

                    {/* Right Paragraph / Quote Comments Sidebar (only shown in Tiptap edit tab) */}
                    <ResizablePanel
                      id="subs-comments"
                      defaultSize="32%"
                      minSize="22%"
                      maxSize="48%"
                      className="bg-card/70 flex flex-col overflow-hidden"
                    >
                      {commentsPanelBody}
                    </ResizablePanel>
                  </ResizablePanelGroup>
                ) : (
                  /* Full-Width 100% Canvas for Original Preview / Annotated Preview / Diff / Media & Preflight */
                  <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-4 sm:p-5 gap-3.5">
                    {editorPanelBody}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground">
                请选择左侧稿件开始三审校对
              </div>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Attachment Image Lightbox Preview Dialog */}
      <Dialog
        open={Boolean(activeLightboxAtt)}
        onOpenChange={(open) => {
          if (!open) setLightboxIdx(null);
        }}
      >
        <DialogContent className="max-w-4xl">
          {activeLightboxAtt && (() => {
            const w = Number(activeLightboxAtt.width ?? 0);
            const h = Number(activeLightboxAtt.height ?? 0);
            const lowRes = Math.max(w, h) > 0 && Math.max(w, h) < 1200;
            const filename = String(activeLightboxAtt.filename ?? "image");
            const previewUrl =
              typeof activeLightboxAtt.preview_url === "string"
                ? activeLightboxAtt.preview_url
                : "";
            const downloadUrl =
              typeof activeLightboxAtt.download_url === "string" && activeLightboxAtt.download_url
                ? activeLightboxAtt.download_url
                : previewUrl;
            const imgKey = `${latestVersion?.id ?? ""}-${lightboxIdx}-${String(
              activeLightboxAtt.file_key ?? filename
            )}`;
            const isBroken = Boolean(brokenPreviewKeys[imgKey]);
            const caption =
              typeof activeLightboxAtt.caption === "string" ? activeLightboxAtt.caption.trim() : "";

            return (
              <>
                <DialogHeader>
                  <DialogTitle className="flex flex-wrap items-center gap-2 pr-8">
                    <span className="truncate">{filename}</span>
                    <Badge variant={lowRes ? "destructive" : "success"}>
                      {lowRes ? "低清警示 (<1200px)" : "清晰度达标"}
                    </Badge>
                    {latestAttachments.length > 1 && lightboxIdx !== null && (
                      <span className="text-xs font-mono font-normal text-muted-foreground">
                        {lightboxIdx + 1} / {latestAttachments.length}
                      </span>
                    )}
                  </DialogTitle>
                  <DialogDescription className="font-mono">
                    {w}×{h}px · {String(activeLightboxAtt.mode ?? "RGB")} ·{" "}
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
                      美编需交付完整 {Number(slotExpectedPages || 1) + 2}P（含 P1 留空与 P2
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

              {/* Optional One-Click Invite Generation */}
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
                      {/* Row 1: Invitee / Section + Status Badge + Actions */}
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
                                selectSubmission(inv.submission_id!);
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
                              await navigator.clipboard.writeText(inv.invite_url);
                              toast.success("已复制约稿链接");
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

                      {/* Row 2: URL */}
                      <div className="font-mono text-xs text-muted-foreground truncate">
                        {inv.invite_url}
                      </div>

                      {/* Row 3: Quota (inline editable) + Expiry */}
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
                                  if (!Number.isInteger(nextVal) || nextVal < Math.max(1, inv.used_count)) {
                                    toast.error(`最大次数须为不小于 ${Math.max(1, inv.used_count)} 的整数`);
                                    return;
                                  }
                                  updateInviteMutation.mutate({ inviteId: inv.id, maxUses: nextVal });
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
                                if (!Number.isInteger(nextVal) || nextVal < Math.max(1, inv.used_count)) {
                                  toast.error(`最大次数须为不小于 ${Math.max(1, inv.used_count)} 的整数`);
                                  return;
                                }
                                updateInviteMutation.mutate({ inviteId: inv.id, maxUses: nextVal });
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
              解锁后《{detail?.title}》将恢复正文编辑与外部作者重传权限，旧版《排版素材包》将失效，修订完成后需重新终审定稿打包。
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
                      编辑部内部直接在 Tiptap 修订正文并保存新版本，随后重新定稿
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
