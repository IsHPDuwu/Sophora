import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  Circle,
  FileCheck2,
  FileText,
  FileUp,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Lock,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiUploadForm, extractErrorMessage, type Schemas } from "@/lib/api";
import { cn, formatBytes, formatDateTime } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";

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

  // Basic manuscript metadata
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [authorName, setAuthorName] = useState("");
  const [authorContact, setAuthorContact] = useState("");
  const [notes, setNotes] = useState("");
  const prefilledRef = useRef(false);

  // Staged .docx state + Microsoft Office Online preview
  const docxInputRef = useRef<HTMLInputElement | null>(null);
  const [docxDragging, setDocxDragging] = useState(false);
  const [stagedDocx, setStagedDocx] = useState<Schemas["StageDocxResponse"] | null>(null);
  const [iframeLoading, setIframeLoading] = useState(false);

  // Original HD images gallery
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const [imageDragging, setImageDragging] = useState(false);
  const [galleryImages, setGalleryImages] = useState<LocalImageItem[]>([]);
  const activeUrlsRef = useRef<Set<string>>(new Set());

  // Final submitted result receipt
  const [submittedResult, setSubmittedResult] = useState<Schemas["SubmissionResponse"] | null>(
    null
  );
  const [submittedImageCount, setSubmittedImageCount] = useState(0);

  // Cleanup all object URLs on unmount
  useEffect(() => {
    const urls = activeUrlsRef.current;
    return () => {
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, []);

  const inviteQuery = useQuery({
    queryKey: ["public-invite", token],
    enabled: Boolean(token),
    retry: false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/public/invites/{token}", {
        params: { path: { token: token! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "约稿链接无效或已过期"));
      return data;
    },
  });

  const invite = inviteQuery.data ?? null;

  // Prefill fields once from existing submission when in revision mode
  useEffect(() => {
    if (!invite || prefilledRef.current) return;
    prefilledRef.current = true;
    if (invite.existing_title) setTitle(invite.existing_title);
    if (invite.existing_subtitle) setSubtitle(invite.existing_subtitle);
    if (invite.existing_author_name) setAuthorName(invite.existing_author_name);
    if (invite.existing_author_contact) setAuthorContact(invite.existing_author_contact);
  }, [invite]);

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
      setIframeLoading(true);
      toast.success(`已暂存原稿「${res.filename}」，正在加载微软原稿预览`);
    },
    onError: (err) => {
      toast.error(extractErrorMessage(err, "上传 .docx 原稿失败"));
    },
  });

  const handleSelectDocx = (file: File | null | undefined) => {
    if (!file) return;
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

  const handleRemoveDocx = () => {
    setStagedDocx(null);
    setIframeLoading(false);
    if (docxInputRef.current) {
      docxInputRef.current.value = "";
    }
  };

  const handleAddImages = (files: FileList | File[] | null | undefined) => {
    if (!files || files.length === 0) return;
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
    onSuccess: (res) => {
      setSubmittedImageCount(galleryImages.length);
      setSubmittedResult(res);
      handleRemoveDocx();
      handleClearImages();
      setNotes("");
      inviteQuery.refetch();
      toast.success("投稿提交成功！编辑部将尽快开展审校。");
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const isRevision = Boolean(invite?.existing_submission_id);
  const isLocked = invite?.existing_status === "text_locked";
  const nextVersionNum = (invite?.existing_latest_version_num ?? 1) + 1;
  const revisionNotes = invite?.existing_revision_notes ?? [];

  const lowResCount = useMemo(
    () =>
      galleryImages.filter(
        (img) => img.status === "ready" && Math.max(img.width, img.height) < MIN_RECOMMENDED_EDGE_PX
      ).length,
    [galleryImages]
  );

  const hasTitle = Boolean(title.trim());
  const hasAuthor = Boolean(authorName.trim());
  const hasDocxReady = Boolean(stagedDocx) && !stageDocxMutation.isPending;
  const canSubmit = hasTitle && hasAuthor && hasDocxReady && !isLocked && !submitMutation.isPending;

  const officePreviewUrl = stagedDocx
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(stagedDocx.preview_url)}`
    : null;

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

        {/* Center: Publication / Section + Channel Status Pill */}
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
                <Lock className="h-3 w-3 mr-1" /> 已终审定稿
              </Badge>
            ) : isRevision ? (
              <Badge variant="warning" className="shrink-0 text-xs">
                退修重传 v{nextVersionNum}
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

        {/* Right: Remaining Uses & Expiry */}
        {invite ? (
          <div className="hidden md:flex items-center gap-3 text-xs text-muted-foreground tabular-nums shrink-0">
            <span className="inline-flex items-center gap-1 rounded-full bg-secondary/75 px-2.5 py-0.5 text-foreground font-medium">
              剩余 {invite.remaining_uses} 次
            </span>
            <span className="inline-flex items-center gap-1">
              <CalendarClock className="h-3.5 w-3.5 opacity-75" />
              有效期至 {formatDateTime(invite.expires_at)}
            </span>
          </div>
        ) : (
          <div className="w-6 shrink-0" />
        )}
      </header>

      {/* Main Content */}
      {inviteQuery.isLoading ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-muted-foreground">
          <Loader2 className="h-7 w-7 animate-spin text-primary" />
          <div className="text-sm">正在校验约稿凭证与栏目信息...</div>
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
      ) : submittedResult ? (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-lg w-full rounded-2xl border border-border bg-card p-7 sm:p-9 text-center space-y-4 shadow-xs">
            <div className="mx-auto h-14 w-14 rounded-2xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
              <CheckCircle2 className="h-8 w-8" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-editorial text-2xl font-bold">稿件已成功送达编辑部</h1>
              <p className="text-sm text-muted-foreground">
                感谢您的赐稿！系统已保留原始 Word 文档并自动触发正文与配图体检。
              </p>
            </div>
            <div className="rounded-xl border border-border bg-secondary/40 p-4 text-left text-sm space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">稿件标题</span>
                <span className="font-semibold truncate">《{submittedResult.title}》</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">收录版本</span>
                <span className="font-mono font-semibold text-primary">
                  v{submittedResult.latest_version_num ?? 1}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">提取字数 / 配图</span>
                <span className="tabular-nums">
                  {(submittedResult.latest_word_count ?? 0).toLocaleString()} 字 ·{" "}
                  {submittedImageCount} 张原图
                </span>
              </div>
            </div>
            <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
              {invite && invite.remaining_uses > 0 && (
                <Button variant="outline" onClick={() => setSubmittedResult(null)}>
                  <RefreshCw className="h-4 w-4" /> 继续提交新修订版
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : invite ? (
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-[minmax(300px,30%)_1fr] min-h-[calc(100vh-3rem)]">
          {/* Left Column (~30%): Invitation Brief, Checklist, Live Delivery Readiness */}
          <aside className="bg-card/55 border-b lg:border-b-0 lg:border-r border-border p-4 sm:p-5 lg:p-6 space-y-4 lg:sticky lg:top-12 lg:self-start lg:h-[calc(100vh-3rem)] lg:overflow-y-auto">
            {/* Mobile Compact Quota Bar */}
            <div className="flex md:hidden items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground">剩余 {invite.remaining_uses} 次</span>
              <span>有效期至 {formatDateTime(invite.expires_at)}</span>
            </div>

            {/* Card 1: Invitation Greeting / Revision Callout */}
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
                    本链接免注册直传，支持随时预览与后续退修续传。
                  </p>
                </div>
              </div>

              {isRevision && (
                <div
                  className={cn(
                    "rounded-lg border p-3 space-y-2 text-xs leading-relaxed",
                    invite.existing_status === "revision_needed"
                      ? "border-amber-300 bg-amber-50/90 text-amber-950 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-200"
                      : "border-primary/30 bg-primary/5 text-foreground"
                  )}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      {invite.existing_status === "revision_needed"
                        ? `编辑部退修提示（将更新为 v${nextVersionNum}）`
                        : `修订续传模式（当前已有 v${invite.existing_latest_version_num ?? 1}）`}
                    </span>
                  </div>
                  {revisionNotes.length > 0 ? (
                    <ul className="space-y-1 pl-4 list-disc">
                      {revisionNotes.slice(0, 6).map((note, idx) => (
                        <li key={idx}>{note}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="opacity-90">
                      请上传修改后的最新 <code className="font-mono">.docx</code>{" "}
                      原稿，提交后将自动作为{" "}
                      <span className="font-mono font-semibold">v{nextVersionNum}</span>{" "}
                      收录并保留历史版本对比。
                    </p>
                  )}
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
                    上传原稿后请核对右侧微软在线预览，确认段落、标题与标点无误后再提交。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  <span>
                    插图请附带原始高清文件（避免微信转发压缩），印前建议长边{" "}
                    <strong className="text-foreground">≥ 1200px</strong>。
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="mt-1 h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                  <span>
                    配图说明或排版特殊要求，请填写在「给编辑的备注 / 修改说明」中。
                  </span>
                </li>
              </ul>
            </section>

            {/* Card 3: Live Delivery Readiness Checklist */}
            <section className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">实时交付就绪清单</span>
                <Badge variant={canSubmit ? "success" : "secondary"} className="text-xs">
                  {canSubmit ? "已就绪" : "待完善"}
                </Badge>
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
                  ) : hasDocxReady ? (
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
                          ? `${stagedDocx.filename} · ${formatBytes(stagedDocx.file_size)}`
                          : "尚未上传 .docx 原稿（必填）"}
                    </div>
                  </div>
                </div>

                {/* Item 3: HD Images */}
                <div className="flex items-start gap-2.5">
                  {galleryImages.length > 0 ? (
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
                      {galleryImages.length === 0
                        ? "当前 0 张（纯文字稿件可不传）"
                        : lowResCount > 0
                          ? `已选 ${galleryImages.length} 张，其中 ${lowResCount} 张分辨率偏小`
                          : `已选 ${galleryImages.length} 张，分辨率全部达标`}
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </aside>

          {/* Right Column (~70%): Form + Instant MS Word Preview + HD Gallery + Sticky Footer */}
          <main className="flex flex-col min-w-0 bg-background">
            {isLocked ? (
              <div className="flex-1 flex items-center justify-center p-8">
                <div className="max-w-md text-center rounded-2xl border border-border bg-card p-8 space-y-3">
                  <Lock className="h-10 w-10 mx-auto text-muted-foreground" />
                  <h2 className="font-editorial text-xl font-bold">该稿件已终审锁定定稿</h2>
                  <p className="text-sm text-muted-foreground">
                    《{invite.existing_title}》已进入排版制作流程，如需勘误请联系责任编辑。
                  </p>
                </div>
              </div>
            ) : (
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
                      <span className="text-xs text-muted-foreground">带 * 为必填项</span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <Label htmlFor="submit-title">文章标题 *</Label>
                        <Input
                          id="submit-title"
                          required
                          placeholder="请输入正式主标题"
                          value={title}
                          onChange={(e) => setTitle(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="submit-subtitle">副标题</Label>
                        <Input
                          id="submit-subtitle"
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
                          placeholder="刊印署名 / 笔名"
                          value={authorName}
                          onChange={(e) => setAuthorName(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="submit-contact">联系方式</Label>
                        <Input
                          id="submit-contact"
                          placeholder="邮箱 / 微信 / 手机号（选填）"
                          value={authorContact}
                          onChange={(e) => setAuthorContact(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor="submit-notes">给编辑的备注 / 修改说明</Label>
                      <Input
                        id="submit-notes"
                        placeholder={
                          isRevision
                            ? "例如：已按审校意见补充第三段史料引文并替换图2原图"
                            : "选填：配图顺序说明、引用出处备注或版面建议"
                        }
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                      />
                    </div>
                  </section>

                  {/* Section 2: .docx Upload & Instant Microsoft Office Online Preview */}
                  <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-3.5 shadow-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold flex items-center gap-1.5">
                        <FileCheck2 className="h-4 w-4 text-primary shrink-0" />
                        Word 原稿上传与实时预览（仅限 .docx）*
                      </h3>
                      <span className="text-xs text-muted-foreground">
                        选中后自动直传暂存并生成微软在线预览
                      </span>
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

                    {!stagedDocx ? (
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (!stageDocxMutation.isPending) docxInputRef.current?.click();
                        }}
                        onKeyDown={(e) => {
                          if ((e.key === "Enter" || e.key === " ") && !stageDocxMutation.isPending) {
                            e.preventDefault();
                            docxInputRef.current?.click();
                          }
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setDocxDragging(true);
                        }}
                        onDragLeave={() => setDocxDragging(false)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDocxDragging(false);
                          if (!stageDocxMutation.isPending) {
                            handleSelectDocx(e.dataTransfer.files?.[0]);
                          }
                        }}
                        className={cn(
                          "rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors cursor-pointer select-none",
                          docxDragging
                            ? "border-primary bg-primary/6"
                            : "border-border bg-secondary/25 hover:border-primary/55 hover:bg-secondary/45",
                          stageDocxMutation.isPending && "pointer-events-none opacity-80"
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
                        {/* Uploaded Word File Info Strip */}
                        <div className="rounded-lg border border-border bg-secondary/45 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <div className="h-9 w-9 rounded-lg bg-blue-600/12 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
                              <FileText className="h-4.5 w-4.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className="text-sm font-semibold truncate"
                                  title={stagedDocx.filename}
                                >
                                  {stagedDocx.filename}
                                </span>
                                <Badge variant="success" className="text-xs shrink-0">
                                  已就绪
                                </Badge>
                              </div>
                              <div className="text-xs text-muted-foreground font-mono mt-0.5">
                                {formatBytes(stagedDocx.file_size)} · 微软预览直链有效期 30 分钟
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={stageDocxMutation.isPending}
                              onClick={() => docxInputRef.current?.click()}
                            >
                              {stageDocxMutation.isPending ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RefreshCw className="h-3.5 w-3.5" />
                              )}{" "}
                              替换
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-muted-foreground hover:text-destructive"
                              disabled={stageDocxMutation.isPending}
                              onClick={handleRemoveDocx}
                            >
                              <Trash2 className="h-3.5 w-3.5" /> 移除
                            </Button>
                          </div>
                        </div>

                        {/* Embedded Microsoft Office Online Viewer */}
                        {officePreviewUrl && (
                          <div className="relative flex flex-col rounded-xl border border-border bg-card overflow-hidden min-h-[520px] h-[60vh]">
                            {(iframeLoading || stageDocxMutation.isPending) && (
                              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-card/95 backdrop-blur-xs p-6 text-center">
                                <Loader2 className="h-7 w-7 animate-spin text-primary" />
                                <div className="text-sm font-medium">
                                  {stageDocxMutation.isPending
                                    ? "正在替换为新的 .docx 原稿..."
                                    : "正在通过 Microsoft Office Online 加载原稿预览..."}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  首次解析可能需要数秒，预览完成后可直接核对排版并提交
                                </div>
                              </div>
                            )}
                            <iframe
                              key={officePreviewUrl}
                              src={officePreviewUrl}
                              title={`${stagedDocx.filename} 原稿预览`}
                              className="w-full flex-1 border-0 bg-white"
                              onLoad={() => setIframeLoading(false)}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </section>

                  {/* Section 3: Original High-Res Image Gallery */}
                  <section className="rounded-xl border border-border bg-card p-4 sm:p-5 space-y-3.5 shadow-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold flex items-center gap-1.5">
                          <ImageIcon className="h-4 w-4 text-primary shrink-0" />
                          原始高清配图画廊（选填）
                        </h3>
                        {galleryImages.length > 0 && (
                          <Badge variant="secondary" className="text-xs tabular-nums">
                            {galleryImages.length} 张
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
                          <Trash2 className="h-3.5 w-3.5" /> 清空配图
                        </Button>
                      )}
                    </div>

                    <input
                      ref={imageInputRef}
                      type="file"
                      multiple
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => handleAddImages(e.target.files)}
                    />

                    {/* Multi-select Drag & Drop Zone */}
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
                        galleryImages.length > 0 ? "px-4 py-4" : "px-6 py-7",
                        imageDragging
                          ? "border-primary bg-primary/6"
                          : "border-border bg-secondary/20 hover:border-primary/50 hover:bg-secondary/40"
                      )}
                    >
                      <div className="flex flex-col sm:flex-row items-center justify-center gap-2.5 text-sm">
                        <ImagePlus className="h-5 w-5 text-primary shrink-0" />
                        <span className="font-medium">
                          拖拽多张原始高清图到此处，或点击多选添加
                        </span>
                        <span className="text-xs text-muted-foreground">
                          自动检测像素尺寸（建议长边 ≥ 1200px）
                        </span>
                      </div>
                    </div>

                    {/* Live Thumbnail Grid with Natural Dimensions & Resolution Badges */}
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
                                  <Badge variant="secondary" className="absolute top-2 left-2 text-xs">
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
                  </section>
                </div>

                {/* Sticky Bottom Submit Bar */}
                <div className="sticky bottom-0 z-20 border-t border-border bg-card/95 backdrop-blur-xs px-4 sm:px-6 lg:px-7 py-3">
                  <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs sm:text-sm text-muted-foreground">
                      {!hasTitle ? (
                        <span>请填写「文章标题」后提交</span>
                      ) : !hasAuthor ? (
                        <span>请填写「作者署名」后提交</span>
                      ) : !hasDocxReady ? (
                        <span>请先上传 .docx 格式的 Word 原稿</span>
                      ) : (
                        <span className="text-foreground font-medium">
                          交付材料已就绪：1 份 .docx 原稿
                          {galleryImages.length > 0 ? ` + ${galleryImages.length} 张配图` : ""}
                        </span>
                      )}
                    </div>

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
                      ) : (
                        <>
                          {isRevision ? (
                            <FileUp className="h-4 w-4" />
                          ) : (
                            <Send className="h-4 w-4" />
                          )}{" "}
                          提交文稿与原图
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </form>
            )}
          </main>
        </div>
      ) : null}
    </div>
  );
}
