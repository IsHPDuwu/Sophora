import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FileUp,
  FolderArchive,
  Package,
  Paintbrush,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, uploadToPresignedUrl, type Schemas } from "@/lib/api";
import { cn, formatSlotPageRange, getSlotPipelineStage, SLOT_TYPE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";

type SlotItem = Schemas["SlotResponse"];

export function MyLayoutsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user, activeIssueId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [scope, setScope] = useState<"mine" | "all">("mine");
  const [uploadSlot, setUploadSlot] = useState<SlotItem | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [sourceType, setSourceType] = useState<"pdf" | "indd_archive">("pdf");
  const [checkedAnnIds, setCheckedAnnIds] = useState<string[]>([]);

  const slotsQuery = useQuery({
    queryKey: ["issue-slots", activeIssueId],
    enabled: Boolean(activeIssueId),
    refetchInterval: (q) =>
      (q.state.data ?? []).some((s) => s.status === "preflight_running") ? 2500 : 12000,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  // Load open annotations of the current delivery so designer can check off resolved items during re-upload
  const openAnnotationsQuery = useQuery({
    queryKey: ["delivery-annotations", uploadSlot?.current_delivery_id],
    enabled: Boolean(uploadSlot?.current_delivery_id),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/deliveries/{delivery_id}/annotations", {
        params: { path: { delivery_id: uploadSlot!.current_delivery_id! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data.filter((a) => a.status === "open");
    },
  });

  const uploadMutation = useMutation({
    mutationFn: async () => {
      if (!uploadSlot || !uploadFile) throw new Error("请先选择要交付的文件");
      const contentType =
        sourceType === "pdf" ? "application/pdf" : uploadFile.type || "application/zip";
      const initResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/init", {
        params: { path: { slot_id: uploadSlot.id } },
        body: {
          filename: uploadFile.name,
          source_type: sourceType,
          content_type: contentType,
        },
      });
      if (initResp.error || !initResp.data) {
        throw new Error(extractErrorMessage(initResp.error, "申请直传签名失败"));
      }
      await uploadToPresignedUrl(initResp.data.upload_url, uploadFile, contentType);
      const compResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/complete", {
        params: { path: { slot_id: uploadSlot.id } },
        body: {
          version_num: initResp.data.version_num,
          source_type: sourceType,
          source_file_key: initResp.data.file_key,
        },
      });
      if (compResp.error || !compResp.data) {
        throw new Error(extractErrorMessage(compResp.error, "触发沙箱体检失败"));
      }

      // Mark checked annotations on previous delivery as Fixed
      if (checkedAnnIds.length > 0) {
        await Promise.allSettled(
          checkedAnnIds.map((annId) =>
            apiClient.PATCH("/api/v1/annotations/{annotation_id}", {
              params: { path: { annotation_id: annId } },
              body: { status: "fixed" },
            })
          )
        );
      }
      return compResp.data;
    },
    onSuccess: (d) => {
      toast.success(
        `v${d.version_num} 已上传并进入无网沙箱体检` +
          (checkedAnnIds.length > 0 ? `，已同步标为已修改 ${checkedAnnIds.length} 条批注` : "")
      );
      setUploadSlot(null);
      setUploadFile(null);
      setCheckedAnnIds([]);
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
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

  const allSlots = slotsQuery.data ?? [];
  const mySlots = allSlots.filter((s) => s.designer_id === user?.id);
  const displayedSlots = scope === "mine" ? mySlots : allSlots.filter((s) => s.status !== "approved");

  return (
    <div className="flex flex-col h-full">
      {/* Top 48px Toolbar */}
      <div className="h-12 shrink-0 border-b border-border bg-card/60 px-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Paintbrush className="h-4 w-4 text-primary" />
          <span className="font-editorial font-bold text-sm">我的排版坑位</span>
          <div className="inline-flex rounded-lg border border-border bg-secondary/60 p-0.5 ml-2">
            <button
              type="button"
              onClick={() => setScope("mine")}
              className={cn(
                "rounded-md px-2.5 py-0.5 text-xs font-medium cursor-pointer",
                scope === "mine"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              指派给我 ({mySlots.length})
            </button>
            <button
              type="button"
              onClick={() => setScope("all")}
              className={cn(
                "rounded-md px-2.5 py-0.5 text-xs font-medium cursor-pointer",
                scope === "all"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              全刊待排 ({allSlots.filter((s) => s.status !== "approved").length})
            </button>
          </div>
        </div>
        <Button size="sm" variant="outline" className="h-8" asChild>
          <Link to="/assets">
            <FolderArchive className="h-3.5 w-3.5" /> 下载官方母版与授权字体
          </Link>
        </Button>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-5">
        {!activeIssueId ? (
          <div className="max-w-md mx-auto mt-12 rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
            <Paintbrush className="h-8 w-8 mx-auto text-muted-foreground/50" />
            <div className="font-editorial font-bold text-lg">尚未选择刊期</div>
            <p className="text-xs text-muted-foreground">
              请从顶部面包屑栏选择或新建一个刊期，即可查看指派给您的排版任务。
            </p>
          </div>
        ) : displayedSlots.length === 0 ? (
          <div className="max-w-lg mx-auto mt-12 rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
            <CheckCircle2 className="h-9 w-9 mx-auto text-primary/70" />
            <div className="font-editorial font-bold text-lg">
              {scope === "mine" ? "当前没有指派给您的排版坑位" : "本期全部坑位已过审"}
            </div>
            <p className="text-xs text-muted-foreground">
              您可以切换到「全刊待排」查看其他版面进度，或前往公共资产库预先下载官方母版与字体包。
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              {scope === "mine" && allSlots.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setScope("all")}>
                  查看全刊待排坑位
                </Button>
              )}
              <Button size="sm" asChild>
                <Link to="/flatplan">前往电子落版总控台</Link>
              </Button>
            </div>
          </div>
        ) : (
          <div className="max-w-6xl mx-auto grid md:grid-cols-2 gap-4">
            {displayedSlots.map((slot) => {
              const stage = getSlotPipelineStage(slot);
              const thumbs = (slot.latest_delivery?.thumbnails_meta ?? []) as Array<{
                url?: string;
              }>;
              return (
                <Card key={slot.id} className="overflow-hidden flex flex-col">
                  {/* Card Header */}
                  <div className="px-4 py-3 border-b border-border bg-secondary/35 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant="outline" className="font-mono text-[11px] shrink-0">
                        {formatSlotPageRange(slot)} · {slot.expected_pages}P
                      </Badge>
                      <span className="font-semibold text-sm truncate">{slot.section_name}</span>
                      <span className="text-[11px] text-muted-foreground shrink-0">
                        ({SLOT_TYPE_LABELS[slot.slot_type]})
                      </span>
                    </div>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0",
                        stage.badgeClass
                      )}
                    >
                      <span className={cn("h-1.5 w-1.5 rounded-full", stage.dotClass)} />
                      {stage.label}
                    </span>
                  </div>

                  <CardContent className="p-4 flex-1 flex flex-col justify-between gap-4">
                    {/* Bound Manuscript & Preview */}
                    <div className="flex gap-3">
                      <div className="w-20 h-28 rounded-lg border border-border bg-muted/50 overflow-hidden shrink-0 flex items-center justify-center">
                        {thumbs[0]?.url ? (
                          <img
                            src={thumbs[0].url}
                            alt={slot.section_name}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span className="text-[10px] text-muted-foreground text-center px-1">
                            尚未出样
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="text-sm font-medium truncate">
                          {slot.submission_title ? `《${slot.submission_title}》` : "未绑定上游文稿"}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {slot.submission_author ? `作者：${slot.submission_author}` : "通用功能版面"}
                          {slot.submission_word_count != null
                            ? ` · ${slot.submission_word_count.toLocaleString()}字`
                            : ""}
                        </div>
                        <div className="text-[11px] font-mono text-muted-foreground">
                          {slot.latest_delivery
                            ? `最新交付：v${slot.latest_delivery.version_num} · ERR:${slot.preflight_error_count} · WARN:${slot.preflight_warning_count}`
                            : "等待首次上传交付"}
                        </div>
                        {slot.preflight_profile_name && (
                          <div className="text-[11px] text-muted-foreground">
                            预检方案：{slot.preflight_profile_name}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Step 3 Live Feedback Bar */}
                    {(slot.preflight_error_count > 0 || slot.open_annotations_count > 0) && (
                      <button
                        type="button"
                        onClick={() => navigate(`/viewer/${slot.id}`)}
                        className={cn(
                          "w-full rounded-lg border px-3 py-2 text-xs flex items-center justify-between transition-colors cursor-pointer",
                          slot.preflight_error_count > 0
                            ? "border-red-200 bg-red-50/70 text-red-800 hover:bg-red-50 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
                            : "border-amber-200 bg-amber-50/70 text-amber-800 hover:bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300"
                        )}
                      >
                        <span className="flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          {slot.preflight_error_count > 0
                            ? `沙箱体检发现 ${slot.preflight_error_count} 条阻断报错，点击看样定位红框`
                            : `校对提出 ${slot.open_annotations_count} 条待改批注，点击看样核对`}
                        </span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                      </button>
                    )}

                    {/* 3-Step Action Row */}
                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-border/70">
                      {slot.submission_id && slot.submission_has_bundle ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-xs h-8"
                          onClick={() => handleDownloadBundle(slot.submission_id!)}
                        >
                          <Package className="h-3.5 w-3.5 text-primary" /> 素材包
                        </Button>
                      ) : slot.submission_id ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-xs h-8"
                          onClick={() => navigate(`/submissions?submissionId=${slot.submission_id}`)}
                        >
                          <Download className="h-3.5 w-3.5" /> 看文稿
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" className="text-xs h-8" disabled>
                          无素材包
                        </Button>
                      )}

                      <Button
                        size="sm"
                        className="text-xs h-8"
                        disabled={!isChief && slot.designer_id !== user?.id && !roles.has("designer")}
                        onClick={() => {
                          setUploadSlot(slot);
                          setUploadFile(null);
                          setCheckedAnnIds([]);
                          setSourceType("pdf");
                        }}
                      >
                        <FileUp className="h-3.5 w-3.5" /> 上传版面
                      </Button>

                      <Button
                        size="sm"
                        variant="secondary"
                        className="text-xs h-8"
                        disabled={!slot.latest_delivery}
                        onClick={() => navigate(`/viewer/${slot.id}`)}
                      >
                        看样定位 <ArrowUpRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {/* Upload New Version Dialog with Open Annotations Resolution Checklist */}
      <Dialog open={Boolean(uploadSlot)} onOpenChange={(o) => !o && setUploadSlot(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>上传 / 更新版面 · {uploadSlot?.section_name}</DialogTitle>
            <DialogDescription>
              直传至 MinIO 并自动触发无网沙箱印前体检；若本次已修复校对批注，可同步勾选销项。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              uploadMutation.mutate();
            }}
          >
            <div>
              <Label>交付格式</Label>
              <select
                value={sourceType}
                onChange={(e) => setSourceType(e.target.value as "pdf" | "indd_archive")}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="pdf">标准印刷 PDF（立即执行 Linux 沙箱体检）</option>
                <option value="indd_archive">.indd 打包文件（路由至 Windows InDesign 节点）</option>
              </select>
            </div>
            <div>
              <Label>选择文件 *</Label>
              <Input
                type="file"
                required
                accept={sourceType === "pdf" ? ".pdf,application/pdf" : ".zip,.indd"}
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
              />
            </div>

            {(openAnnotationsQuery.data ?? []).length > 0 && (
              <div className="space-y-2 rounded-xl border border-border bg-secondary/30 p-3">
                <div className="text-xs font-semibold">
                  勾选本次新版本已解决的校对批注（自动标为 Fixed）
                </div>
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {(openAnnotationsQuery.data ?? []).map((ann) => (
                    <label
                      key={ann.id}
                      className="flex items-start gap-2 text-xs cursor-pointer rounded p-1.5 hover:bg-card"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={checkedAnnIds.includes(ann.id)}
                        onChange={(e) =>
                          setCheckedAnnIds((prev) =>
                            e.target.checked
                              ? [...prev, ann.id]
                              : prev.filter((id) => id !== ann.id)
                          )
                        }
                      />
                      <span>
                        <strong className="font-mono mr-1">P{ann.page_number}</strong>
                        {ann.comment}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setUploadSlot(null)}>
                取消
              </Button>
              <Button type="submit" disabled={!uploadFile || uploadMutation.isPending}>
                {uploadMutation.isPending ? "正在直传并体检..." : "提交交付物"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
