import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookMarked,
  CheckCircle2,
  Download,
  FileArchive,
  Loader2,
  Printer,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, formatDateTime, SLOT_STATUS_META, SLOT_TYPE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";

export function AssemblyExportPage() {
  const queryClient = useQueryClient();
  const { activePublicationId, activeIssueId, setActiveIssueId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [versionLabel, setVersionLabel] = useState("一校清样合刊");
  const [forceUnapproved, setForceUnapproved] = useState(true);
  const [injectHeaders, setInjectHeaders] = useState(true);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);

  const issuesQuery = useQuery({
    queryKey: ["issues", activePublicationId],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  useEffect(() => {
    const list = issuesQuery.data ?? [];
    if (list.length > 0 && (!activeIssueId || !list.some((i) => i.id === activeIssueId))) {
      setActiveIssueId(list[0].id);
    }
  }, [issuesQuery.data, activeIssueId, setActiveIssueId]);

  const activeIssue = (issuesQuery.data ?? []).find((i) => i.id === activeIssueId) ?? null;

  const slotsQuery = useQuery({
    queryKey: ["issue-slots", activeIssueId],
    enabled: Boolean(activeIssueId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const exportsQuery = useQuery({
    queryKey: ["issue-exports", activeIssueId],
    enabled: Boolean(activeIssueId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/exports", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const taskStatusQuery = useQuery({
    queryKey: ["export-task", activeTaskId],
    enabled: Boolean(activeTaskId),
    refetchInterval: 1500,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/exports/tasks/{task_id}", {
        params: { path: { task_id: activeTaskId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  useEffect(() => {
    const st = taskStatusQuery.data;
    if (!st) return;
    if (st.state === "SUCCESS") {
      toast.success("全刊双轨拼版导出完成！");
      setActiveTaskId(null);
      queryClient.invalidateQueries({ queryKey: ["issue-exports", activeIssueId] });
    } else if (st.state === "FAILURE") {
      toast.error(`合刊失败：${st.error ?? "未知错误"}`);
      setActiveTaskId(null);
    }
  }, [taskStatusQuery.data, activeIssueId, queryClient]);

  const triggerExportMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先选择刊期");
      const { data, error } = await apiClient.POST("/api/v1/issues/{issue_id}/exports", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          version_label: versionLabel.trim() || "合成版本",
          force_include_unapproved: forceUnapproved,
          inject_running_headers: injectHeaders,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (res) => {
      toast.success(res.message);
      setActiveTaskId(res.task_id);
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const slots = slotsQuery.data ?? [];
  const tocPreview = slots
    .filter((s) => s.slot_type !== "cover" && s.include_in_toc)
    .map((s, idx) => ({
      code: `P_ART_${String(idx + 1).padStart(2, "0")}`,
      section: s.section_name,
      title: s.submission_title || s.section_name,
      author: s.submission_author || "",
      startPage: s.computed_start_page ?? 1,
      pages: s.expected_pages,
    }));

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-bold">拼版与双轨无损成刊工坊</h1>
          <p className="text-xs text-muted-foreground mt-1">
            pikepdf 无损保留 CMYK 与 3mm 出血 · ReportLab 纯单色黑 K100 注入连续页码与眉题 · WeasyPrint 自动目录/占位符回填 · Ghostscript 150 DPI 电子阅读版。
          </p>
        </div>
        <select
          value={activeIssueId ?? ""}
          onChange={(e) => setActiveIssueId(e.target.value)}
          className="h-9 rounded-md border border-input bg-card px-3 text-sm font-medium"
        >
          {(issuesQuery.data ?? []).map((i) => (
            <option key={i.id} value={i.id}>
              {i.name} ({i.issue_code})
            </option>
          ))}
        </select>
      </div>

      {activeIssue && (
        <div className="grid lg:grid-cols-12 gap-5 items-start">
          {/* Left: Trigger & TOC Preview */}
          <div className="lg:col-span-5 space-y-5">
            <Card>
              <CardHeader>
                <CardTitle>一键触发双轨合成导出</CardTitle>
                <CardDescription>
                  当前目录模式：
                  {activeIssue.toc_mode === "auto_render"
                    ? "模式 A（WeasyPrint 全自动渲染）"
                    : "模式 B（美编精排 + {{P_ART_XX}} 占位符回填）"}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div>
                  <Label>导出版本标签 *</Label>
                  <Input
                    value={versionLabel}
                    onChange={(e) => setVersionLabel(e.target.value)}
                    placeholder="例如：一校清样合刊 / 最终印厂定稿"
                  />
                </div>
                <div className="space-y-2 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={injectHeaders}
                      onChange={(e) => setInjectHeaders(e.target.checked)}
                    />
                    在正文页注入纯单色黑 K100 眉题与连续页码（自动跳过外封与占页不印码前置页）
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={forceUnapproved}
                      onChange={(e) => setForceUnapproved(e.target.checked)}
                    />
                    允许包含未签发坑位（用于过程清样试拼；未交稿坑位自动生成占位页）
                  </label>
                </div>

                {activeTaskId && (
                  <div className="rounded-lg border border-primary/30 bg-accent/50 p-3 text-xs flex items-center gap-2.5">
                    <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
                    <div>
                      <div className="font-semibold text-primary">Celery 拼版引擎运行中...</div>
                      <div className="text-muted-foreground">
                        {taskStatusQuery.data?.progress_message || "排队调度中"}
                      </div>
                    </div>
                  </div>
                )}

                <Button
                  className="w-full h-10"
                  disabled={!isChief || triggerExportMutation.isPending || Boolean(activeTaskId)}
                  onClick={() => triggerExportMutation.mutate()}
                >
                  <Printer className="h-4 w-4" />
                  {activeTaskId ? "正在拼版合成..." : "生成印刷交付包 + 电子传阅版"}
                </Button>
                {!isChief && (
                  <p className="text-[11px] text-muted-foreground text-center">
                    仅刊物主编可执行全刊合成导出
                  </p>
                )}
              </CardContent>
            </Card>

            {/* Computed TOC Snapshot & Placeholder Reference */}
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <BookMarked className="h-4 w-4 text-primary" /> 自动推算目录与占位符对照表
                </CardTitle>
                <CardDescription>
                  随电子落版图顺序实时联动；美编精排目录时填入右侧占位符即可在合刊时自动回填页码。
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {tocPreview.length === 0 ? (
                  <div className="text-xs text-muted-foreground py-4 text-center">
                    暂无“纳入总目录”的正文坑位
                  </div>
                ) : (
                  tocPreview.map((item) => (
                    <div
                      key={item.code}
                      className="flex items-center justify-between gap-2 text-xs border-b border-border/60 pb-2"
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">
                          <span className="text-muted-foreground mr-1">[{item.section}]</span>
                          {item.title}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          {item.author || "—"} · 共 {item.pages}P
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 font-mono">
                        <Badge variant="outline" className="text-[10px]">
                          {`{{${item.code}}}`}
                        </Badge>
                        <span className="font-bold text-primary">P{item.startPage}</span>
                      </div>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>
          </div>

          {/* Right: Readiness Checklist + Export History Downloads */}
          <div className="lg:col-span-7 space-y-5">
            {/* Slot Readiness */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">合刊前全刊状态核查</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                {slots.map((s) => {
                  const st = SLOT_STATUS_META[s.status] ?? SLOT_STATUS_META.empty;
                  return (
                    <div
                      key={s.id}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs bg-background/60"
                    >
                      <span className={cn("h-2 w-2 rounded-full", st.dotClass)} />
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {s.slot_type === "cover"
                          ? s.cover_position || "外封"
                          : `P${s.computed_start_page ?? "-"}`}
                      </span>
                      <span className="font-medium">{s.section_name}</span>
                      <span className="text-[10px] text-muted-foreground">
                        ({SLOT_TYPE_LABELS[s.slot_type]})
                      </span>
                    </div>
                  );
                })}
              </CardContent>
            </Card>

            {/* Export History Cards */}
            <Card>
              <CardHeader>
                <CardTitle>成刊导出历史（永久归档于 sophora-archive）</CardTitle>
                <CardDescription>
                  严格分离印刷厂交付包与电子传阅压缩版，点击即通过 HTTPS 临时签名链接高速下载。
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {(exportsQuery.data ?? []).map((exp) => (
                  <div
                    key={exp.id}
                    className="rounded-xl border border-border p-4 space-y-3 bg-background/50"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-editorial font-bold text-base flex items-center gap-2">
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          {exp.version_label}
                        </div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          导出人：{exp.creator_name || "主编"} · {formatDateTime(exp.created_at)} ·
                          收录目录 {exp.toc_snapshot.length} 篇
                        </div>
                      </div>
                      <Badge variant="success">双轨归档完成</Badge>
                    </div>

                    <div className="grid sm:grid-cols-3 gap-2.5">
                      {exp.cover_print_url ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="justify-start"
                          onClick={() =>
                            window.open(exp.cover_print_url!, "_blank", "noopener,noreferrer")
                          }
                        >
                          <FileArchive className="h-3.5 w-3.5 text-primary" /> 00_Cover_Spread.pdf
                        </Button>
                      ) : (
                        <div className="rounded-md border border-dashed border-border px-3 py-1.5 text-[11px] text-muted-foreground flex items-center">
                          本期未上传外封
                        </div>
                      )}
                      {exp.inner_print_url && (
                        <Button
                          size="sm"
                          className="justify-start"
                          onClick={() =>
                            window.open(exp.inner_print_url!, "_blank", "noopener,noreferrer")
                          }
                        >
                          <Download className="h-3.5 w-3.5" /> 01_Inner_Body.pdf (印刷版)
                        </Button>
                      )}
                      {exp.digital_reader_url && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="justify-start"
                          onClick={() =>
                            window.open(exp.digital_reader_url!, "_blank", "noopener,noreferrer")
                          }
                        >
                          <Sparkles className="h-3.5 w-3.5 text-primary" /> 电子传阅版 (150DPI)
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                {(exportsQuery.data ?? []).length === 0 && (
                  <div className="py-10 text-center text-xs text-muted-foreground">
                    尚未生成任何成刊导出包，请在左侧填写版本标签并点击合成按钮。
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
