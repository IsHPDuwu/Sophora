import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  Circle,
  ExternalLink,
  Eye,
  FileCheck2,
  FilePenLine,
  FileText,
  FileUp,
  History,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiUploadForm, extractErrorMessage, type Schemas } from "@/lib/api";
import { cn, formatBytes, formatDateTime } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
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

interface LocalImageItem {
  id: string;
  file: File;
  objectUrl: string;
  width: number;
  height: number;
  status: "loading" | "ready" | "error";
}

const MIN_RECOMMENDED_EDGE_PX = 1200;

function readImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new window.Image();
    img.onload = () => {
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => reject(new Error("无法读取图片尺寸"));
    img.src = url;
  });
}

export function PublicMagicSubmitPage() {
  const { token } = useParams<{ token: string }>();
  const { resolvedTheme } = useAppStore();

  // Basic manuscript metadata
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [authorName, setAuthorName] = useState("");
  const [authorContact, setAuthorContact] = useState("");
  const [notes, setNotes] = useState("");
  const syncedVersionKeyRef = useRef<string>("");

  // Staged replacement / new .docx state + Microsoft Office Online preview
  const docxInputRef = useRef<HTMLInputElement | null>(null);
  const [docxDragging, setDocxDragging] = useState(false);
  const [stagedDocx, setStagedDocx] = useState<Schemas["StageDocxResponse"] | null>(null);
  const [iframeLoading, setIframeLoading] = useState(false);

  // Author OnlyOffice state (online revision & read-only review viewing)
  const [authorViewerMode, setAuthorViewerMode] = useState<"onlyoffice" | "ms">("onlyoffice");
  const [authorDirty, setAuthorDirty] = useState(false);
  const [isImmersive, setIsImmersive] = useState(false);
  const [finishRevisionOpen, setFinishRevisionOpen] = useState(false);
  const [revisionSummaryNote, setRevisionSummaryNote] = useState("");

  // Exit immersive viewport mode via Escape key (no browser requestFullscreen API)
  useEffect(() => {
    if (!isImmersive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !finishRevisionOpen) {
        setIsImmersive(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isImmersive, finishRevisionOpen]);

  // Newly picked local HD images gallery
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [imageDragging, setImageDragging] = useState(false);
  const [galleryImages, setGalleryImages] = useState<LocalImageItem[]>([]);
  const activeUrlsRef = useRef<Set<string>>(new Set());

  // Cleanup all object URLs on unmount
  useEffect(() => {
    const urls = activeUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  const inviteQuery = useQuery({
    queryKey: ["public-submit", token],
    enabled: Boolean(token),
    retry: false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/public/submit/{token}", {
        params: { path: { token: token! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "约稿链接无效或已过期"));
      return data;
    },
  });

  const invite = inviteQuery.data ?? null;
  const latestVersion = invite?.latest_version ?? null;
  const hasSubmitted = Boolean(invite?.existing_submission_id && latestVersion);
  const currentVerNum = latestVersion?.version_num ?? invite?.existing_latest_version_num ?? 0;
  const nextVersionNum = hasSubmitted ? currentVerNum + 1 : 1;
  const versionHistory = invite?.version_history ?? [];
  const revisionNotes = invite?.existing_revision_notes ?? [];
  const submittedAttachments = latestVersion?.attachments_meta ?? [];
  const isLocked = invite?.existing_status === "text_locked";
  const isRevisionNeeded = invite?.existing_status === "revision_needed";
  const isInReview =
    invite?.existing_status === "submitted" || invite?.existing_status === "under_review";
  const isExhausted = Boolean(invite && invite.remaining_uses <= 0);
  // Once submitted, author editing is strictly unlocked only in "revision_needed" status;
  // in初审/复审/终审定稿 states the portal switches to read-only viewing.
  const isReadOnly = hasSubmitted
    ? !isRevisionNeeded
    : isLocked || isExhausted;
  const canOnlineRevise = Boolean(
    hasSubmitted && isRevisionNeeded && latestVersion?.source_file_url && !stagedDocx
  );
  const useOnlyOfficeViewer = Boolean(
    hasSubmitted && latestVersion?.source_file_url && !stagedDocx && authorViewerMode === "onlyoffice"
  );

  const publicOnlyOfficeQuery = useQuery({
    queryKey: [
      "public-onlyoffice-config",
      token,
      currentVerNum,
      invite?.existing_status ?? "",
      resolvedTheme,
    ],
    enabled: Boolean(token && useOnlyOfficeViewer),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/public/submit/{token}/onlyoffice-config", {
        params: {
          path: { token: token! },
          query: { theme: resolvedTheme },
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "加载在线文档配置失败"));
      return data;
    },
  });

  const finishRevisionMutation = useMutation({
    mutationFn: async () => {
      if (!token) throw new Error("约稿凭证缺失");
      const { data, error } = await apiClient.POST("/api/v1/public/submit/{token}/finish-revision", {
        params: { path: { token } },
        body: {
          editor_notes: revisionSummaryNote.trim() || notes.trim() || null,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "提交退修失败"));
      return data;
    },
    onSuccess: async () => {
      setFinishRevisionOpen(false);
      setRevisionSummaryNote("");
      setNotes("");
      setAuthorDirty(false);
      await inviteQuery.refetch();
      toast.success("已提交，等待编辑复审");
    },
    onError: (err) => toast.error(extractErrorMessage(err, "提交退修失败")),
  });

  const handleAuthorSwitchViewerMode = async (mode: "onlyoffice" | "ms") => {
    if (mode === "ms" && authorViewerMode === "onlyoffice" && token) {
      if (authorDirty && canOnlineRevise) {
        const toastId = toast.loading("正在同步您的最新修订后再切换 MS 预览...");
        try {
          await apiClient.POST("/api/v1/public/submit/{token}/onlyoffice-forcesave", {
            params: { path: { token } },
          });
          setAuthorDirty(false);
        } catch {
          // non-blocking fallback
        } finally {
          toast.dismiss(toastId);
        }
      }
      await inviteQuery.refetch();
      setAuthorViewerMode("ms");
      return;
    }
    setAuthorViewerMode(mode);
  };

  // Prefill & re-sync basic metadata on initial mount or after a new version is persisted
  useEffect(() => {
    if (!invite) return;
    const syncKey = `${invite.existing_submission_id ?? "new"}-v${currentVerNum}`;
    if (syncedVersionKeyRef.current === syncKey) return;
    syncedVersionKeyRef.current = syncKey;
    if (invite.existing_title) setTitle(invite.existing_title);
    setSubtitle(invite.existing_subtitle ?? "");
    if (invite.existing_author_name) setAuthorName(invite.existing_author_name);
    setAuthorContact(invite.existing_author_contact ?? "");
  }, [invite, currentVerNum]);

  // Active .docx URL displayed in Microsoft Office Online viewer (newly staged takes priority)
  const activeDocxPreviewUrl = stagedDocx
    ? stagedDocx.preview_url
    : latestVersion?.source_file_url ?? null;

  const officePreviewUrl = activeDocxPreviewUrl
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(activeDocxPreviewUrl)}`
    : null;

  // Reset iframe loading overlay whenever the target preview document URL changes
  useEffect(() => {
    if (officePreviewUrl) {
      setIframeLoading(true);
    } else {
      setIframeLoading(false);
    }
  }, [officePreviewUrl]);

  const stageDocxMutation = useMutation({
    mutationFn: async (file: File) => {
      if (!token) throw new Error("约稿凭证缺失");
      const fd = new FormData();
      fd.append("file", file);
      return apiUploadForm<Schemas["StageDocxResponse"]>(
        `/api/v1/public/submit/${token}/stage-docx`,
        fd,
        false
      );
    },
    onSuccess: (res) => {
      setStagedDocx(res);
      toast.success(
        hasSubmitted
          ? `已暂存新版本原稿「${res.filename}」，核对预览后可提交为 v${nextVersionNum}`
          : `已暂存原稿「${res.filename}」，正在加载微软原稿预览`
      );
    },
    onError: (err) => {
      toast.error(extractErrorMessage(err, "上传 .docx 原稿失败"));
    },
  });

  const handleSelectDocx = (file: File | null | undefined) => {
    if (!file) return;
    if (isReadOnly) {
      toast.error(isLocked ? "稿件已终审锁定，无法替换原稿" : "该约稿链接提交次数已用完");
      return;
    }
    if (!file.name.toLowerCase().endsWith(".docx")) {
      toast.error("仅允许上传 .docx 格式的 Word 文档（不支持 .doc / .md / 纯文本）");
      return;
    }
    if (file.size === 0) {
      toast.error("所选 .docx 文件为空，请检查后重试");
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      toast.error("单个 .docx 文稿文件不可超过 50MB");
      return;
    }
    stageDocxMutation.mutate(file);
  };

  const handleClearStagedDocx = () => {
    setStagedDocx(null);
    if (docxInputRef.current) {
      docxInputRef.current.value = "";
    }
  };

  const handleAddImages = (files: FileList | File[] | null | undefined) => {
    if (!files || files.length === 0 || isReadOnly) return;
    const incoming = Array.from(files);
    const validImages = incoming.filter((f) => f.type.startsWith("image/"));
    if (validImages.length < incoming.length) {
      toast.warning("已自动忽略非图片格式文件，配图区仅支持图片文件");
    }
    if (validImages.length === 0) return;

    const newItems: LocalImageItem[] = validImages.map((file) => {
      const objectUrl = URL.createObjectURL(file);
      activeUrlsRef.current.add(objectUrl);
      return {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        file,
        objectUrl,
        width: 0,
        height: 0,
        status: "loading",
      };
    });

    setGalleryImages((prev) => [...prev, ...newItems]);

    newItems.forEach((item) => {
      readImageDimensions(item.objectUrl)
        .then(({ width, height }) => {
          setGalleryImages((prev) =>
            prev.map((it) =>
              it.id === item.id ? { ...it, width, height, status: "ready" } : it
            )
          );
        })
        .catch(() => {
          setGalleryImages((prev) =>
            prev.map((it) => (it.id === item.id ? { ...it, status: "error" } : it))
          );
        });
    });

    if (imageInputRef.current) {
      imageInputRef.current.value = "";
    }
  };

  const handleRemoveImage = (id: string) => {
    setGalleryImages((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) {
        URL.revokeObjectURL(target.objectUrl);
        activeUrlsRef.current.delete(target.objectUrl);
      }
      return prev.filter((i) => i.id !== id);
    });
  };

  const handleClearImages = () => {
    setGalleryImages((prev) => {
      prev.forEach((item) => {
        URL.revokeObjectURL(item.objectUrl);
        activeUrlsRef.current.delete(item.objectUrl);
      });
      return [];
    });
  };

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (!token) throw new Error("约稿凭证缺失");
      if (!stagedDocx) throw new Error("请先上传 .docx 格式的 Word 原稿");
      const fd = new FormData();
      fd.append("title", title.trim());
      fd.append("author_name", authorName.trim());
      if (subtitle.trim()) fd.append("subtitle", subtitle.trim());
      if (authorContact.trim()) fd.append("author_contact", authorContact.trim());
      if (notes.trim()) fd.append("editor_notes", notes.trim());
      fd.append("staged_file_key", stagedDocx.staged_file_key);
      fd.append("staged_filename", stagedDocx.filename);
      galleryImages.forEach((item) => fd.append("images", item.file));
      return apiUploadForm<Schemas["SubmissionResponse"]>(
        `/api/v1/public/invites/${token}/submit`,
        fd,
        false
      );
    },
    onSuccess: async (res) => {
      handleClearStagedDocx();
      handleClearImages();
      setNotes("");
      await inviteQuery.refetch();
      toast.success(
        `提交成功！稿件已收录为 v${res.latest_version_num ?? nextVersionNum}（共 ${(res.latest_word_count ?? 0).toLocaleString()} 字），预览已原地刷新。`
      );
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const lowResCount = useMemo(
    () =>
      galleryImages.filter(
        (img) => img.status === "ready" && Math.max(img.width, img.height) < MIN_RECOMMENDED_EDGE_PX
      ).length,
    [galleryImages]
  );

  const hasTitle = Boolean(title.trim());
  const hasAuthor = Boolean(authorName.trim());
  const hasNewDocxReady = Boolean(stagedDocx) && !stageDocxMutation.isPending;
  const canSubmit =
    hasTitle && hasAuthor && hasNewDocxReady && !isReadOnly && !submitMutation.isPending;

  const isPreviewingSubmitted = !stagedDocx && Boolean(latestVersion?.source_file_url);
  const hasActiveDocViewer = Boolean(useOnlyOfficeViewer || officePreviewUrl);

  useEffect(() => {
    if (!hasActiveDocViewer && isImmersive) {
      setIsImmersive(false);
    }
  }, [hasActiveDocViewer, isImmersive]);

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      {/* Top Status Bar (3rem / h-12) */}
      <header className="h-12 sticky top-0 z-30 shrink-0 border-b border-border bg-card/90 backdrop-blur-xs px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-4">
        {/* Left: Brand Lockup */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="h-7 w-7 rounded-lg bg-primary text-primary-foreground flex items-center justify-center font-editorial font-bold text-sm shadow-xs">
            槐
          </div>
          <div className="flex items-baseline gap-1.5 leading-none">
            <span className="font-editorial font-bold text-base tracking-tight">槐序</span>
            <span className="hidden sm:inline text-xs text-muted-foreground font-medium">
              · Sophora Press
            </span>
          </div>
        </div>

        {/* Center: Publication / Section + Persistent Channel/Version Status Pill */}
        {invite ? (
          <div className="flex items-center justify-center gap-2 min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0 text-sm">
              <span className="font-editorial font-bold truncate">
                《{invite.publication_name}》
              </span>
              {invite.target_section && (
                <>
                  <span className="text-muted-foreground/50 shrink-0">/</span>
                  <span className="text-muted-foreground truncate hidden md:inline">
                    {invite.target_section}
                  </span>
                </>
              )}
            </div>
            {isLocked ? (
              <Badge variant="secondary" className="shrink-0 text-xs">
                <Lock className="h-3 w-3 mr-1" /> 已定稿 v{currentVerNum} · 只读
              </Badge>
            ) : isRevisionNeeded ? (
              <Badge variant="warning" className="shrink-0 text-xs">
                退修中 · 可在线编辑 v{currentVerNum}
              </Badge>
            ) : invite.existing_status === "under_review" ? (
              <Badge variant="secondary" className="shrink-0 text-xs">
                <Lock className="h-3 w-3 mr-1" /> 编辑复审中 · 只读 v{currentVerNum}
              </Badge>
            ) : hasSubmitted ? (
              <Badge variant="success" className="shrink-0 text-xs">
                <Lock className="h-3 w-3 mr-1" /> 待初审 · 只读 v{currentVerNum}
              </Badge>
            ) : (
              <Badge variant="success" className="shrink-0 text-xs">
                免登约稿通道
              </Badge>
            )}
          </div>
        ) : (
          <div className="text-sm text-muted-foreground truncate">外部作者免登交稿工作台</div>
        )}

        {/* Right: Immersive Toggle + Finish Revision CTA (when revision_needed) or Quota & Expiry */}
        {invite ? (
          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {hasActiveDocViewer && (
              <Button
                type="button"
                size="sm"
                variant={isImmersive ? "secondary" : "outline"}
                className="h-8 text-xs"
                onClick={() => setIsImmersive((v) => !v)}
                title={isImmersive ? "退出沉浸审校 (Esc)" : "铺满浏览器窗口沉浸审校"}
              >
                {isImmersive ? (
                  <>
                    <Minimize2 className="h-3.5 w-3.5" /> 退出沉浸 (Esc)
                  </>
                ) : (
                  <>
                    <Maximize2 className="h-3.5 w-3.5" /> 沉浸审校
                  </>
                )}
              </Button>
            )}
            {canOnlineRevise ? (
              <>
                <span className="hidden lg:inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  {authorDirty ? (
                    <>
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                      有未保存修改（自动同步中）
                    </>
                  ) : (
                    <>
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      已同步
                    </>
                  )}
                </span>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs font-medium"
                  disabled={finishRevisionMutation.isPending}
                  onClick={() => {
                    setRevisionSummaryNote(notes);
                    setFinishRevisionOpen(true);
                  }}
                >
                  {finishRevisionMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  确认完成退修并提交
                </Button>
              </>
            ) : (
              <div className="hidden md:flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
                <span className="inline-flex items-center gap-1 rounded-full bg-secondary/75 px-2.5 py-0.5 text-foreground font-medium">
                  剩余 {invite.remaining_uses} 次
                </span>
                <span className="inline-flex items-center gap-1">
                  <CalendarClock className="h-3.5 w-3.5 opacity-75" />
                  有效期至 {formatDateTime(invite.expires_at)}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="w-6 shrink-0" />
        )}
      </header>

      {/* Main Content */}
      {inviteQuery.isLoading ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-muted-foreground">
          <Loader2 className="h-7 w-7 animate-spin text-primary" />
          <div className="text-sm">正在校验约稿凭证与已提交记录...</div>
        </div>
      ) : inviteQuery.isError ? (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-border bg-card p-8 text-center space-y-3 shadow-xs">
            <div className="mx-auto h-12 w-12 rounded-xl bg-destructive/10 text-destructive flex items-center justify-center">
              <AlertTriangle className="h-6 w-6" />
            </div>
            <h1 className="font-editorial text-xl font-bold">约稿链接不可用</h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              {extractErrorMessage(inviteQuery.error)}
            </p>
            <p className="text-xs text-muted-foreground pt-1">
              请联系对应责任编辑重新生成免登约稿链接。
            </p>
          </div>
        </div>
      ) : invite ? (
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-[minmax(300px,30%)_1fr] min-h-[calc(100vh-3rem)]">
          {/* Left Column (~30%): Invitation Brief, Submitted Status/History, Checklist, Readiness */}
          <aside className="bg-card/55 border-b lg:border-b-0 lg:border-r border-border p-4 sm:p-5 lg:p-6 space-y-4 lg:sticky lg:top-12 lg:self-start lg:h-[calc(100vh-3rem)] lg:overflow-y-auto">
            {/* Mobile Compact Quota Bar */}
            <div className="flex md:hidden items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground">剩余 {invite.remaining_uses} 次</span>
              <span>有效期至 {formatDateTime(invite.expires_at)}</span>
            </div>

            {/* Card 1: Invitation Greeting + Persistent Submission Record / Revision Callout */}
            <section className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-xs">
              <div className="flex items-start gap-2.5">
                <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <Sparkles className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="font-editorial text-base font-bold leading-snug">
                    致 {invite.invitee_name || "特约作者"}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                    诚邀向《{invite.publication_name}》
                    {invite.target_section ? `「${invite.target_section}」栏目` : ""}赐稿。
                    保存本链接即可随时回看已提交稿件或上传新修订版。
                  </p>
                </div>
              </div>

              {/* Persistent Submitted Version Summary */}
              {hasSubmitted && latestVersion && (
                <div className="rounded-lg border border-emerald-300/70 bg-emerald-50/75 dark:border-emerald-900/70 dark:bg-emerald-950/30 p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-900 dark:text-emerald-200">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      当前已提交 v{currentVerNum}
                    </span>
                    <span className="font-mono text-emerald-800/80 dark:text-emerald-300/80">
                      {latestVersion.word_count.toLocaleString()} 字
                    </span>
                  </div>
                  <div className="text-emerald-900/80 dark:text-emerald-200/80 space-y-0.5">
                    <div className="truncate" title={latestVersion.filename ?? undefined}>
                      原稿：{latestVersion.filename || "Word 原稿 (.docx)"}
                    </div>
                    <div>
                      提交时间：{formatDateTime(latestVersion.created_at)} · 配图{" "}
                      {submittedAttachments.length} 张
                    </div>
                  </div>
                  {versionHistory.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-emerald-200/70 dark:border-emerald-800/50">
                      <span className="inline-flex items-center gap-1 text-emerald-900/75 dark:text-emerald-300/80">
                        <History className="h-3 w-3" /> 历史版本：
                      </span>
                      {versionHistory.map((vn) => (
                        <span
                          key={vn}
                          className={cn(
                            "rounded px-1.5 py-0.5 font-mono text-[11px] leading-none",
                            vn === currentVerNum
                              ? "bg-emerald-600 text-white font-semibold"
                              : "bg-emerald-200/70 text-emerald-900 dark:bg-emerald-900/60 dark:text-emerald-200"
                          )}
                        >
                          v{vn}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Revision Feedback Highlight */}
              {isRevisionNeeded && (
                <div className="rounded-lg border border-amber-300 bg-amber-50/90 text-amber-950 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-200 p-3 space-y-2 text-xs leading-relaxed">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>编辑部退修说明（可直接在线修订，提交后生成 v{nextVersionNum}）</span>
                  </div>
                  {revisionNotes.length > 0 ? (
                    <ul className="space-y-1 pl-4 list-disc">
                      {revisionNotes.slice(0, 6).map((note, idx) => (
                        <li key={idx}>{note}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="opacity-90">
                      请直接在右侧 <strong>OnlyOffice 在线文档</strong>中按编辑批注修订（已自动开启修订追踪），修改完成后点击顶部「<strong>确认完成退修并提交</strong>」生成{" "}
                      <span className="font-mono font-semibold">v{nextVersionNum}</span>；也可点击「上传新版本 / 替换 .docx」整份重传。
                    </p>
                  )}
                </div>
              )}

              {/* Review / Locked Read-only Banner */}
              {(isLocked || isInReview) && hasSubmitted && (
                <div className="rounded-lg border border-border bg-secondary/60 p-3 text-xs text-muted-foreground flex items-start gap-2">
                  <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>
                    {isLocked
                      ? "该稿件已终审锁定定稿并进入排版流程，当前页面仅供查阅已提交版本。"
                      : "稿件当前处于编辑审校阶段（只读模式），您可在右侧在线查看原稿排版、修订痕迹与编辑批注；如需修改将由编辑部发起退修解锁。"}
                  </span>
                </div>
              )}
            </section>

            {/* Card 2: Editorial Submission Checklist */}
            <section className="rounded-xl border border-border bg-card p-4 space-y-2.5 shadow-xs">
              <div className="flex items-center gap-1.5 text-sm font-semibold">
                <BookOpen className="h-4 w-4 text-primary shrink-0" />
                <span>交稿规范 CheckList</span>
              </div>
              <ul className="space-y-2 text-xs text-muted-foreground leading-relaxed">
                <li className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  <span>
                    正文严格仅接收标准 <strong className="text-foreground">.docx</strong> Word
                    文档（不支持旧版 .doc、.md 或纯文本粘贴）。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  <span>
                    上传原稿后请核对右侧微软在线预览；提交后可随时重开本链接回看或替换提交新版本。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  <span>
                    插图请附带原始高清文件（避免微信转发压缩），印前建议长边{" "}
                    <strong className="text-foreground">≥ 1200px</strong>。
                  </span>
                </li>
              </ul>
            </section>

            {/* Card 3: Live Delivery Readiness Checklist */}
            <section className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">实时交付就绪清单</span>
                {hasNewDocxReady && hasTitle && hasAuthor ? (
                  <Badge variant="success" className="text-xs">
                    {hasSubmitted ? `v${nextVersionNum} 已就绪` : "已就绪"}
                  </Badge>
                ) : hasSubmitted ? (
                  <Badge variant="secondary" className="text-xs">
                    已提交 v{currentVerNum}
                  </Badge>
                ) : (
                  <Badge variant="secondary" className="text-xs">
                    待完善
                  </Badge>
                )}
              </div>

              <div className="space-y-2.5 text-sm">
                {/* Item 1: Title & Author */}
                <div className="flex items-start gap-2.5">
                  {hasTitle && hasAuthor ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <Circle className="h-4 w-4 text-muted-foreground/50 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium leading-snug">文章标题与署名</div>
                    <div className="text-xs text-muted-foreground truncate mt-0.5">
                      {hasTitle && hasAuthor
                        ? `《${title.trim()}》 · ${authorName.trim()}`
                        : !hasTitle && !hasAuthor
                          ? "请填写文章标题与作者署名"
                          : !hasTitle
                            ? "尚缺文章标题"
                            : "尚缺作者署名"}
                    </div>
                  </div>
                </div>

                {/* Item 2: .docx Manuscript */}
                <div className="flex items-start gap-2.5">
                  {stageDocxMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0 mt-0.5" />
                  ) : stagedDocx || latestVersion?.source_file_url ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <Circle className="h-4 w-4 text-muted-foreground/50 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium leading-snug">.docx Word 原稿</div>
                    <div className="text-xs text-muted-foreground truncate mt-0.5">
                      {stageDocxMutation.isPending
                        ? "正在上传暂存并生成在线预览..."
                        : stagedDocx
                          ? `新版本待提交：${stagedDocx.filename} (${formatBytes(stagedDocx.file_size)})`
                          : latestVersion?.source_file_url
                            ? `已提交 v${currentVerNum}：${latestVersion.filename || "原稿.docx"}`
                            : "尚未上传 .docx 原稿（必填）"}
                    </div>
                  </div>
                </div>

                {/* Item 3: HD Images */}
                <div className="flex items-start gap-2.5">
                  {galleryImages.length > 0 || submittedAttachments.length > 0 ? (
                    lowResCount > 0 ? (
                      <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    )
                  ) : (
                    <Circle className="h-4 w-4 text-muted-foreground/40 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium leading-snug">原始高清配图</div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {galleryImages.length > 0
                        ? lowResCount > 0
                          ? `本次新选 ${galleryImages.length} 张（${lowResCount} 张偏小）`
                          : `本次新选 ${galleryImages.length} 张，清晰度全部达标`
                        : submittedAttachments.length > 0
                          ? `v${currentVerNum} 已存档 ${submittedAttachments.length} 张配图`
                          : "当前 0 张（纯文字稿件可不传）"}
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </aside>

          {/* Right Column (~70%): Form + Persistent MS Word Preview + HD Gallery + Sticky Footer */}
          <main className="flex flex-col min-w-0 bg-background">
            <form
              className="flex-1 flex flex-col min-w-0"
              onSubmit={(e) => {
                e.preventDefault();
                if (canSubmit) submitMutation.mutate();
              }}
            >
              <div className="flex-1 p-4 sm:p-6 lg:p-7 max-w-5xl w-full mx-auto space-y-5">
                {/* Section 1: Compact 2-Column Basic Info Grid */}
                <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-3.5 shadow-xs">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                      <FileText className="h-4 w-4 text-primary shrink-0" />
                      稿件基础信息
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      {isReadOnly ? "只读查看模式" : "带 * 为必填项"}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="submit-title">文章标题 *</Label>
                      <Input
                        id="submit-title"
                        required
                        disabled={isReadOnly}
                        placeholder="请输入正式主标题"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="submit-subtitle">副标题</Label>
                      <Input
                        id="submit-subtitle"
                        disabled={isReadOnly}
                        placeholder="选填"
                        value={subtitle}
                        onChange={(e) => setSubtitle(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="submit-author">作者署名 *</Label>
                      <Input
                        id="submit-author"
                        required
                        disabled={isReadOnly}
                        placeholder="刊印署名 / 笔名"
                        value={authorName}
                        onChange={(e) => setAuthorName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="submit-contact">联系方式</Label>
                      <Input
                        id="submit-contact"
                        disabled={isReadOnly}
                        placeholder="邮箱 / 微信 / 手机号（选填）"
                        value={authorContact}
                        onChange={(e) => setAuthorContact(e.target.value)}
                      />
                    </div>
                  </div>

                  {!isReadOnly && (
                    <div className="space-y-1">
                      <Label htmlFor="submit-notes">给编辑的备注 / 修改说明</Label>
                      <Input
                        id="submit-notes"
                        placeholder={
                          hasSubmitted
                            ? `选填：说明本次 v${nextVersionNum} 修订要点（如调整段落、替换插图等）`
                            : "选填：配图顺序说明、引用出处备注或版面建议"
                        }
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                      />
                    </div>
                  )}
                </section>

                {/* Section 2: .docx Upload & Online OnlyOffice / MS Preview */}
                <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-3.5 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                      {useOnlyOfficeViewer && canOnlineRevise ? (
                        <FilePenLine className="h-4 w-4 text-primary shrink-0" />
                      ) : (
                        <FileCheck2 className="h-4 w-4 text-primary shrink-0" />
                      )}
                      {hasSubmitted && !stagedDocx
                        ? canOnlineRevise
                          ? "Word 原稿在线退修工作台（已开启修订追踪）"
                          : "Word 原稿在线查阅（只读模式）"
                        : "Word 原稿与在线预览（仅限 .docx）*"}
                    </h3>
                    <div className="flex items-center gap-2">
                      {hasSubmitted && latestVersion?.source_file_url && !stagedDocx && (
                        <div className="inline-flex items-center rounded-lg border border-border bg-secondary/50 p-0.5 gap-0.5">
                          <button
                            type="button"
                            onClick={() => void handleAuthorSwitchViewerMode("onlyoffice")}
                            className={cn(
                              "rounded-md px-2 py-0.5 text-xs font-medium cursor-pointer transition-colors",
                              authorViewerMode === "onlyoffice"
                                ? "bg-primary text-primary-foreground shadow-xs"
                                : "text-muted-foreground hover:text-foreground"
                            )}
                          >
                            {canOnlineRevise ? "OnlyOffice 编辑" : "OnlyOffice 查看"}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleAuthorSwitchViewerMode("ms")}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium cursor-pointer transition-colors",
                              authorViewerMode === "ms"
                                ? "bg-primary text-primary-foreground shadow-xs"
                                : "text-muted-foreground hover:text-foreground"
                            )}
                          >
                            <Eye className="h-3 w-3" /> MS 预览
                          </button>
                        </div>
                      )}
                      {!hasSubmitted && (
                        <span className="text-xs text-muted-foreground">
                          {stagedDocx
                            ? `正在预览待提交的 v${nextVersionNum} 原稿`
                            : "选中后自动暂存并生成在线预览"}
                        </span>
                      )}
                    </div>
                  </div>

                  <input
                    ref={docxInputRef}
                    type="file"
                    accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    className="hidden"
                    onChange={(e) => {
                      handleSelectDocx(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />

                  {!stagedDocx && !isPreviewingSubmitted ? (
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (!stageDocxMutation.isPending && !isReadOnly) {
                          docxInputRef.current?.click();
                        }
                      }}
                      onKeyDown={(e) => {
                        if (
                          (e.key === "Enter" || e.key === " ") &&
                          !stageDocxMutation.isPending &&
                          !isReadOnly
                        ) {
                          e.preventDefault();
                          docxInputRef.current?.click();
                        }
                      }}
                      onDragOver={(e) => {
                        if (isReadOnly) return;
                        e.preventDefault();
                        setDocxDragging(true);
                      }}
                      onDragLeave={() => setDocxDragging(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDocxDragging(false);
                        if (!stageDocxMutation.isPending && !isReadOnly) {
                          handleSelectDocx(e.dataTransfer.files?.[0]);
                        }
                      }}
                      className={cn(
                        "rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors cursor-pointer select-none",
                        docxDragging
                          ? "border-primary bg-primary/6"
                          : "border-border bg-secondary/25 hover:border-primary/55 hover:bg-secondary/45",
                        (stageDocxMutation.isPending || isReadOnly) &&
                          "pointer-events-none opacity-80"
                      )}
                    >
                      {stageDocxMutation.isPending ? (
                        <div className="flex flex-col items-center justify-center gap-2.5">
                          <Loader2 className="h-8 w-8 animate-spin text-primary" />
                          <div className="text-sm font-medium">
                            正在上传 .docx 原稿并生成微软在线预览...
                          </div>
                          <div className="text-xs text-muted-foreground">
                            请稍候，完成后将在下方直接呈现原稿排版效果
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-col items-center justify-center gap-2.5">
                          <div className="h-12 w-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
                            <UploadCloud className="h-6 w-6" />
                          </div>
                          <div className="space-y-1">
                            <div className="text-sm font-semibold text-foreground">
                              拖拽 <code className="font-mono text-primary">.docx</code>{" "}
                              原稿到此处，或点击选择文件
                            </div>
                            <p className="text-xs text-muted-foreground">
                              严格仅支持标准 Microsoft Word / WPS{" "}
                              <code className="font-mono">.docx</code>{" "}
                              文档（≤ 50MB）；提交时直接转存此文件，无需二次上传
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {/* Top Word File Info Strip (also supports dropping replacement .docx) */}
                      <div
                        onDragOver={(e) => {
                          if (isReadOnly) return;
                          e.preventDefault();
                          setDocxDragging(true);
                        }}
                        onDragLeave={() => setDocxDragging(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDocxDragging(false);
                          if (!stageDocxMutation.isPending && !isReadOnly) {
                            handleSelectDocx(e.dataTransfer.files?.[0]);
                          }
                        }}
                        className={cn(
                          "rounded-lg border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 transition-colors",
                          docxDragging
                            ? "border-primary bg-primary/10"
                            : stagedDocx
                              ? "border-primary/40 bg-primary/5"
                              : "border-emerald-300/70 bg-emerald-50/50 dark:border-emerald-900/70 dark:bg-emerald-950/25"
                        )}
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <div
                            className={cn(
                              "h-9 w-9 rounded-lg flex items-center justify-center shrink-0",
                              stagedDocx
                                ? "bg-blue-600/12 text-blue-700 dark:text-blue-300"
                                : "bg-emerald-600/12 text-emerald-700 dark:text-emerald-300"
                            )}
                          >
                            <FileText className="h-4.5 w-4.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                className="text-sm font-semibold truncate max-w-[260px] sm:max-w-[420px]"
                                title={
                                  stagedDocx
                                    ? stagedDocx.filename
                                    : latestVersion?.filename ?? undefined
                                }
                              >
                                {stagedDocx
                                  ? stagedDocx.filename
                                  : latestVersion?.filename || "已提交原稿.docx"}
                              </span>
                              {stagedDocx ? (
                                <Badge variant="warning" className="text-xs shrink-0">
                                  {hasSubmitted
                                    ? `新版本待提交 v${nextVersionNum}`
                                    : "已暂存待提交"}
                                </Badge>
                              ) : (
                                <Badge variant="success" className="text-xs shrink-0">
                                  已提交 v{currentVerNum}
                                </Badge>
                              )}
                            </div>
                            <div className="text-xs text-muted-foreground font-mono mt-0.5">
                              {stagedDocx
                                ? `${formatBytes(stagedDocx.file_size)} · 核对无误后点击底部提交`
                                : `${(latestVersion?.word_count ?? 0).toLocaleString()} 字 · 提交于 ${latestVersion ? formatDateTime(latestVersion.created_at) : ""}`}
                            </div>
                          </div>
                        </div>

                        {!isReadOnly && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              size="sm"
                              variant={stagedDocx ? "outline" : "default"}
                              disabled={stageDocxMutation.isPending}
                              onClick={() => docxInputRef.current?.click()}
                            >
                              {stageDocxMutation.isPending ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RefreshCw className="h-3.5 w-3.5" />
                              )}{" "}
                              {stagedDocx ? "重新选择" : "上传新版本 / 替换 .docx"}
                            </Button>

                            {stagedDocx && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="text-muted-foreground hover:text-destructive"
                                disabled={stageDocxMutation.isPending}
                                onClick={handleClearStagedDocx}
                              >
                                {hasSubmitted ? (
                                  <>
                                    <RotateCcw className="h-3.5 w-3.5" /> 恢复 v{currentVerNum}
                                  </>
                                ) : (
                                  <>
                                    <Trash2 className="h-3.5 w-3.5" /> 移除
                                  </>
                                )}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Online Viewer Stage (elevates via fixed inset-0 z-50 in immersive mode without remounting) */}
                      {hasActiveDocViewer && (
                        <div
                          className={cn(
                            isImmersive
                              ? "fixed inset-0 z-50 w-screen h-screen bg-background flex flex-col p-2.5 sm:p-3 gap-2.5 overflow-hidden"
                              : "flex flex-col min-h-[600px] h-[68vh]"
                          )}
                        >
                          {isImmersive && (
                            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-1">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-sm font-editorial font-bold max-w-[260px] sm:max-w-[380px] truncate">
                                  《{title.trim() || invite.publication_name}》
                                  {currentVerNum > 0 && (
                                    <span className="font-mono text-xs text-muted-foreground font-normal">
                                      v{currentVerNum}
                                    </span>
                                  )}
                                </span>
                                {canOnlineRevise ? (
                                  <span className="hidden sm:inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                    {authorDirty ? (
                                      <>
                                        <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                                        有未保存修改（自动同步中）
                                      </>
                                    ) : (
                                      <>
                                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                        已同步
                                      </>
                                    )}
                                  </span>
                                ) : (
                                  <Badge variant="secondary" className="text-xs">
                                    <Lock className="h-3 w-3 mr-1" /> 只读查看
                                  </Badge>
                                )}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                {hasSubmitted && latestVersion?.source_file_url && !stagedDocx && (
                                  <div className="inline-flex items-center rounded-lg border border-border bg-secondary/50 p-0.5 gap-0.5">
                                    <button
                                      type="button"
                                      onClick={() => void handleAuthorSwitchViewerMode("onlyoffice")}
                                      className={cn(
                                        "rounded-md px-2 py-0.5 text-xs font-medium cursor-pointer transition-colors",
                                        authorViewerMode === "onlyoffice"
                                          ? "bg-primary text-primary-foreground shadow-xs"
                                          : "text-muted-foreground hover:text-foreground"
                                      )}
                                    >
                                      {canOnlineRevise ? "OnlyOffice 编辑" : "OnlyOffice 查看"}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleAuthorSwitchViewerMode("ms")}
                                      className={cn(
                                        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium cursor-pointer transition-colors",
                                        authorViewerMode === "ms"
                                          ? "bg-primary text-primary-foreground shadow-xs"
                                          : "text-muted-foreground hover:text-foreground"
                                      )}
                                    >
                                      <Eye className="h-3 w-3" /> MS 预览
                                    </button>
                                  </div>
                                )}

                                {canOnlineRevise && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="h-8 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium"
                                    disabled={finishRevisionMutation.isPending}
                                    onClick={() => {
                                      setRevisionSummaryNote(notes);
                                      setFinishRevisionOpen(true);
                                    }}
                                  >
                                    {finishRevisionMutation.isPending ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <Send className="h-3.5 w-3.5" />
                                    )}
                                    确认完成退修并提交
                                  </Button>
                                )}

                                <Button
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  className="h-8 text-xs"
                                  onClick={() => setIsImmersive(false)}
                                  title="退出沉浸审校 (Esc)"
                                >
                                  <Minimize2 className="h-3.5 w-3.5" /> 退出沉浸 (Esc)
                                </Button>
                              </div>
                            </div>
                          )}

                          {useOnlyOfficeViewer ? (
                            publicOnlyOfficeQuery.isPending ? (
                              <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
                                <Loader2 className="h-7 w-7 animate-spin text-primary" />
                                <div className="text-sm font-medium">
                                  正在连接 OnlyOffice 在线文档服务...
                                </div>
                              </div>
                            ) : publicOnlyOfficeQuery.isError ? (
                              <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-card/60 p-6 text-center">
                                <AlertTriangle className="h-8 w-8 text-destructive" />
                                <div className="text-sm font-medium text-destructive">
                                  加载 OnlyOffice 文档失败：
                                  {extractErrorMessage(publicOnlyOfficeQuery.error)}
                                </div>
                                <div className="flex items-center gap-2">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => publicOnlyOfficeQuery.refetch()}
                                  >
                                    <RefreshCw className="h-3.5 w-3.5" /> 重试
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => void handleAuthorSwitchViewerMode("ms")}
                                  >
                                    <Eye className="h-3.5 w-3.5" /> 切换至 MS 预览
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <OnlyOfficeEditor
                                enableHistory={false}
                                documentServerUrl={publicOnlyOfficeQuery.data.document_server_url}
                                config={publicOnlyOfficeQuery.data.config}
                                documentKey={publicOnlyOfficeQuery.data.document_key}
                                loadingTitle={
                                  canOnlineRevise
                                    ? "正在打开 OnlyOffice 在线退修工作台..."
                                    : "正在打开 OnlyOffice 只读审阅视图..."
                                }
                                loadingSubtitle={
                                  canOnlineRevise
                                    ? "已自动开启修订追踪与批注功能，修改会自动保存；完成后请点击顶部「确认完成退修并提交」"
                                    : "当前为只读模式，您可完整查看排版效果、修订痕迹与编辑批注气泡"
                                }
                                onDirtyChange={setAuthorDirty}
                                onFallbackMsPreview={() => void handleAuthorSwitchViewerMode("ms")}
                              />
                            )
                          ) : officePreviewUrl ? (
                            <div className="relative flex-1 min-h-0 flex flex-col rounded-xl border border-border bg-card overflow-hidden">
                              {(iframeLoading || stageDocxMutation.isPending) && (
                                <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-card/95 backdrop-blur-xs p-6 text-center">
                                  <Loader2 className="h-7 w-7 animate-spin text-primary" />
                                  <div className="text-sm font-medium">
                                    {stageDocxMutation.isPending
                                      ? "正在上传并生成新版本 .docx 预览..."
                                      : stagedDocx
                                        ? `正在通过 Microsoft Office Online 加载待提交原稿预览...`
                                        : `正在通过 Microsoft Office Online 加载已提交 v${currentVerNum} 原稿预览...`}
                                  </div>
                                  <div className="text-xs text-muted-foreground">
                                    首次解析可能需要数秒，加载完成后可直接浏览原稿排版效果
                                  </div>
                                </div>
                              )}
                              <iframe
                                key={officePreviewUrl}
                                src={officePreviewUrl}
                                title={
                                  stagedDocx
                                    ? `${stagedDocx.filename} 原稿预览`
                                    : `${latestVersion?.filename || title} v${currentVerNum} 原稿预览`
                                }
                                className="w-full flex-1 border-0 bg-white"
                                onLoad={() => setIframeLoading(false)}
                              />
                            </div>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* Section 3: Original High-Res Image Gallery (Existing + New Upload) */}
                <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-4 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold flex items-center gap-1.5">
                        <ImageIcon className="h-4 w-4 text-primary shrink-0" />
                        原始高清配图画廊（选填）
                      </h3>
                      {submittedAttachments.length > 0 && (
                        <Badge variant="secondary" className="text-xs tabular-nums">
                          已提交 {submittedAttachments.length} 张
                        </Badge>
                      )}
                      {galleryImages.length > 0 && (
                        <Badge variant="warning" className="text-xs tabular-nums">
                          新选 {galleryImages.length} 张
                        </Badge>
                      )}
                    </div>
                    {galleryImages.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs text-muted-foreground hover:text-destructive"
                        onClick={handleClearImages}
                      >
                        <Trash2 className="h-3.5 w-3.5" /> 清空新选配图
                      </Button>
                    )}
                  </div>

                  {/* Previously Submitted Version's Images */}
                  {submittedAttachments.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-muted-foreground">
                        已提交 v{currentVerNum} 存档配图（{submittedAttachments.length} 张）
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                        {submittedAttachments.map((att, idx) => {
                          const w = Number(att.width ?? 0);
                          const h = Number(att.height ?? 0);
                          const isHighRes = Math.max(w, h) >= MIN_RECOMMENDED_EDGE_PX;
                          const fname = String(att.filename ?? `image-${idx + 1}`);
                          const previewUrl =
                            typeof att.preview_url === "string" ? att.preview_url : "";
                          return (
                            <div
                              key={`sub-att-${idx}-${fname}`}
                              className="rounded-xl border border-border bg-background/60 overflow-hidden flex flex-col"
                            >
                              <div className="relative aspect-[16/10] w-full bg-muted/40 border-b border-border/70 overflow-hidden flex items-center justify-center">
                                {previewUrl ? (
                                  <img
                                    src={previewUrl}
                                    alt={fname}
                                    loading="lazy"
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <ImageIcon className="h-6 w-6 text-muted-foreground/50" />
                                )}
                                <Badge
                                  variant={isHighRes ? "success" : "destructive"}
                                  className="absolute top-2 left-2 text-xs shadow-xs"
                                >
                                  {isHighRes ? "达标" : "偏小"}
                                </Badge>
                                {previewUrl && (
                                  <a
                                    href={previewUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="absolute top-2 right-2 h-6 w-6 rounded-full bg-black/60 text-white hover:bg-primary flex items-center justify-center transition-colors"
                                    title="新窗口查看原图"
                                  >
                                    <ExternalLink className="h-3.5 w-3.5" />
                                  </a>
                                )}
                              </div>
                              <div className="p-2.5 text-sm space-y-0.5">
                                <div className="font-medium truncate" title={fname}>
                                  {fname}
                                </div>
                                <div className="font-mono text-xs text-muted-foreground">
                                  {w}×{h}px · {formatBytes(Number(att.file_size ?? 0))}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* New Images Multi-Select Drag & Drop Uploader */}
                  {!isReadOnly && (
                    <>
                      <input
                        ref={imageInputRef}
                        type="file"
                        multiple
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => handleAddImages(e.target.files)}
                      />

                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => imageInputRef.current?.click()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            imageInputRef.current?.click();
                          }
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setImageDragging(true);
                        }}
                        onDragLeave={() => setImageDragging(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setImageDragging(false);
                          handleAddImages(e.dataTransfer.files);
                        }}
                        className={cn(
                          "rounded-xl border-2 border-dashed text-center transition-colors cursor-pointer select-none",
                          galleryImages.length > 0 || submittedAttachments.length > 0
                            ? "px-4 py-4"
                            : "px-6 py-7",
                          imageDragging
                            ? "border-primary bg-primary/6"
                            : "border-border bg-secondary/20 hover:border-primary/50 hover:bg-secondary/40"
                        )}
                      >
                        <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 text-sm">
                          <ImagePlus className="h-5 w-5 text-primary shrink-0" />
                          <span className="font-medium">
                            {hasSubmitted
                              ? `为新版本 v${nextVersionNum} 添加原始高清配图（拖拽或点击多选）`
                              : "拖拽多张原始高清图到此处，或点击多选添加"}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            自动检测像素尺寸（建议长边 ≥ 1200px）
                          </span>
                        </div>
                      </div>

                      {galleryImages.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                          {galleryImages.map((img) => {
                            const maxEdge = Math.max(img.width, img.height);
                            const isReady = img.status === "ready";
                            const isHighRes = isReady && maxEdge >= MIN_RECOMMENDED_EDGE_PX;

                            return (
                              <div
                                key={img.id}
                                className="group rounded-xl border border-border bg-background/70 overflow-hidden flex flex-col"
                              >
                                <div className="relative aspect-[16/10] w-full bg-muted/45 border-b border-border/70 overflow-hidden flex items-center justify-center">
                                  <img
                                    src={img.objectUrl}
                                    alt={img.file.name}
                                    className="w-full h-full object-cover"
                                  />
                                  {isReady ? (
                                    <Badge
                                      variant={isHighRes ? "success" : "destructive"}
                                      className="absolute top-2 left-2 text-xs shadow-xs"
                                    >
                                      {isHighRes ? "达标" : "偏小"}
                                    </Badge>
                                  ) : img.status === "loading" ? (
                                    <Badge
                                      variant="secondary"
                                      className="absolute top-2 left-2 text-xs"
                                    >
                                      检测中
                                    </Badge>
                                  ) : null}

                                  <button
                                    type="button"
                                    onClick={() => handleRemoveImage(img.id)}
                                    className="absolute top-2 right-2 h-6 w-6 rounded-full bg-black/65 text-white hover:bg-destructive flex items-center justify-center transition-colors cursor-pointer"
                                    title="移除该图片"
                                    aria-label={`移除 ${img.file.name}`}
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </button>
                                </div>

                                <div className="p-2.5 text-sm space-y-0.5">
                                  <div className="font-medium truncate" title={img.file.name}>
                                    {img.file.name}
                                  </div>
                                  <div className="font-mono text-xs text-muted-foreground">
                                    {isReady
                                      ? `${img.width}×${img.height}px`
                                      : img.status === "error"
                                        ? "尺寸待服务端检测"
                                        : "读取尺寸中..."}{" "}
                                    · {formatBytes(img.file.size)}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </section>
              </div>

              {/* Sticky Bottom Action Bar */}
              <div className="sticky bottom-0 z-20 border-t border-border bg-card/95 backdrop-blur-xs px-4 sm:px-6 lg:px-7 py-3">
                <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 flex-wrap text-xs sm:text-sm text-muted-foreground">
                    {isLocked ? (
                      <>
                        <Badge variant="secondary" className="text-xs">
                          已定稿 v{currentVerNum}
                        </Badge>
                        <span>该稿件已终审锁定定稿，当前仅供只读查看已提交原稿</span>
                      </>
                    ) : isInReview && hasSubmitted ? (
                      <>
                        <Badge variant="secondary" className="text-xs">
                          已提交 v{currentVerNum} · 只读
                        </Badge>
                        <span>稿件正在编辑部审校中，可查看编辑批注与修订痕迹，等待退修或终审通知</span>
                      </>
                    ) : isExhausted && !isRevisionNeeded ? (
                      <>
                        <Badge variant="secondary" className="text-xs">
                          已提交 v{currentVerNum}
                        </Badge>
                        <span>本链接提交次数已用完，当前仅供回看已提交原稿</span>
                      </>
                    ) : canOnlineRevise ? (
                      <>
                        <Badge variant="warning" className="text-xs">
                          退修中 v{currentVerNum}
                        </Badge>
                        <span>
                          在线修订完毕后请点击「确认完成退修并提交」生成 v{nextVersionNum} 并提交编辑复审
                        </span>
                      </>
                    ) : !hasTitle ? (
                      <span>请填写「文章标题」后提交</span>
                    ) : !hasAuthor ? (
                      <span>请填写「作者署名」后提交</span>
                    ) : !hasNewDocxReady ? (
                      <span>请先上传 .docx 格式的 Word 原稿</span>
                    ) : (
                      <span className="text-foreground font-medium">
                        {hasSubmitted
                          ? `已就绪：将以新原稿「${stagedDocx?.filename}」提交为 v${nextVersionNum}${galleryImages.length > 0 ? ` + ${galleryImages.length} 张配图` : ""}`
                          : `交付材料已就绪：1 份 .docx 原稿${galleryImages.length > 0 ? ` + ${galleryImages.length} 张配图` : ""}`}
                      </span>
                    )}
                  </div>

                  {!isReadOnly && (
                    <div className="flex items-center gap-2 shrink-0">
                      {canOnlineRevise ? (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            size="lg"
                            disabled={stageDocxMutation.isPending}
                            onClick={() => docxInputRef.current?.click()}
                          >
                            <RefreshCw className="h-4 w-4" /> 上传本地新 .docx
                          </Button>
                          <Button
                            type="button"
                            size="lg"
                            className="min-w-44 bg-emerald-600 hover:bg-emerald-700 text-white"
                            disabled={finishRevisionMutation.isPending}
                            onClick={() => {
                              setRevisionSummaryNote(notes);
                              setFinishRevisionOpen(true);
                            }}
                          >
                            {finishRevisionMutation.isPending ? (
                              <>
                                <Loader2 className="h-4 w-4 animate-spin" /> 正在同步并提交...
                              </>
                            ) : (
                              <>
                                <Send className="h-4 w-4" /> 确认完成退修并提交
                              </>
                            )}
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="submit"
                          size="lg"
                          className="min-w-40"
                          disabled={!canSubmit}
                        >
                          {submitMutation.isPending ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin" /> 正在提交并体检...
                            </>
                          ) : hasSubmitted ? (
                            <>
                              <FileUp className="h-4 w-4" /> 提交为 v{nextVersionNum}
                            </>
                          ) : (
                            <>
                              <Send className="h-4 w-4" /> 提交文稿与原图
                            </>
                          )}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </form>
          </main>
        </div>
      ) : null}

      {/* Author Finish-Revision Confirmation Dialog */}
      <Dialog open={finishRevisionOpen} onOpenChange={setFinishRevisionOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 font-editorial text-lg">
              <Send className="h-4.5 w-4.5 text-emerald-600" />
              确认完成退修并提交复审？
            </DialogTitle>
            <DialogDescription className="text-sm leading-relaxed pt-1">
              提交后，系统将自动强制保存您在 OnlyOffice 中的最新在线修订，定格生成{" "}
              <strong className="text-foreground font-mono">v{nextVersionNum}</strong>{" "}
              并切换为「等待编辑复审」（文档将自动锁定为只读查看模式，直至编辑部再次发起退修）。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2 py-1">
            <Label htmlFor="finish-revision-note">给编辑部的修改说明（选填）</Label>
            <Input
              id="finish-revision-note"
              placeholder="例如：已按批注修改第三段措辞并补全参考文献出处"
              value={revisionSummaryNote}
              onChange={(e) => setRevisionSummaryNote(e.target.value)}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              disabled={finishRevisionMutation.isPending}
              onClick={() => setFinishRevisionOpen(false)}
            >
              继续修改
            </Button>
            <Button
              type="button"
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              disabled={finishRevisionMutation.isPending}
              onClick={() => finishRevisionMutation.mutate()}
            >
              {finishRevisionMutation.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> 同步落盘并提交中...
                </>
              ) : (
                <>
                  <Send className="h-4 w-4" /> 确认提交复审
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
