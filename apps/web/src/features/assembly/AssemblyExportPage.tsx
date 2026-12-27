import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookMarked,
  CheckCircle2,
  ClipboardCopy,
  Download,
  FileArchive,
  Loader2,
  Plus,
  Printer,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, copyTextToClipboard, formatDateTime, getSpreadModeBadge, openSafeUrl } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";

export function AssemblyExportPage() {
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const { activeIssueId, setCreateIssueModalOpen } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [versionLabel, setVersionLabel] = useState("一校清样合刊");
  const [forceUnapproved, setForceUnapproved] = useState(true);
  const [injectHeaders, setInjectHeaders] = useState(true);
  const [activeTask, setActiveTask] = useState<{ taskId: string; issueId: string } | null>(null);

  const activeTaskId = activeTask?.taskId ?? null;
  const isCurrentIssueExporting = Boolean(activeTask && activeTask.issueId === activeIssueId);

  const dashboardQuery = useQuery({
    queryKey: ["issue-dashboard", activeIssueId],
    enabled: Boolean(activeIssueId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/dashboard", {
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
    if (!st || !activeTask) return;
    if (st.state === "SUCCESS") {
      toast.success("全刊双轨拼版导出完成！");
      const targetIssueId = activeTask.issueId;
      setActiveTask(null);
      queryClient.invalidateQueries({ queryKey: ["issue-exports", targetIssueId] });
    } else if (st.state === "FAILURE") {
      toast.error(`合刊失败：${st.error ?? "未知错误"}`);
      setActiveTask(null);
    } else if (st.state === "REVOKED") {
      toast.error("拼版导出任务已取消");
      setActiveTask(null);
    }
  }, [taskStatusQuery.data, activeTask, queryClient]);

  useEffect(() => {
    if (taskStatusQuery.isError && activeTask) {
      toast.error(`查询导出任务状态失败：${extractErrorMessage(taskStatusQuery.error)}`);
      setActiveTask(null);
    }
  }, [taskStatusQuery.isError, taskStatusQuery.error, activeTask]);

  const triggerExportMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先选择刊期");
      const issueIdAtTrigger = activeIssueId;
      const { data, error } = await apiClient.POST("/api/v1/issues/{issue_id}/exports", {
        params: { path: { issue_id: issueIdAtTrigger } },
        body: {
          version_label: versionLabel.trim() || "合成版本",
          force_include_unapproved: forceUnapproved,
          inject_running_headers: injectHeaders,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return { res: data, issueId: issueIdAtTrigger };
    },
    onSuccess: ({ res, issueId }) => {
      toast.success(res.message);
      setActiveTask({ taskId: res.task_id, issueId });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const dash = dashboardQuery.data ?? null;
  const activeIssue = dash?.issue ?? null;

  if (!activeIssueId) {
    return (
      <div className="h-full flex items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
          <Printer className="h-9 w-9 mx-auto text-primary/70" />
          <div className="font-editorial text-2xl font-bold">尚未选择刊期</div>
          <p className="text-sm text-muted-foreground">
            请从顶部全局上下文栏切换或新建刊期，再进入拼版与成刊工坊生成双轨印刷/电子成品包。
          </p>
          {isChief && (
            <Button size="sm" onClick={() => setCreateIssueModalOpen(true)}>
              <Plus className="h-4 w-4" /> 新建刊期
            </Button>
          )}
        </div>
      </div>
    );
  }

  const coverSlots = dash?.cover_slots ?? [];
  const innerSlots = dash?.inner_slots ?? [];
  const coverReady = coverSlots.length > 0 && coverSlots.every((s) => s.status === "approved");
  const coverUploaded = coverSlots.some((s) => Boolean(s.latest_delivery));
  const innerApproved = innerSlots.filter((s) => s.status === "approved").length;
  const unresolvedAnns = (dash?.open_annotations_total ?? 0) + (dash?.fixed_annotations_total ?? 0);
  const totalInnerPages = activeIssue?.total_inner_pages ?? 0;
  const isEvenPages = totalInnerPages > 0 && totalInnerPages % 2 === 0;
  const isQuadPages = totalInnerPages > 0 && totalInnerPages % 4 === 0;

  const tocPreview = innerSlots
    .filter((s) => s.include_in_toc)
    .map((s, idx) => ({
      code: `P_ART_${String(idx + 1).padStart(2, "0")}`,
      section: s.section_name,
      title: s.submission_title || s.section_name,
      author: s.submission_author || "",
      startPage: s.computed_start_page ?? 1,
      pages: s.effective_pages ?? s.expected_pages,
      spreadBadge: getSpreadModeBadge(s),
    }));

  const handleCopyPlaceholders = async () => {
    const text = tocPreview
      .map((item) => `{{${item.code}}}\tP${String(item.startPage).padStart(2, "0")}\t[${item.section}] ${item.title}`)
      .join("\n");
    const ok = await copyTextToClipboard(text || "暂无目录条目");
    if (ok) {
      toast.success("已复制目录占位符对照表到剪贴板");
    } else {
      toast.error("复制到剪贴板失败，请手动选取复制");
    }
  };

  const healthChecks = [
    {
      label: "外封交付状态",
      ok: coverReady,
      warn: !coverReady && coverUploaded,
      detail: coverReady
        ? `已签发过审（${coverSlots.length} 个外封坑位）`
        : coverUploaded
          ? "外封已上传，尚未全部签发可合刊"
          : "尚未上传外封（将仅导出内芯）",
    },
    {
      label: "内芯版面过审比例",
      ok: innerSlots.length > 0 && innerApproved === innerSlots.length,
      warn: innerApproved > 0 && innerApproved < innerSlots.length,
      detail: `${innerApproved} / ${innerSlots.length} 个内芯坑位可合刊（${dash?.slot_approval_rate ?? 0}%）`,
    },
    {
      label: "校对批注清零核查",
      ok: unresolvedAnns === 0,
      warn: false,
      detail:
        unresolvedAnns === 0
          ? "全刊未销项批注已清零"
          : `仍有 ${dash?.open_annotations_total ?? 0} 条待改、${dash?.fixed_annotations_total ?? 0} 条待核验`,
    },
    {
      label: "奇偶页与装订页数合规性",
      ok: isEvenPages,
      warn: isEvenPages && !isQuadPages,
      detail:
        totalInnerPages === 0
          ? "尚未配置内芯页数"
          : isQuadPages
            ? `内芯共 ${totalInnerPages}P（满足胶装 / 骑马钉 4P 整数倍）`
            : isEvenPages
              ? `内芯共 ${totalInnerPages}P（满足双面印刷偶数页；骑马钉建议调整为 4 的倍数）`
              : `内芯共 ${totalInnerPages}P（奇数页，印厂拼版会自动补 1P 空白）`,
    },
  ];

  const leftPaneContent = activeIssue ? (
    <>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">合刊前健康检查清单</CardTitle>
          <CardDescription>
            实时聚合全刊外封、内芯过审率、批注销项与装订页数合规性
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {healthChecks.map((item) => (
            <div
              key={item.label}
              className="rounded-lg border border-border bg-background/60 p-3 flex items-start gap-2.5 text-sm"
            >
              {item.ok ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle
                  className={cn(
                    "h-4 w-4 shrink-0 mt-0.5",
                    item.warn ? "text-amber-500" : "text-red-500"
                  )}
                />
              )}
              <div className="min-w-0">
                <div className="font-semibold">{item.label}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{item.detail}</div>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">双轨成刊导出控制</CardTitle>
          <CardDescription>
            目录模式：
            {activeIssue.toc_mode === "auto_render"
              ? "模式 A（WeasyPrint 全自动渲染 K100 目录）"
              : "模式 B（美编精排 + {{P_ART_XX}} 占位符自动回填）"}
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
          <div className="space-y-2 text-sm">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={injectHeaders}
                onChange={(e) => setInjectHeaders(e.target.checked)}
              />
              <span>
                自动原色回填母版 {"{{PAGE}}"} / {"{{SECTION}}"} 占位符（无占位符页面兜底压印 K100 眉题页码；占页不印码页自动移除占位符）
              </span>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={forceUnapproved}
                onChange={(e) => setForceUnapproved(e.target.checked)}
              />
              <span>允许未签发坑位生成占位页试拼（过程清样模式）</span>
            </label>
          </div>

          {isCurrentIssueExporting && (
            <div className="rounded-lg border border-primary/30 bg-accent/50 p-3 text-sm flex items-center gap-2.5">
              <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
              <div>
                <div className="font-semibold text-primary">Celery 无损拼版引擎运行中...</div>
                <div className="text-xs text-muted-foreground">
                  {taskStatusQuery.data?.progress_message || "排队调度中"}
                </div>
              </div>
            </div>
          )}

          <Button
            className="w-full h-10"
            disabled={!isChief || triggerExportMutation.isPending || Boolean(activeTask)}
            onClick={() => triggerExportMutation.mutate()}
          >
            <Printer className="h-4 w-4" />
            {isCurrentIssueExporting
              ? "正在拼版合成..."
              : activeTask
                ? "其他刊期拼版任务运行中..."
                : "生成双轨成刊包"}
          </Button>
          {!isChief && (
            <p className="text-xs text-muted-foreground text-center">
              仅刊物主编可执行全刊合成导出
            </p>
          )}
        </CardContent>
      </Card>
    </>
  ) : null;

  const rightPaneContent = activeIssue ? (
    <>
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <BookMarked className="h-4 w-4 text-primary shrink-0" /> 自动推算目录与占位符对照表
            </CardTitle>
            <CardDescription>
              实时联动电子落版总控大表物理页序，可直接复制供美编精排目录使用
            </CardDescription>
          </div>
          {tocPreview.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs self-start sm:self-auto shrink-0"
              onClick={handleCopyPlaceholders}
            >
              <ClipboardCopy className="h-3.5 w-3.5" /> 复制占位符对照表
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-1.5 max-h-64 overflow-y-auto">
          {tocPreview.length === 0 ? (
            <div className="text-sm text-muted-foreground py-6 text-center">
              暂无“收录进全刊目录”的正文栏目坑位
            </div>
          ) : (
            tocPreview.map((item) => (
              <div
                key={item.code}
                className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 text-sm border-b border-border/60 py-1.5"
              >
                <div className="min-w-0">
                  <span className="text-muted-foreground mr-1.5">[{item.section}]</span>
                  <span className="font-medium">{item.title}</span>
                  {item.author && (
                    <span className="text-muted-foreground ml-1.5">／{item.author}</span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0 font-mono">
                  {item.spreadBadge && (
                    <span
                      title={item.spreadBadge.title}
                      className={cn(
                        "font-sans rounded px-1.5 py-0.5 text-xs font-medium leading-none",
                        item.spreadBadge.className
                      )}
                    >
                      {item.spreadBadge.label}
                    </span>
                  )}
                  <Badge variant="outline" className="text-xs">
                    {`{{${item.code}}}`}
                  </Badge>
                  <span className="font-bold text-primary w-9 text-right">
                    P{String(item.startPage).padStart(2, "0")}
                  </span>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">成刊归档历史（sophora-archive 永久保存）</CardTitle>
          <CardDescription>
            区分「印厂标准交付包（含 3mm 出血与 CMYK）」与「电子传阅一体化压缩版（150 DPI + 书签）」
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3.5">
          {(exportsQuery.data ?? []).map((exp) => (
            <div
              key={exp.id}
              className="rounded-xl border border-border p-3.5 sm:p-4 space-y-3 bg-background/50"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-editorial font-bold text-lg flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                    <span className="truncate">{exp.version_label}</span>
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    导出：{exp.creator_name || "主编"} · {formatDateTime(exp.created_at)} · 目录收录{" "}
                    {exp.toc_snapshot.length} 篇
                  </div>
                </div>
                <Badge variant="success" className="shrink-0">
                  双轨成品就绪
                </Badge>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="rounded-lg border border-border bg-card p-3 space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    印厂交付包（CMYK 无损 + 3mm 出血）
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {exp.cover_print_url && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => {
                          if (!openSafeUrl(exp.cover_print_url)) {
                            toast.error("外封下载链接无效");
                          }
                        }}
                      >
                        <FileArchive className="h-3.5 w-3.5 text-primary" /> 00_Cover_Spread.pdf
                      </Button>
                    )}
                    {exp.inner_print_url && (
                      <Button
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => {
                          if (!openSafeUrl(exp.inner_print_url)) {
                            toast.error("内芯下载链接无效");
                          }
                        }}
                      >
                        <Download className="h-3.5 w-3.5" /> 01_Inner_Body.pdf
                      </Button>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-border bg-card p-3 space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    电子传阅压缩版（单本裁出血 + 150DPI + 书签）
                  </div>
                  {exp.digital_reader_url && (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-8 text-xs w-full justify-start"
                      onClick={() => {
                        if (!openSafeUrl(exp.digital_reader_url)) {
                          toast.error("电子版下载链接无效");
                        }
                      }}
                    >
                      <Sparkles className="h-3.5 w-3.5 text-primary" /> 下载电子阅读一体化 PDF
                    </Button>
                  )}
                </div>
              </div>
            </div>
          ))}
          {(exportsQuery.data ?? []).length === 0 && (
            <div className="py-10 text-center text-sm text-muted-foreground">
              尚未生成任何成刊导出包，请在{isMobile ? "上方" : "左侧"}确认健康检查项后点击「生成双轨成刊包」。
            </div>
          )}
        </CardContent>
      </Card>
    </>
  ) : null;

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Compact Top Bar */}
      <div className="min-h-12 shrink-0 border-b border-border bg-card/60 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="font-editorial text-lg font-bold shrink-0">拼版与成刊工坊</h1>
          <span className="text-sm text-muted-foreground truncate hidden md:inline">
            {activeIssue
              ? `${activeIssue.name} (${activeIssue.issue_code}) · ${activeIssue.page_width_mm}×${activeIssue.page_height_mm}mm · 出血 ${activeIssue.bleed_mm}mm · 书脊 ${activeIssue.spine_width_mm}mm`
              : "pikepdf 原生内容流原色回填 {{PAGE}} · 跨页智能切片 · Ghostscript 150 DPI 电子阅读版"}
          </span>
        </div>
        <Button variant="outline" size="sm" className="h-8 shrink-0" asChild>
          <Link to="/flatplan">返回总控台</Link>
        </Button>
      </div>

      {dashboardQuery.isLoading ? (
        <div className="flex-1 flex items-center justify-center p-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin mr-2" /> 正在加载拼版与成刊工坊...
        </div>
      ) : dashboardQuery.isError ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 gap-3 text-sm text-destructive">
          <div>加载刊期合刊状态失败：{extractErrorMessage(dashboardQuery.error)}</div>
          <Button size="sm" variant="outline" onClick={() => dashboardQuery.refetch()}>
            重新加载
          </Button>
        </div>
      ) : (
        activeIssue &&
        (isMobile ? (
          <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
            {leftPaneContent}
            {rightPaneContent}
          </div>
        ) : (
          <ResizablePanelGroup
            storageId="sophora-assembly-split"
            orientation="horizontal"
            className="flex-1 min-h-0"
          >
            {/* Left Pane (default 38%, draggable): Pre-Assembly Health Checklist & Export Controls */}
            <ResizablePanel
              id="assembly-left"
              defaultSize="38%"
              minSize="26%"
              maxSize="55%"
              className="overflow-y-auto p-5 space-y-4 bg-card/30"
            >
              {leftPaneContent}
            </ResizablePanel>

            <ResizableHandle />

            {/* Right Pane (default 62%, draggable): Auto TOC Reference + Dual-Track Archive Downloads */}
            <ResizablePanel
              id="assembly-right"
              defaultSize="62%"
              minSize="42%"
              className="overflow-y-auto p-5 space-y-5"
            >
              {rightPaneContent}
            </ResizablePanel>
          </ResizablePanelGroup>
        ))
      )}
    </div>
  );
}
