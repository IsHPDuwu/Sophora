import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FileUp,
  History,
  RefreshCw,
  Save,
  Settings2,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, uploadToPresignedUrl, type Schemas } from "@/lib/api";
import {
  cn,
  formatDateTime,
  formatSlotPageRange,
  getSlotPipelineStage,
  getSpreadModeBadge,
  openSafeUrl,
  parseNumberInput,
  SLOT_TYPE_LABELS,
} from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";

type SlotItem = Schemas["SlotResponse"];

interface SlotWorkDrawerProps {
  slot: SlotItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: Schemas["MemberResponse"][];
  submissions: Schemas["SubmissionResponse"][];
  profiles: Schemas["PreflightProfileResponse"][];
  initialTab?: "config" | "delivery" | "history";
}

export function SlotWorkDrawer({
  slot,
  open,
  onOpenChange,
  members,
  submissions,
  profiles,
  initialTab = "delivery",
}: SlotWorkDrawerProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const activeIssueId = useAppStore((s) => s.activeIssueId);
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const canUpload = roles.has("chief_editor") || roles.has("designer");

  const [tab, setTab] = useState<"config" | "delivery" | "history">(initialTab);
  const [sectionName, setSectionName] = useState("");
  const [coverPos, setCoverPos] = useState<"C1" | "C2" | "C3" | "C4" | "FULL_SPREAD">("FULL_SPREAD");
  const [structureMode, setStructureMode] = useState<"standard" | "p1_blank_p2_cond_cover">("standard");
  const [expectedPages, setExpectedPages] = useState("2");
  const [suppressPg, setSuppressPg] = useState(false);
  const [includeToc, setIncludeToc] = useState(true);
  const [submissionId, setSubmissionId] = useState("");
  const [designerId, setDesignerId] = useState("");
  const [profileId, setProfileId] = useState("");

  // Delivery upload state
  const [dragActive, setDragActive] = useState(false);
  const [sourceType, setSourceType] = useState<"pdf" | "indd_archive">("pdf");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  const prevStatusRef = useRef<string | undefined>(slot?.status);

  useEffect(() => {
    if (open && slot) {
      setSectionName(slot.section_name);
      setCoverPos((slot.cover_position as typeof coverPos) || "FULL_SPREAD");
      setStructureMode(
        slot.delivery_structure_mode === "p1_blank_p2_cond_cover"
          ? "p1_blank_p2_cond_cover"
          : "standard"
      );
      setExpectedPages(String(slot.expected_pages));
      setSuppressPg(slot.suppress_page_number);
      setIncludeToc(slot.include_in_toc);
      setSubmissionId(slot.submission_id ?? "");
      setDesignerId(slot.designer_id ?? "");
      setProfileId(slot.preflight_profile_id ?? "");
      setSelectedFile(null);
      setTab(initialTab);
    }
  }, [slot?.id, open, initialTab]);

  // Refresh deliveries immediately when preflight completes and slot exits preflight_running
  useEffect(() => {
    if (
      prevStatusRef.current === "preflight_running" &&
      slot?.status &&
      slot.status !== "preflight_running"
    ) {
      queryClient.invalidateQueries({ queryKey: ["slot-deliveries", slot.id] });
    }
    prevStatusRef.current = slot?.status;
  }, [slot?.id, slot?.status, queryClient]);

  const deliveriesQuery = useQuery({
    queryKey: ["slot-deliveries", slot?.id],
    enabled: Boolean(open && slot?.id),
    refetchInterval: slot?.status === "preflight_running" ? 2000 : false,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/slots/{slot_id}/deliveries", {
        params: { path: { slot_id: slot!.id } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const invalidateSlotQueries = () => {
    queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issues"] });
    if (slot?.id) {
      queryClient.invalidateQueries({ queryKey: ["slot-deliveries", slot.id] });
    }
  };

  const saveConfigMutation = useMutation({
    mutationFn: async () => {
      if (!slot) return;
      const { data, error } = await apiClient.PATCH("/api/v1/slots/{slot_id}", {
        params: { path: { slot_id: slot.id } },
        body: {
          section_name: sectionName.trim(),
          cover_position: slot.slot_type === "cover" ? coverPos : null,
          delivery_structure_mode: slot.slot_type === "article" ? structureMode : "standard",
          expected_pages: parseNumberInput(expectedPages, 1, { min: 1, max: 200, integer: true }),
          suppress_page_number: slot.slot_type === "cover" ? true : suppressPg,
          include_in_toc: slot.slot_type === "article" ? includeToc : false,
          submission_id: submissionId || null,
          designer_id: designerId || null,
          preflight_profile_id: profileId || null,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("坑位配置已保存并自动更新页码");
      invalidateSlotQueries();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteSlotMutation = useMutation({
    mutationFn: async () => {
      if (!slot) return;
      const { error } = await apiClient.DELETE("/api/v1/slots/{slot_id}", {
        params: { path: { slot_id: slot.id } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已删除该坑位并重算页码");
      onOpenChange(false);
      invalidateSlotQueries();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const uploadDeliveryMutation = useMutation({
    mutationFn: async (fileToUpload: File) => {
      if (!slot) throw new Error("未选择坑位");
      const inferredType: "pdf" | "indd_archive" = fileToUpload.name.toLowerCase().endsWith(".pdf")
        ? "pdf"
        : sourceType;
      const contentType =
        inferredType === "pdf" ? "application/pdf" : fileToUpload.type || "application/zip";
      const initResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/init", {
        params: { path: { slot_id: slot.id } },
        body: {
          filename: fileToUpload.name,
          source_type: inferredType,
          content_type: contentType,
        },
      });
      if (initResp.error || !initResp.data) {
        throw new Error(extractErrorMessage(initResp.error, "获取直传签名失败"));
      }
      await uploadToPresignedUrl(initResp.data.upload_url, fileToUpload, contentType);
      const compResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/complete", {
        params: { path: { slot_id: slot.id } },
        body: {
          version_num: initResp.data.version_num,
          source_type: inferredType,
          source_file_key: initResp.data.file_key,
        },
      });
      if (compResp.error || !compResp.data) {
        throw new Error(extractErrorMessage(compResp.error, "触发沙箱体检失败"));
      }
      return compResp.data;
    },
    onSuccess: (d) => {
      toast.success(`v${d.version_num} 已直传并进入无网 Docker 沙箱体检`);
      setSelectedFile(null);
      invalidateSlotQueries();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const approveMutation = useMutation({
    mutationFn: async (force: boolean) => {
      if (!slot) return;
      const { data, error } = await apiClient.POST("/api/v1/slots/{slot_id}/approve", {
        params: { path: { slot_id: slot.id }, query: { force } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已签发「可合刊」并永久归档源包");
      invalidateSlotQueries();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const rerunPreflightMutation = useMutation({
    mutationFn: async (deliveryId: string) => {
      const { error } = await apiClient.POST("/api/v1/deliveries/{delivery_id}/rerun-preflight", {
        params: { path: { delivery_id: deliveryId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已重新提交沙箱体检");
      invalidateSlotQueries();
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
    if (!openSafeUrl(data.download_url)) {
      toast.error("素材包下载链接无效");
    }
  };

  if (!slot) return null;

  const stage = getSlotPipelineStage(slot);
  const spreadBadge = getSpreadModeBadge(slot);
  const deliveries = deliveriesQuery.data ?? [];
  const latest = deliveries[0] ?? slot.latest_delivery ?? null;
  const findings = (latest?.preflight_report ?? []) as Array<{
    rule_code?: string;
    rule_name?: string;
    level?: string;
    page?: number | null;
    location?: string;
    message?: string;
    suggestion?: string;
  }>;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={cn(
                "text-xs",
                slot.slot_type === "cover" || !slot.computed_start_page
                  ? "tabular-nums"
                  : "font-mono"
              )}
            >
              {formatSlotPageRange(slot)} · {slot.effective_pages ?? slot.expected_pages}P
            </Badge>
            <Badge variant="secondary" className="text-xs">
              {SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type}
            </Badge>
            {spreadBadge && (
              <span
                title={spreadBadge.title}
                className={cn(
                  "inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium leading-none",
                  spreadBadge.className
                )}
              >
                {spreadBadge.label}
              </span>
            )}
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
                stage.badgeClass
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", stage.dotClass)} />
              {stage.label}
            </span>
          </div>
          <SheetTitle className="pt-1">{slot.section_name}</SheetTitle>
          <SheetDescription className="flex flex-wrap items-center justify-between gap-2">
            <span className="truncate">
              {slot.submission_title
                ? `绑定文稿：《${slot.submission_title}》`
                : "尚未绑定上游文稿"}
            </span>
            <Button
              size="sm"
              className="h-8 text-xs shrink-0"
              onClick={() => navigate(`/studio?slotId=${slot.id}`)}
            >
              进入排版与看样校对台 <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
          </SheetDescription>
        </SheetHeader>

        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as typeof tab)}
          className="flex-1 flex flex-col min-h-0"
        >
          <div className="px-5 pt-3 pb-2 border-b border-border shrink-0">
            <TabsList className="w-full grid grid-cols-3">
              <TabsTrigger value="delivery">
                <FileUp className="h-3.5 w-3.5 mr-1" /> 交稿与体检
              </TabsTrigger>
              <TabsTrigger value="config">
                <Settings2 className="h-3.5 w-3.5 mr-1" /> 坑位与派单
              </TabsTrigger>
              <TabsTrigger value="history">
                <History className="h-3.5 w-3.5 mr-1" /> 版本历史 ({deliveries.length})
              </TabsTrigger>
            </TabsList>
          </div>

          {/* Tab 2: Delivery Upload & Preflight Findings */}
          <TabsContent value="delivery" className="flex-1 overflow-y-auto p-5 space-y-4 mt-0">
            {slot.submission_id && slot.submission_has_bundle && (
              <div className="rounded-xl border border-primary/25 bg-accent/40 p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-primary">上游文稿已终审锁定</div>
                  <div className="text-xs text-muted-foreground truncate">
                    可一键下载含纯净正文、高清原图与图注的《排版素材包》
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0 h-8 text-xs"
                  onClick={() => handleDownloadBundle(slot.submission_id!)}
                >
                  <Download className="h-3.5 w-3.5" /> 下载素材包
                </Button>
              </div>
            )}

            {canUpload && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label className="mb-0">拖拽或选择上传新版本版面</Label>
                  <select
                    value={sourceType}
                    onChange={(e) => setSourceType(e.target.value as "pdf" | "indd_archive")}
                    className="h-8 rounded border border-input bg-background px-2 text-xs"
                  >
                    <option value="pdf">标准印刷 PDF（立即沙箱体检）</option>
                    <option value="indd_archive">.indd 打包文件（Windows 节点导出）</option>
                  </select>
                </div>
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragActive(false);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f) setSelectedFile(f);
                  }}
                  className={cn(
                    "flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 text-center transition-colors cursor-pointer",
                    dragActive
                      ? "border-primary bg-primary/10"
                      : "border-border hover:border-primary/50 hover:bg-secondary/30"
                  )}
                >
                  <FileUp className="h-6 w-6 text-primary/70 mb-1.5" />
                  <div className="text-sm font-medium">
                    {selectedFile ? selectedFile.name : "点击选择或将 PDF / .indd.zip 拖放至此"}
                  </div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    HTTPS Presigned 直传 MinIO · 落地自动运行 PyMuPDF 与 Docker 沙箱体检
                  </div>
                  <input
                    type="file"
                    className="hidden"
                    accept={sourceType === "pdf" ? ".pdf,application/pdf" : ".zip,.indd"}
                    onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                  />
                </label>
                {selectedFile && (
                  <Button
                    className="w-full"
                    disabled={uploadDeliveryMutation.isPending}
                    onClick={() => uploadDeliveryMutation.mutate(selectedFile)}
                  >
                    {uploadDeliveryMutation.isPending
                      ? "正在直传 MinIO 并提交沙箱..."
                      : `上传并提交沙箱体检（${selectedFile.name}）`}
                  </Button>
                )}
              </div>
            )}

            {/* Latest Preflight Report */}
            <div className="space-y-2.5 pt-2 border-t border-border">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">
                  {latest ? `v${latest.version_num} 沙箱体检结果` : "尚未上传交付版本"}
                </span>
                <div className="flex items-center gap-1.5">
                  {latest && canUpload && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 text-xs"
                      onClick={() => rerunPreflightMutation.mutate(latest.id)}
                    >
                      <RefreshCw className="h-3.5 w-3.5" /> 重跑体检
                    </Button>
                  )}
                  {isChief && latest && slot.status !== "approved" && (
                    <Button
                      size="sm"
                      className="h-8 text-xs"
                      onClick={() => {
                        const force = !latest.preflight_passed;
                        if (
                          force &&
                          !window.confirm(
                            "该版本尚未通过沙箱印前体检，确认以主编特权强制签发「可合刊」吗？"
                          )
                        ) {
                          return;
                        }
                        approveMutation.mutate(force);
                      }}
                      disabled={approveMutation.isPending}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> 签发可合刊
                    </Button>
                  )}
                </div>
              </div>

              {slot.status === "preflight_running" ? (
                <div className="rounded-xl border border-sky-200 bg-sky-50/70 dark:border-sky-900 dark:bg-sky-950/30 p-4 text-sm text-sky-800 dark:text-sky-300">
                  正在无网隔离 Docker 沙箱中提取几何坐标并执行规则脚本，稍候自动刷新...
                </div>
              ) : !latest ? (
                <div className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  上传 PDF 后将在此实时展示出血、CMYK/DPI、字体嵌入与防跨图跳读体检结果。
                </div>
              ) : findings.length === 0 ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 dark:border-emerald-900 dark:bg-emerald-950/30 p-3.5 text-sm text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="h-4 w-4 shrink-0" /> 沙箱印前体检全部通过（0 条告警）
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    onClick={() => navigate(`/studio?slotId=${slot.id}`)}
                  >
                    去二校看样
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  {findings.map((f, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() =>
                        navigate(`/studio?slotId=${slot.id}&page=${f.page ?? 1}&finding=${idx}`)
                      }
                      className={cn(
                        "w-full text-left rounded-xl border p-3.5 text-sm space-y-1 transition-colors cursor-pointer",
                        f.level === "ERROR"
                          ? "border-red-200 bg-red-50/70 hover:bg-red-50 dark:border-red-900/60 dark:bg-red-950/25"
                          : "border-amber-200 bg-amber-50/70 hover:bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/25"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant={f.level === "ERROR" ? "destructive" : "warning"}>
                          <AlertTriangle className="h-3.5 w-3.5 mr-1" />
                          {f.level}
                        </Badge>
                        <span className="tabular-nums text-xs text-muted-foreground">
                          {f.location || (f.page ? `第 ${f.page} 页` : "")} · 点击定位 ↗
                        </span>
                      </div>
                      <div className="font-medium leading-snug">{f.message}</div>
                      {f.suggestion && (
                        <div className="text-xs text-muted-foreground">建议：{f.suggestion}</div>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </TabsContent>

          {/* Tab 1: Slot & Assignment Configuration */}
          <TabsContent value="config" className="flex-1 overflow-y-auto p-5 mt-0">
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                saveConfigMutation.mutate();
              }}
            >
              <div>
                <Label>栏目 / 坑位名称 *</Label>
                <Input
                  required
                  disabled={!isChief}
                  value={sectionName}
                  onChange={(e) => setSectionName(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                {slot.slot_type === "cover" ? (
                  <div>
                    <Label>外封位置</Label>
                    <select
                      disabled={!isChief}
                      value={coverPos}
                      onChange={(e) => setCoverPos(e.target.value as typeof coverPos)}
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
                      {slot.slot_type === "article" && structureMode === "p1_blank_p2_cond_cover"
                        ? "正文基础页数（P3 起）"
                        : "预计占页数"}
                    </Label>
                    <Input
                      type="number"
                      min={1}
                      max={200}
                      disabled={!isChief}
                      value={expectedPages}
                      onChange={(e) => setExpectedPages(e.target.value)}
                    />
                  </div>
                )}

                <div>
                  <Label>预检规则方案包</Label>
                  <select
                    disabled={!isChief}
                    value={profileId}
                    onChange={(e) => setProfileId(e.target.value)}
                    className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                  >
                    <option value="">默认官方预置规则</option>
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {slot.slot_type === "article" && (
                <div>
                  <Label>交稿结构规范</Label>
                  <select
                    disabled={!isChief}
                    value={structureMode}
                    onChange={(e) =>
                      setStructureMode(e.target.value as "standard" | "p1_blank_p2_cond_cover")
                    }
                    className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                  >
                    <option value="standard">标准直排</option>
                    <option value="p1_blank_p2_cond_cover">
                      含 P1 留空与 P2 条件封面跨页（合刊按奇偶自动切片）
                    </option>
                  </select>
                  {structureMode === "p1_blank_p2_cond_cover" && (
                    <p className="text-xs text-muted-foreground mt-1">
                      需上传 {Number(expectedPages || 1) + 2}P 单份 PDF（P1 留空 + P2 左页过渡封面 + P3 起 {expectedPages}P 正文）；拖拽调序时将自动切换「含 P2 封面 +1P / 跳过 P2 直入正文」。
                    </p>
                  )}
                </div>
              )}

              {slot.slot_type === "article" && (
                <div>
                  <Label>绑定上游投稿文稿</Label>
                  <select
                    disabled={!isChief}
                    value={submissionId}
                    onChange={(e) => setSubmissionId(e.target.value)}
                    className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                  >
                    <option value="">暂不绑定</option>
                    {submissions.map((s) => (
                      <option key={s.id} value={s.id}>
                        [{s.status === "text_locked" ? "已定稿" : s.status}] {s.title} — {s.author_name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <Label>指派负责美编</Label>
                <select
                  disabled={!isChief}
                  value={designerId}
                  onChange={(e) => setDesignerId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">未指派</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.display_name} (@{m.username})
                    </option>
                  ))}
                </select>
              </div>

              {slot.slot_type !== "cover" && (
                <div className="space-y-2 pt-1 text-sm">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!isChief}
                      checked={suppressPg}
                      onChange={(e) => setSuppressPg(e.target.checked)}
                    />
                    合刊时从内容流移除母版 {"{{PAGE}}"} 占位符不印页码（占页不印码，适用于扉页 / 版权页）
                  </label>
                  {slot.slot_type === "article" && (
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!isChief}
                        checked={includeToc}
                        onChange={(e) => setIncludeToc(e.target.checked)}
                      />
                      自动收录进全刊目录树
                    </label>
                  )}
                </div>
              )}

              {isChief && (
                <div className="flex items-center justify-between pt-4 border-t border-border">
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    onClick={() => {
                      if (
                        window.confirm(
                          `确定删除坑位「${slot.section_name}」及其全部交付版本和批注吗？此操作不可撤销。`
                        )
                      ) {
                        deleteSlotMutation.mutate();
                      }
                    }}
                    disabled={deleteSlotMutation.isPending}
                  >
                    <Trash2 className="h-4 w-4" /> 删除此坑位
                  </Button>
                  <Button type="submit" disabled={saveConfigMutation.isPending}>
                    <Save className="h-4 w-4" /> 保存配置
                  </Button>
                </div>
              )}
            </form>
          </TabsContent>

          {/* Tab 3: Version History */}
          <TabsContent value="history" className="flex-1 overflow-y-auto p-5 space-y-3 mt-0">
            <Button className="w-full" onClick={() => navigate(`/studio?slotId=${slot.id}`)}>
              进入排版与看样校对台（支持新旧版本叠图对比）
              <ArrowUpRight className="h-4 w-4" />
            </Button>
            {deliveries.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted-foreground">
                暂无交付版本记录
              </div>
            ) : (
              deliveries.map((d) => {
                const errs = (d.preflight_report ?? []).filter((f) => f.level === "ERROR").length;
                const warns = (d.preflight_report ?? []).filter((f) => f.level === "WARNING").length;
                return (
                  <div
                    key={d.id}
                    className="rounded-xl border border-border p-3.5 bg-background/50 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-base">v{d.version_num}</span>
                        <Badge variant={d.preflight_passed ? "success" : "destructive"}>
                          {d.preflight_passed ? "体检通过" : `拦截 ${errs} ERR`}
                        </Badge>
                        {warns > 0 && <Badge variant="warning">{warns} WARN</Badge>}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(d.created_at)}
                      </span>
                    </div>
                    <div className="text-sm text-muted-foreground flex flex-wrap items-center justify-between gap-1">
                      <span>上传：{d.uploader_name || "美编"}</span>
                      <span className="tabular-nums text-xs">
                        批注：待改 {d.open_annotations_count} · 已改 {d.fixed_annotations_count} ·
                        核验 {d.verified_annotations_count}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
