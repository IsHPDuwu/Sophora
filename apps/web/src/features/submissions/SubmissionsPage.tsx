import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import DiffMatchPatch from "diff-match-patch";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileUp,
  GitCompare,
  Image as ImageIcon,
  Link2,
  Lock,
  MessageSquarePlus,
  Plus,
  Send,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, apiUploadForm, extractErrorMessage, type Schemas } from "@/lib/api";
import { cn, formatBytes, formatDateTime, SUBMISSION_STATUS_META } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label, Textarea } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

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

export function SubmissionsPage() {
  const queryClient = useQueryClient();
  const { activePublicationId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const isEditor = roles.has("chief_editor") || roles.has("text_editor");

  const [statusFilter, setStatusFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diffBaseVerNum, setDiffBaseVerNum] = useState<number | null>(null);
  const [revisionNotes, setRevisionNotes] = useState("");
  const [commentText, setCommentText] = useState("");
  const [commentParaIdx, setCommentParaIdx] = useState("");

  // New submission upload dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [cTitle, setCTitle] = useState("");
  const [cSubtitle, setCSubtitle] = useState("");
  const [cAuthor, setCAuthor] = useState("");
  const [cContact, setCContact] = useState("");
  const [cMarkdown, setCMarkdown] = useState("");
  const [cDocFile, setCDocFile] = useState<File | null>(null);
  const [cImages, setCImages] = useState<File[]>([]);

  // Magic Invite dialog
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invName, setInvName] = useState("");
  const [invSection, setInvSection] = useState("");
  const [invDays, setInvDays] = useState("14");
  const [invMaxUses, setInvMaxUses] = useState("5");

  const subsQuery = useQuery({
    queryKey: ["submissions", activePublicationId, statusFilter],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions", {
        params: { query: statusFilter ? { status: statusFilter } : {} },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const invitesQuery = useQuery({
    queryKey: ["submission-invites", activePublicationId],
    enabled: isEditor,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions/invites");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const activeSubId = selectedId ?? (subsQuery.data ?? [])[0]?.id ?? null;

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
    }
  }, [editor, latestVersion?.id, detail?.status, isEditor]);

  const diffChunks = useMemo(() => {
    if (!detail || !latestVersion || !diffBaseVerNum) return null;
    const baseVer = detailVersions.find((v) => v.version_num === diffBaseVerNum);
    if (!baseVer) return null;
    const dmp = new DiffMatchPatch();
    const diffs = dmp.diff_main(baseVer.clean_markdown, latestVersion.clean_markdown);
    dmp.diff_cleanupSemantic(diffs);
    return diffs;
  }, [detail, latestVersion, diffBaseVerNum]);

  const createSubmissionMutation = useMutation({
    mutationFn: async () => {
      const fd = new FormData();
      fd.append("title", cTitle.trim());
      fd.append("author_name", cAuthor.trim());
      if (cSubtitle.trim()) fd.append("subtitle", cSubtitle.trim());
      if (cContact.trim()) fd.append("author_contact", cContact.trim());
      if (cMarkdown.trim()) fd.append("clean_markdown", cMarkdown.trim());
      if (cDocFile) fd.append("manuscript_file", cDocFile);
      cImages.forEach((img) => fd.append("images", img));
      return apiUploadForm<Schemas["SubmissionDetailResponse"]>("/api/v1/submissions/upload", fd);
    },
    onSuccess: (created) => {
      toast.success(`投稿「${created.title}」已入池并触发文稿沙箱预检`);
      setCreateOpen(false);
      setCTitle("");
      setCSubtitle("");
      setCAuthor("");
      setCContact("");
      setCMarkdown("");
      setCDocFile(null);
      setCImages([]);
      setSelectedId(created.id);
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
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
      toast.success("稿件审校状态已更新");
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
      toast.success("已终审锁定定稿，并生成不可篡改《排版素材包》ZIP");
      queryClient.invalidateQueries({ queryKey: ["submission-detail", detail?.id] });
      queryClient.invalidateQueries({ queryKey: ["submissions"] });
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
            comment: commentText.trim(),
          },
        }
      );
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已添加审校批注");
      setCommentText("");
      setCommentParaIdx("");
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
      const { data, error } = await apiClient.POST("/api/v1/submissions/invites", {
        body: {
          invitee_name: invName.trim() || null,
          target_section: invSection.trim() || null,
          expires_in_days: Number(invDays) || 14,
          max_uses: Number(invMaxUses) || 5,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async (inv) => {
      await navigator.clipboard.writeText(inv.invite_url).catch(() => {});
      toast.success("已生成免登约稿链接并复制到剪贴板");
      setInvName("");
      setInvSection("");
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

  return (
    <div className="p-6 max-w-[1440px] mx-auto space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-bold">投稿池、三审三校与定稿打包台</h1>
          <p className="text-xs text-muted-foreground mt-1">
            支持 .docx / .md + 高清原图多源收稿、外部作者免登约稿链接、Tiptap 修订、多版本 Diff 对比与《排版素材包》锁定打包。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isEditor && (
            <Button variant="outline" size="sm" onClick={() => setInviteOpen(true)}>
              <Link2 className="h-4 w-4" /> 生成免登约稿链接
            </Button>
          )}
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> 新建 / 上传稿件
          </Button>
        </div>
      </div>

      {/* Status Filter Pills */}
      <div className="flex flex-wrap gap-2">
        {[
          { k: "", label: "全部稿件" },
          { k: "submitted", label: "待初审" },
          { k: "under_review", label: "审校中" },
          { k: "revision_needed", label: "退修中" },
          { k: "text_locked", label: "终审定稿" },
        ].map((item) => (
          <Button
            key={item.k}
            size="sm"
            variant={statusFilter === item.k ? "default" : "outline"}
            onClick={() => setStatusFilter(item.k)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {/* Split Workspace */}
      <div className="grid lg:grid-cols-12 gap-4 items-start">
        {/* Left List */}
        <Card className="lg:col-span-4 overflow-hidden">
          <CardHeader className="py-3 px-4 border-b border-border">
            <CardTitle className="text-sm">文稿池（{(subsQuery.data ?? []).length}）</CardTitle>
          </CardHeader>
          <div className="divide-y divide-border max-h-[680px] overflow-y-auto">
            {(subsQuery.data ?? []).map((s) => {
              const st = SUBMISSION_STATUS_META[s.status] ?? SUBMISSION_STATUS_META.submitted;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedId(s.id)}
                  className={cn(
                    "w-full text-left p-3.5 hover:bg-secondary/40 transition-colors cursor-pointer space-y-1.5",
                    activeSubId === s.id && "bg-accent/60 border-l-2 border-primary"
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-semibold text-sm line-clamp-1">{s.title}</span>
                    <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0", st.className)}>
                      {st.label}
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground flex items-center justify-between">
                    <span>作者：{s.author_name}</span>
                    <span className="font-mono text-[11px]">
                      v{s.latest_version_num ?? 1} · {s.latest_word_count ?? 0} 字
                    </span>
                  </div>
                </button>
              );
            })}
            {(subsQuery.data ?? []).length === 0 && (
              <div className="py-12 text-center text-xs text-muted-foreground">
                暂无投稿记录，可点击右上角上传稿件或向外部作者发放免登约稿链接。
              </div>
            )}
          </div>
        </Card>

        {/* Right Detail / Editor / Diff / Bundle */}
        <Card className="lg:col-span-8">
          {detail && latestVersion ? (
            <>
              <CardHeader className="border-b border-border space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="font-editorial text-xl font-bold">{detail.title}</h2>
                      <span
                        className={cn(
                          "rounded-full px-2.5 py-0.5 text-xs font-medium",
                          (SUBMISSION_STATUS_META[detail.status] ?? SUBMISSION_STATUS_META.submitted)
                            .className
                        )}
                      >
                        {(SUBMISSION_STATUS_META[detail.status] ?? SUBMISSION_STATUS_META.submitted).label}
                      </span>
                    </div>
                    {detail.subtitle && (
                      <div className="text-xs text-muted-foreground mt-0.5">{detail.subtitle}</div>
                    )}
                    <div className="text-xs text-muted-foreground mt-1 font-mono">
                      作者：{detail.author_name}
                      {detail.author_contact ? ` (${detail.author_contact})` : ""} · 当前 v
                      {latestVersion.version_num} · {latestVersion.word_count} 字 · 预估约{" "}
                      {Math.max(1, Math.ceil(latestVersion.word_count / 1200))} 页
                    </div>
                  </div>

                  {/* Editorial Workflow Buttons */}
                  <div className="flex flex-wrap items-center gap-2">
                    {detail.status === "text_locked" && detail.asset_package_key ? (
                      <Button size="sm" onClick={() => handleDownloadBundle(detail.id)}>
                        <Download className="h-3.5 w-3.5" /> 下载《排版素材包》ZIP
                      </Button>
                    ) : (
                      <>
                        {isEditor && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => updateStatusMutation.mutate("revision_needed")}
                          >
                            退修作者
                          </Button>
                        )}
                        {isChief && (
                          <Button
                            size="sm"
                            onClick={() => lockBundleMutation.mutate()}
                            disabled={lockBundleMutation.isPending}
                          >
                            <Lock className="h-3.5 w-3.5" />{" "}
                            {lockBundleMutation.isPending ? "打包中..." : "主编终审定稿并打包"}
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </CardHeader>

              <CardContent className="pt-4">
                <Tabs defaultValue="editor">
                  <TabsList>
                    <TabsTrigger value="editor">Tiptap 正文修订</TabsTrigger>
                    <TabsTrigger value="diff">
                      <GitCompare className="h-3.5 w-3.5 mr-1" /> 版本差异对比 ({detailVersions.length})
                    </TabsTrigger>
                    <TabsTrigger value="attachments">
                      <ImageIcon className="h-3.5 w-3.5 mr-1" /> 原图与文稿体检 (
                      {latestVersion.attachments_meta.length})
                    </TabsTrigger>
                    <TabsTrigger value="comments">
                      审校批注 ({latestComments.length})
                    </TabsTrigger>
                  </TabsList>

                  {/* Tiptap Editor Tab */}
                  <TabsContent value="editor" className="mt-4 space-y-3">
                    <div className="rounded-xl border border-border bg-background/60 p-4">
                      <EditorContent editor={editor} />
                    </div>
                    {isEditor && detail.status !== "text_locked" && (
                      <div className="flex items-center gap-2">
                        <Input
                          placeholder="填写本次修订说明（可选）..."
                          value={revisionNotes}
                          onChange={(e) => setRevisionNotes(e.target.value)}
                          className="flex-1"
                        />
                        <Button
                          onClick={() => saveNewVersionMutation.mutate()}
                          disabled={saveNewVersionMutation.isPending}
                        >
                          <Send className="h-3.5 w-3.5" /> 保存为新版本 v
                          {latestVersion.version_num + 1}
                        </Button>
                      </div>
                    )}
                  </TabsContent>

                  {/* Multi-Version Diff Tab */}
                  <TabsContent value="diff" className="mt-4 space-y-3">
                    {detailVersions.length < 2 ? (
                      <div className="py-10 text-center text-xs text-muted-foreground">
                        当前仅有 1 个版本（v1），保存修订版后即可在此逐字对比差异。
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-muted-foreground">对比基准版本：</span>
                          <select
                            value={diffBaseVerNum ?? ""}
                            onChange={(e) => setDiffBaseVerNum(Number(e.target.value))}
                            className="h-8 rounded border border-input bg-card px-2 font-mono"
                          >
                            {detailVersions.slice(1).map((v) => (
                              <option key={v.id} value={v.version_num}>
                                v{v.version_num} ({formatDateTime(v.created_at)})
                              </option>
                            ))}
                          </select>
                          <span className="text-muted-foreground">→ 当前最新版 v{latestVersion.version_num}</span>
                        </div>
                        <div className="rounded-xl border border-border bg-background/70 p-4 text-sm leading-relaxed whitespace-pre-wrap font-serif">
                          {(diffChunks ?? []).map(([op, text], i) => {
                            if (op === 1) {
                              return (
                                <ins
                                  key={i}
                                  className="bg-emerald-200/70 dark:bg-emerald-900/60 text-emerald-950 dark:text-emerald-200 no-underline px-0.5 rounded"
                                >
                                  {text}
                                </ins>
                              );
                            }
                            if (op === -1) {
                              return (
                                <del
                                  key={i}
                                  className="bg-red-200/70 dark:bg-red-900/60 text-red-950 dark:text-red-200 px-0.5 rounded"
                                >
                                  {text}
                                </del>
                              );
                            }
                            return <span key={i}>{text}</span>;
                          })}
                        </div>
                      </>
                    )}
                  </TabsContent>

                  {/* Attachments & Doc Preflight Tab */}
                  <TabsContent value="attachments" className="mt-4 space-y-4">
                    {/* Doc Preflight Report */}
                    <div className="space-y-2">
                      <div className="text-xs font-semibold">文稿与原图沙箱体检报告</div>
                      {(latestVersion.preflight_report ?? []).length === 0 ? (
                        <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/30 p-3 text-xs text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                          <CheckCircle2 className="h-4 w-4" /> 字数、原图分辨率与占位符预检全部通过
                        </div>
                      ) : (
                        (latestVersion.preflight_report ?? []).map((f, idx) => (
                          <div
                            key={idx}
                            className={cn(
                              "rounded-lg border p-3 text-xs space-y-1",
                              f.level === "ERROR"
                                ? "border-red-200 bg-red-50/70 dark:border-red-900/60 dark:bg-red-950/30"
                                : "border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30"
                            )}
                          >
                            <div className="flex items-center justify-between">
                              <Badge variant={f.level === "ERROR" ? "destructive" : "warning"}>
                                <AlertTriangle className="h-3 w-3 mr-1" />
                                {String(f.level)}
                              </Badge>
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {String(f.location ?? "")}
                              </span>
                            </div>
                            <div className="font-medium">{String(f.message ?? "")}</div>
                            {Boolean(f.suggestion) && (
                              <div className="text-[11px] text-muted-foreground">
                                建议：{String(f.suggestion)}
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>

                    {/* Attachments List */}
                    <div className="space-y-2">
                      <div className="text-xs font-semibold">原始高清配图清单</div>
                      {latestVersion.attachments_meta.length === 0 ? (
                        <div className="text-xs text-muted-foreground py-4">无配图附件</div>
                      ) : (
                        <div className="grid sm:grid-cols-2 gap-2.5">
                          {latestVersion.attachments_meta.map((att, idx) => {
                            const w = Number(att.width ?? 0);
                            const h = Number(att.height ?? 0);
                            const lowRes = Math.max(w, h) > 0 && Math.max(w, h) < 1200;
                            return (
                              <div
                                key={idx}
                                className="rounded-lg border border-border p-3 text-xs flex items-center justify-between gap-2"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium truncate">
                                    {String(att.filename ?? "image")}
                                  </div>
                                  <div className="text-[11px] font-mono text-muted-foreground">
                                    {w}×{h}px · {String(att.mode ?? "")} ·{" "}
                                    {formatBytes(Number(att.file_size ?? 0))}
                                  </div>
                                </div>
                                <Badge variant={lowRes ? "destructive" : "success"}>
                                  {lowRes ? "低清预警" : "原图达标"}
                                </Badge>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </TabsContent>

                  {/* Comments Tab */}
                  <TabsContent value="comments" className="mt-4 space-y-3">
                    <div className="flex gap-2">
                      <Input
                        type="number"
                        min={1}
                        placeholder="段落号"
                        className="w-24"
                        value={commentParaIdx}
                        onChange={(e) => setCommentParaIdx(e.target.value)}
                      />
                      <Input
                        placeholder="输入审校修改意见..."
                        value={commentText}
                        onChange={(e) => setCommentText(e.target.value)}
                        className="flex-1"
                      />
                      <Button
                        size="sm"
                        onClick={() => addCommentMutation.mutate()}
                        disabled={!commentText.trim() || addCommentMutation.isPending}
                      >
                        <MessageSquarePlus className="h-4 w-4" /> 添加
                      </Button>
                    </div>
                    <div className="space-y-2">
                      {latestComments.map((c) => (
                        <div
                          key={c.id}
                          className={cn(
                            "rounded-lg border border-border p-3 text-xs flex items-start justify-between gap-3",
                            c.is_resolved && "opacity-60 bg-secondary/40"
                          )}
                        >
                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              {c.paragraph_index && (
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  第 {c.paragraph_index} 段
                                </Badge>
                              )}
                              <span className="font-medium">{c.author_name || "责编"}</span>
                              <span className="text-muted-foreground">
                                {formatDateTime(c.created_at)}
                              </span>
                            </div>
                            <p className={cn(c.is_resolved && "line-through")}>{c.comment}</p>
                          </div>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-[11px] shrink-0"
                            onClick={() => toggleCommentMutation.mutate(c.id)}
                          >
                            <Check className="h-3 w-3" /> {c.is_resolved ? "已处理" : "标记已处理"}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </TabsContent>
                </Tabs>
              </CardContent>
            </>
          ) : (
            <CardContent className="py-16 text-center text-sm text-muted-foreground">
              请选择左侧稿件查看审校工作台
            </CardContent>
          )}
        </Card>
      </div>

      {/* Create / Upload Submission Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>上传新文稿与原始配图</DialogTitle>
            <DialogDescription>
              支持上传 .docx / .md 自动提取纯净文本与嵌入式图片，或直接粘贴正文。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createSubmissionMutation.mutate();
            }}
          >
            <div>
              <Label>主标题 *</Label>
              <Input required value={cTitle} onChange={(e) => setCTitle(e.target.value)} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>作者署名 *</Label>
                <Input required value={cAuthor} onChange={(e) => setCAuthor(e.target.value)} />
              </div>
              <div>
                <Label>联系方式（可选）</Label>
                <Input value={cContact} onChange={(e) => setCContact(e.target.value)} />
              </div>
            </div>
            <div>
              <Label>上传文稿文件（.docx / .md，可选）</Label>
              <Input
                type="file"
                accept=".docx,.md,.txt"
                onChange={(e) => setCDocFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div>
              <Label>上传原始高清配图（可多选）</Label>
              <Input
                type="file"
                multiple
                accept="image/*"
                onChange={(e) => setCImages(Array.from(e.target.files ?? []))}
              />
            </div>
            <div>
              <Label>在线正文（若未上传文件，可直接粘贴 Markdown / 纯文本）</Label>
              <Textarea
                rows={5}
                value={cMarkdown}
                onChange={(e) => setCMarkdown(e.target.value)}
                placeholder="在此粘贴正文..."
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createSubmissionMutation.isPending}>
                <FileUp className="h-4 w-4" />{" "}
                {createSubmissionMutation.isPending ? "上传解析中..." : "提交入池"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Magic Upload Invite Manager Dialog */}
      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>外部作者免登约稿链接（Magic Upload Token）</DialogTitle>
            <DialogDescription>
              外部作者无需注册账号，凭链接即可直接提交初稿与高清原图，退修时沿用同一链接上传修订版。
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid grid-cols-2 gap-3 pb-4 border-b border-border"
            onSubmit={(e) => {
              e.preventDefault();
              createInviteMutation.mutate();
            }}
          >
            <div>
              <Label>约稿对象备注</Label>
              <Input
                placeholder="例如：特约作者-林先生"
                value={invName}
                onChange={(e) => setInvName(e.target.value)}
              />
            </div>
            <div>
              <Label>预设栏目</Label>
              <Input
                placeholder="例如：风物志"
                value={invSection}
                onChange={(e) => setInvSection(e.target.value)}
              />
            </div>
            <div>
              <Label>有效天数</Label>
              <Input type="number" min={1} max={180} value={invDays} onChange={(e) => setInvDays(e.target.value)} />
            </div>
            <div>
              <Label>最大提交/修订次数</Label>
              <Input type="number" min={1} max={50} value={invMaxUses} onChange={(e) => setInvMaxUses(e.target.value)} />
            </div>
            <div className="col-span-2 flex justify-end">
              <Button type="submit" size="sm" disabled={createInviteMutation.isPending}>
                <Link2 className="h-4 w-4" /> 生成并复制免登链接
              </Button>
            </div>
          </form>

          <div className="space-y-2 max-h-60 overflow-y-auto pt-2">
            {(invitesQuery.data ?? []).map((inv) => (
              <div
                key={inv.id}
                className="rounded-lg border border-border p-2.5 flex items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-medium truncate">
                    {inv.invitee_name || "未命名约稿"} · {inv.target_section || "不限栏目"}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground truncate">
                    {inv.invite_url}
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    已用 {inv.used_count}/{inv.max_uses} · 过期 {formatDateTime(inv.expires_at)}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    await navigator.clipboard.writeText(inv.invite_url);
                    toast.success("已复制链接");
                  }}
                >
                  <Copy className="h-3.5 w-3.5" /> 复制
                </Button>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
