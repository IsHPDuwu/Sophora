import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Eye,
  FileUp,
  Layers,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, uploadToPresignedUrl, type Schemas } from "@/lib/api";
import { cn, SLOT_STATUS_META, SLOT_TYPE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type SlotType = "cover" | "front_matter" | "toc" | "article";
type CoverPos = "C1" | "C2" | "C3" | "C4" | "FULL_SPREAD";

export function IssuesPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { activePublicationId, activeIssueId, setActiveIssueId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const canUpload = roles.has("chief_editor") || roles.has("designer");

  // Create issue dialog
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueName, setIssueName] = useState("");
  const [issueCode, setIssueCode] = useState("");
  const [spineW, setSpineW] = useState("6.0");
  const [tocMode, setTocMode] = useState<"auto_render" | "indd_placeholder">("auto_render");

  // Create slot dialog
  const [slotOpen, setSlotOpen] = useState(false);
  const [slotType, setSlotType] = useState<SlotType>("article");
  const [coverPos, setCoverPos] = useState<CoverPos>("FULL_SPREAD");
  const [sectionName, setSectionName] = useState("");
  const [expectedPages, setExpectedPages] = useState("2");
  const [suppressPg, setSuppressPg] = useState(false);
  const [includeToc, setIncludeToc] = useState(true);
  const [submissionId, setSubmissionId] = useState("");
  const [designerId, setDesignerId] = useState("");
  const [profileId, setProfileId] = useState("");

  // Upload delivery dialog
  const [uploadSlot, setUploadSlot] = useState<Schemas["SlotResponse"] | null>(null);
  const [deliveryFile, setDeliveryFile] = useState<File | null>(null);
  const [deliverySourceType, setDeliverySourceType] = useState<"pdf" | "indd_archive">("pdf");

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
    refetchInterval: (q) => {
      const hasRunning = (q.state.data ?? []).some((s) => s.status === "preflight_running");
      return hasRunning ? 2500 : false;
    },
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const membersQuery = useQuery({
    queryKey: ["pub-members", activePublicationId],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications/current/members");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const subsQuery = useQuery({
    queryKey: ["submissions", activePublicationId],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const profilesQuery = useQuery({
    queryKey: ["preflight-profiles", activePublicationId, "pdf"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/preflight/profiles", {
        params: { query: { target_type: "pdf" } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const createIssueMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/issues", {
        body: {
          name: issueName.trim(),
          issue_code: issueCode.trim(),
          spine_width_mm: Number(spineW) || 0,
          toc_mode: tocMode,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (created) => {
      toast.success(`已创建刊期「${created.name}」`);
      setActiveIssueId(created.id);
      setIssueOpen(false);
      setIssueName("");
      setIssueCode("");
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createSlotMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先选择刊期");
      const { data, error } = await apiClient.POST("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          section_name: sectionName.trim(),
          slot_type: slotType,
          cover_position: slotType === "cover" ? coverPos : null,
          expected_pages: Number(expectedPages) || 1,
          suppress_page_number: slotType === "cover" ? true : suppressPg,
          include_in_toc: slotType === "article" ? includeToc : false,
          submission_id: submissionId || null,
          designer_id: designerId || null,
          preflight_profile_id: profileId || null,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已添加坑位并自动重算全刊页码");
      setSlotOpen(false);
      setSectionName("");
      setSubmissionId("");
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const uploadDeliveryMutation = useMutation({
    mutationFn: async () => {
      if (!uploadSlot || !deliveryFile) throw new Error("请选择要上传的交付文件");
      const contentType =
        deliverySourceType === "pdf"
          ? "application/pdf"
          : deliveryFile.type || "application/zip";
      const initResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/init", {
        params: { path: { slot_id: uploadSlot.id } },
        body: {
          filename: deliveryFile.name,
          source_type: deliverySourceType,
          content_type: contentType,
        },
      });
      if (initResp.error || !initResp.data) {
        throw new Error(extractErrorMessage(initResp.error, "申请直传签名失败"));
      }
      await uploadToPresignedUrl(initResp.data.upload_url, deliveryFile, contentType);

      const compResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/complete", {
        params: { path: { slot_id: uploadSlot.id } },
        body: {
          version_num: initResp.data.version_num,
          source_type: deliverySourceType,
          source_file_key: initResp.data.file_key,
        },
      });
      if (compResp.error || !compResp.data) {
        throw new Error(extractErrorMessage(compResp.error, "触发沙箱体检失败"));
      }
      return compResp.data;
    },
    onSuccess: (d) => {
      toast.success(`v${d.version_num} 已上传并进入无网 Python 沙箱体检`);
      setUploadSlot(null);
      setDeliveryFile(null);
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const approveSlotMutation = useMutation({
    mutationFn: async ({ slotId, force }: { slotId: string; force: boolean }) => {
      const { data, error } = await apiClient.POST("/api/v1/slots/{slot_id}/approve", {
        params: { path: { slot_id: slotId }, query: { force } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已签发「可合刊」并归档至永久源包桶");
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const deleteSlotMutation = useMutation({
    mutationFn: async (slotId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/slots/{slot_id}", {
        params: { path: { slot_id: slotId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("坑位已删除，页码已重算");
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const applySlotTypeDefaults = (nextType: SlotType) => {
    setSlotType(nextType);
    if (nextType === "cover") {
      setExpectedPages("1");
      setSuppressPg(true);
      setIncludeToc(false);
      if (!sectionName) setSectionName("外封");
    } else if (nextType === "front_matter") {
      setExpectedPages("1");
      setSuppressPg(true);
      setIncludeToc(false);
      if (!sectionName) setSectionName("扉页 / 版权页");
    } else if (nextType === "toc") {
      setExpectedPages("2");
      setSuppressPg(true);
      setIncludeToc(false);
      if (!sectionName) setSectionName("总目录");
    } else {
      setExpectedPages("2");
      setSuppressPg(false);
      setIncludeToc(true);
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-bold">刊期大纲与四类印刷坑位</h1>
          <p className="text-xs text-muted-foreground mt-1">
            原生区分外封（含书脊宽幅）、前置功能页（占页不印码）、目录页（自动渲染/占位符回填）与正文栏目。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isChief && (
            <Button variant="outline" onClick={() => setIssueOpen(true)}>
              <Plus className="h-4 w-4" /> 新建刊期
            </Button>
          )}
          {isChief && activeIssue && (
            <Button onClick={() => setSlotOpen(true)}>
              <Plus className="h-4 w-4" /> 新增坑位
            </Button>
          )}
        </div>
      </div>

      {/* Issue Selector Bar */}
      {(issuesQuery.data ?? []).length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {(issuesQuery.data ?? []).map((iss) => (
            <button
              key={iss.id}
              type="button"
              onClick={() => setActiveIssueId(iss.id)}
              className={cn(
                "rounded-xl border px-4 py-2.5 text-left transition-all cursor-pointer",
                iss.id === activeIssueId
                  ? "border-primary bg-primary/8 shadow-xs"
                  : "border-border bg-card hover:bg-secondary/50"
              )}
            >
              <div className="flex items-center gap-2">
                <span className="font-editorial font-bold text-sm">{iss.name}</span>
                <Badge variant="outline" className="font-mono text-[10px]">
                  {iss.issue_code}
                </Badge>
              </div>
              <div className="text-[11px] text-muted-foreground font-mono mt-1">
                {iss.page_width_mm}×{iss.page_height_mm}mm · 出血 {iss.bleed_mm}mm · 书脊{" "}
                {iss.spine_width_mm}mm · 内芯 {iss.total_inner_pages}P · 过审{" "}
                {iss.approved_slot_count}/{iss.slot_count}
              </div>
            </button>
          ))}
        </div>
      ) : (
        <Card>
          <CardContent className="py-12 text-center space-y-3">
            <Layers className="h-8 w-8 mx-auto text-muted-foreground/60" />
            <div className="font-medium">尚未创建任何刊期</div>
            <p className="text-xs text-muted-foreground">
              请先新建一期刊物（如“2026 冬季刊 / VOL.12”），然后规划外封、前置页、目录与正文坑位。
            </p>
            {isChief && (
              <Button onClick={() => setIssueOpen(true)}>
                <Plus className="h-4 w-4" /> 创建首个刊期
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      {/* Slots Table */}
      {activeIssue && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle>
                {activeIssue.name}（{activeIssue.issue_code}）坑位清单
              </CardTitle>
              <CardDescription>
                目录模式：
                {activeIssue.toc_mode === "auto_render"
                  ? "全自动 WeasyPrint 渲染"
                  : "美编精排 + 占位符回填"}
                {" · "}点击“看样/批注”进入 PDF.js + Konva 校对台
              </CardDescription>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] })}
            >
              <RefreshCw className="h-3.5 w-3.5" /> 刷新状态
            </Button>
          </CardHeader>
          <CardContent className="p-0 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-y border-border bg-secondary/40 text-xs text-muted-foreground">
                  <th className="py-2.5 px-4 text-left font-medium">页序</th>
                  <th className="py-2.5 px-3 text-left font-medium">类型</th>
                  <th className="py-2.5 px-3 text-left font-medium">栏目 / 绑定稿件</th>
                  <th className="py-2.5 px-3 text-left font-medium">印码 / 目录</th>
                  <th className="py-2.5 px-3 text-left font-medium">美编 / 预检方案</th>
                  <th className="py-2.5 px-3 text-left font-medium">状态与体检</th>
                  <th className="py-2.5 px-4 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {(slotsQuery.data ?? []).map((slot) => {
                  const st = SLOT_STATUS_META[slot.status] ?? SLOT_STATUS_META.empty;
                  const pageRange =
                    slot.slot_type === "cover"
                      ? slot.cover_position || "外封"
                      : slot.computed_start_page
                        ? slot.expected_pages > 1
                          ? `P${slot.computed_start_page}–P${slot.computed_start_page + slot.expected_pages - 1}`
                          : `P${slot.computed_start_page}`
                        : "不计码";
                  return (
                    <tr key={slot.id} className="hover:bg-secondary/20 transition-colors">
                      <td className="py-3 px-4 font-mono font-semibold whitespace-nowrap">
                        {pageRange}
                        <span className="text-[11px] font-normal text-muted-foreground ml-1">
                          ({slot.expected_pages}P)
                        </span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <Badge variant="outline">
                          {SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type}
                        </Badge>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-medium">{slot.section_name}</div>
                        <div className="text-xs text-muted-foreground">
                          {slot.submission_title
                            ? `《${slot.submission_title}》· ${slot.submission_author ?? ""}`
                            : "未绑定文稿"}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-xs text-muted-foreground whitespace-nowrap">
                        <div>{slot.suppress_page_number ? "隐藏页码" : "注入 K100 页码"}</div>
                        <div>{slot.include_in_toc ? "进入总目录" : "不入目录"}</div>
                      </td>
                      <td className="py-3 px-3 text-xs">
                        <div>{slot.designer_name || "未分配美编"}</div>
                        <div className="text-muted-foreground">
                          {slot.preflight_profile_name || "默认官方规则"}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className={cn("h-2 w-2 rounded-full", st.dotClass)} />
                          <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", st.badgeClass)}>
                            {st.label}
                          </span>
                        </div>
                        {slot.latest_delivery && (
                          <div className="text-[11px] font-mono text-muted-foreground mt-1">
                            v{slot.latest_delivery.version_num} ·{" "}
                            <span className={slot.preflight_error_count > 0 ? "text-red-600 font-semibold" : ""}>
                              ERR:{slot.preflight_error_count}
                            </span>{" "}
                            · WARN:{slot.preflight_warning_count} · 待改批注:{slot.open_annotations_count}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap space-x-1.5">
                        {canUpload && (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setUploadSlot(slot);
                              setDeliveryFile(null);
                              setDeliverySourceType("pdf");
                            }}
                          >
                            <FileUp className="h-3.5 w-3.5" /> 交付
                          </Button>
                        )}
                        {slot.latest_delivery && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => navigate(`/viewer/${slot.id}`)}
                          >
                            <Eye className="h-3.5 w-3.5" /> 看样
                          </Button>
                        )}
                        {isChief && slot.latest_delivery && slot.status !== "approved" && (
                          <Button
                            size="sm"
                            onClick={() =>
                              approveSlotMutation.mutate({
                                slotId: slot.id,
                                force: !slot.latest_delivery?.preflight_passed,
                              })
                            }
                            title={
                              slot.latest_delivery.preflight_passed
                                ? "签发可合刊"
                                : "含告警，点击强制签发"
                            }
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" /> 签发
                          </Button>
                        )}
                        {isChief && (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-8 w-8 text-destructive"
                            onClick={() => deleteSlotMutation.mutate(slot.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {(slotsQuery.data ?? []).length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-muted-foreground text-sm">
                      当前刊期尚未添加坑位，请点击右上角“新增坑位”规划外封、扉页、目录与正文。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}

      {/* Create Issue Dialog */}
      <Dialog open={issueOpen} onOpenChange={setIssueOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>创建新刊期</DialogTitle>
            <DialogDescription>默认继承刊物净尺寸与出血参数，可独立设置本期书脊厚度与目录模式。</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createIssueMutation.mutate();
            }}
          >
            <div>
              <Label>刊期名称 *</Label>
              <Input
                required
                placeholder="例如：2026 冬季刊"
                value={issueName}
                onChange={(e) => setIssueName(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>刊号编码 *</Label>
                <Input
                  required
                  placeholder="例如：VOL.12"
                  value={issueCode}
                  onChange={(e) => setIssueCode(e.target.value)}
                />
              </div>
              <div>
                <Label>书脊厚度 (mm)</Label>
                <Input
                  type="number"
                  step="0.1"
                  value={spineW}
                  onChange={(e) => setSpineW(e.target.value)}
                />
              </div>
            </div>
            <div>
              <Label>目录生成模式</Label>
              <select
                value={tocMode}
                onChange={(e) => setTocMode(e.target.value as "auto_render" | "indd_placeholder")}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="auto_render">模式 A：全自动模板渲染（WeasyPrint K100）</option>
                <option value="indd_placeholder">模式 B：美编精排 + 占位符 {"{{P_ART_XX}}"} 自动回填</option>
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setIssueOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createIssueMutation.isPending}>
                创建刊期
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Slot Dialog */}
      <Dialog open={slotOpen} onOpenChange={setSlotOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新增印刷坑位</DialogTitle>
            <DialogDescription>四类专业坑位自动应用对应页码计数、水印抑制与目录收录规则。</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createSlotMutation.mutate();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>坑位类型 *</Label>
                <select
                  value={slotType}
                  onChange={(e) => applySlotTypeDefaults(e.target.value as SlotType)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="cover">外封坑位 (Cover)</option>
                  <option value="front_matter">前置功能页 (扉页/版权页)</option>
                  <option value="toc">目录坑位 (TOC)</option>
                  <option value="article">正文栏目 (Article)</option>
                </select>
              </div>
              {slotType === "cover" ? (
                <div>
                  <Label>外封位置</Label>
                  <select
                    value={coverPos}
                    onChange={(e) => setCoverPos(e.target.value as CoverPos)}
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
                  <Label>预计占页数 *</Label>
                  <Input
                    type="number"
                    min={1}
                    max={200}
                    required
                    value={expectedPages}
                    onChange={(e) => setExpectedPages(e.target.value)}
                  />
                </div>
              )}
            </div>

            <div>
              <Label>栏目 / 坑位名称 *</Label>
              <Input
                required
                placeholder="例如：卷首 / 扉页 / 总目录 / 风物志"
                value={sectionName}
                onChange={(e) => setSectionName(e.target.value)}
              />
            </div>

            {slotType === "article" && (
              <div>
                <Label>绑定上游文稿（推荐已终审定稿）</Label>
                <select
                  value={submissionId}
                  onChange={(e) => setSubmissionId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">暂不绑定</option>
                  {(subsQuery.data ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      [{s.status === "text_locked" ? "已定稿" : s.status}] {s.title} — {s.author_name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>指派美编</Label>
                <select
                  value={designerId}
                  onChange={(e) => setDesignerId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">未指定</option>
                  {(membersQuery.data ?? []).map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.display_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label>绑定预检方案</Label>
                <select
                  value={profileId}
                  onChange={(e) => setProfileId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">默认官方预置规则</option>
                  {(profilesQuery.data ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {slotType !== "cover" && (
              <div className="flex items-center gap-6 pt-1 text-xs">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={suppressPg}
                    onChange={(e) => setSuppressPg(e.target.checked)}
                  />
                  隐藏全局页码水印（占页不印码）
                </label>
                {slotType === "article" && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeToc}
                      onChange={(e) => setIncludeToc(e.target.checked)}
                    />
                    自动收录进全刊目录
                  </label>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setSlotOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createSlotMutation.isPending}>
                确认添加
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Upload Delivery Dialog */}
      <Dialog open={Boolean(uploadSlot)} onOpenChange={(o) => !o && setUploadSlot(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>上传版面交付物 · {uploadSlot?.section_name}</DialogTitle>
            <DialogDescription>
              通过 HTTPS 直传至 MinIO，上传完成后自动触发 PyMuPDF 几何提取与无网 Python 沙箱印前体检。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              uploadDeliveryMutation.mutate();
            }}
          >
            <div>
              <Label>交付文件类型</Label>
              <select
                value={deliverySourceType}
                onChange={(e) =>
                  setDeliverySourceType(e.target.value as "pdf" | "indd_archive")
                }
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="pdf">标准印刷 PDF（立即执行 Linux 沙箱体检）</option>
                <option value="indd_archive">
                  InDesign 打包文件 .indd / .zip（路由至 Windows InDesign 节点导出）
                </option>
              </select>
            </div>
            <div>
              <Label>选择文件 *</Label>
              <Input
                type="file"
                required
                accept={deliverySourceType === "pdf" ? ".pdf,application/pdf" : ".zip,.indd"}
                onChange={(e) => setDeliveryFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setUploadSlot(null)}>
                取消
              </Button>
              <Button type="submit" disabled={uploadDeliveryMutation.isPending || !deliveryFile}>
                {uploadDeliveryMutation.isPending ? "正在直传并体检..." : "上传并运行体检"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
