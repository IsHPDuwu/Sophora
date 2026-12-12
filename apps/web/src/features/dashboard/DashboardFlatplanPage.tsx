import { useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  rectSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Eye,
  FileCheck2,
  GripVertical,
  Layers,
  MessageSquareWarning,
  Printer,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, type Schemas } from "@/lib/api";
import { cn, ROLE_LABELS, SLOT_STATUS_META, SLOT_TYPE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

type SlotItem = Schemas["SlotResponse"];

function SortableFlatplanCard({
  slot,
  canDrag,
  onOpenViewer,
}: {
  slot: SlotItem;
  canDrag: boolean;
  onOpenViewer: (slotId: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: slot.id,
    disabled: !canDrag,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const st = SLOT_STATUS_META[slot.status] ?? SLOT_STATUS_META.empty;
  const thumbs = (slot.latest_delivery?.thumbnails_meta ?? []) as Array<{
    page?: number;
    url?: string;
  }>;
  const pageLabel =
    slot.slot_type === "cover"
      ? slot.cover_position || "外封"
      : slot.computed_start_page
        ? slot.expected_pages > 1
          ? `P${slot.computed_start_page}–P${slot.computed_start_page + slot.expected_pages - 1}`
          : `P${slot.computed_start_page}`
        : "不计码";

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        "group rounded-xl border border-border bg-card shadow-xs transition-all flex flex-col overflow-hidden",
        isDragging && "ring-2 ring-primary shadow-lg opacity-85 z-20"
      )}
    >
      {/* Top Bar */}
      <div className="px-3 py-2 border-b border-border bg-secondary/35 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {canDrag && (
            <button
              type="button"
              {...attributes}
              {...listeners}
              className="text-muted-foreground hover:text-foreground cursor-grab active:cursor-grabbing"
              title="拖拽调序（自动重算全刊页码）"
            >
              <GripVertical className="h-3.5 w-3.5" />
            </button>
          )}
          <span className="font-mono text-xs font-bold text-primary">{pageLabel}</span>
          <Badge variant="outline" className="text-[10px] px-1.5 py-0">
            {SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type}
          </Badge>
        </div>
        <div className="flex items-center gap-1.5 shrink-0" title={st.label}>
          <span className={cn("h-2.5 w-2.5 rounded-full ring-2 ring-card", st.dotClass)} />
          <span className="text-[10px] font-medium text-muted-foreground">{st.label}</span>
        </div>
      </div>

      {/* Thumbnail Spread Preview */}
      <div
        onClick={() => slot.latest_delivery && onOpenViewer(slot.id)}
        className={cn(
          "p-3 bg-muted/40 min-h-[146px] flex items-center justify-center gap-1.5 relative",
          slot.latest_delivery && "cursor-pointer hover:bg-muted/70 transition-colors"
        )}
      >
        {thumbs.length > 0 ? (
          thumbs.slice(0, 2).map((th, idx) => (
            <div
              key={idx}
              className="relative bg-white rounded border border-border/80 shadow-xs overflow-hidden aspect-[210/297] h-[132px]"
            >
              <img
                src={th.url}
                alt={`${slot.section_name} P${th.page ?? idx + 1}`}
                className="w-full h-full object-cover"
                loading="lazy"
              />
              <span className="absolute bottom-0.5 right-0.5 bg-black/65 text-white text-[9px] font-mono px-1 rounded">
                {th.page ?? idx + 1}
              </span>
            </div>
          ))
        ) : (
          <div className="text-center text-xs text-muted-foreground/75 space-y-1">
            <BookOpen className="h-6 w-6 mx-auto opacity-40" />
            <div>{slot.latest_delivery ? "缩略图渲染中..." : "待美编上传版面"}</div>
          </div>
        )}
        {thumbs.length > 2 && (
          <span className="absolute bottom-1.5 right-2 rounded bg-foreground/80 text-background text-[10px] font-mono px-1.5 py-0.5">
            +{thumbs.length - 2}P
          </span>
        )}
      </div>

      {/* Footer Metadata */}
      <div className="p-3 space-y-1.5 flex-1 flex flex-col justify-between">
        <div>
          <div className="font-semibold text-xs truncate">{slot.section_name}</div>
          <div className="text-[11px] text-muted-foreground truncate">
            {slot.submission_title || (slot.suppress_page_number ? "占页不印码" : "未关联文稿")}
          </div>
        </div>
        <div className="flex items-center justify-between pt-1.5 border-t border-border/60 text-[10px]">
          <span className="text-muted-foreground truncate">
            {slot.designer_name ? `美编: ${slot.designer_name}` : "未派单"}
          </span>
          <div className="flex items-center gap-1.5 font-mono">
            {slot.preflight_error_count > 0 && (
              <span className="text-red-600 font-bold">E:{slot.preflight_error_count}</span>
            )}
            {slot.open_annotations_count > 0 && (
              <span className="text-amber-600 font-bold">批:{slot.open_annotations_count}</span>
            )}
            {slot.latest_delivery && (
              <button
                type="button"
                onClick={() => onOpenViewer(slot.id)}
                className="text-primary hover:underline inline-flex items-center gap-0.5 cursor-pointer"
              >
                <Eye className="h-3 w-3" /> 看样
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function DashboardFlatplanPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { activePublicationId, activeIssueId, setActiveIssueId } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const issuesQuery = useQuery({
    queryKey: ["issues", activePublicationId],
    enabled: Boolean(activePublicationId),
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

  const dashboardQuery = useQuery({
    queryKey: ["issue-dashboard", activeIssueId],
    enabled: Boolean(activeIssueId),
    refetchInterval: 8000,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/dashboard", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const reorderMutation = useMutation({
    mutationFn: async (orderedIds: string[]) => {
      const { data, error } = await apiClient.PUT("/api/v1/issues/{issue_id}/flatplan/reorder", {
        params: { path: { issue_id: activeIssueId! } },
        body: { ordered_slot_ids: orderedIds },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已更新电子落版图顺序并重算全刊页码");
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const dash = dashboardQuery.data;

  const handleDragEnd = (event: DragEndEvent) => {
    if (!dash || !isChief) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const inner = dash.inner_slots;
    const oldIndex = inner.findIndex((s) => s.id === active.id);
    const newIndex = inner.findIndex((s) => s.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;

    const reorderedInner = arrayMove(inner, oldIndex, newIndex);
    const fullOrder = [...dash.cover_slots.map((s) => s.id), ...reorderedInner.map((s) => s.id)];
    reorderMutation.mutate(fullOrder);
  };

  if ((issuesQuery.data ?? []).length === 0 && !issuesQuery.isLoading) {
    return (
      <div className="p-8 max-w-4xl mx-auto">
        <Card>
          <CardContent className="py-14 text-center space-y-4">
            <Layers className="h-10 w-10 mx-auto text-primary/70" />
            <h2 className="font-editorial text-2xl font-bold">总控大盘与电子落版图墙</h2>
            <p className="text-sm text-muted-foreground max-w-md mx-auto">
              当前刊物尚未规划刊期。请先前往「刊期与四类坑位」新建一期（如 2026 冬季刊），即可在此一屏掌控外封与内芯对页落版进度。
            </p>
            <Button asChild>
              <Link to="/issues">前往规划首个刊期</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[1440px] mx-auto space-y-6">
      {/* Header & Issue Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-editorial text-2xl font-bold tracking-tight">
            全刊指挥中心 & 电子落版图墙
          </h1>
          <p className="text-xs text-muted-foreground mt-1">
            外封独立置顶 · 内芯按对页平铺实时高清缩略图 · 主编可直接拖拽卡片调序并自动重算全刊页码与目录偏移。
          </p>
        </div>
        <div className="flex items-center gap-2">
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
          <Button variant="outline" asChild>
            <Link to="/issues">管理坑位</Link>
          </Button>
          <Button asChild>
            <Link to="/assembly">
              <Printer className="h-4 w-4" /> 进入拼版导出
            </Link>
          </Button>
        </div>
      </div>

      {/* KPI Big Dashboard */}
      {dash && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <div className="text-xs text-muted-foreground">上游文稿定稿率</div>
                  <div className="text-2xl font-bold font-mono mt-1">
                    {dash.submission_lock_rate}%
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    {dash.locked_submissions} / {dash.total_submissions} 篇已定稿打包
                  </div>
                </div>
                <div className="h-10 w-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
                  <FileCheck2 className="h-5 w-5" />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <div className="text-xs text-muted-foreground">版面双审过审率</div>
                  <div className="text-2xl font-bold font-mono mt-1 text-emerald-700 dark:text-emerald-400">
                    {dash.slot_approval_rate}%
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    {dash.approved_slots} / {dash.total_slots} 个坑位可合刊
                  </div>
                </div>
                <div className="h-10 w-10 rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400 flex items-center justify-center">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <div className="text-xs text-muted-foreground">沙箱体检拦截告警</div>
                  <div
                    className={cn(
                      "text-2xl font-bold font-mono mt-1",
                      dash.preflight_failed_slots > 0 && "text-red-600"
                    )}
                  >
                    {dash.preflight_failed_slots}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    存在 ERROR 阻断的坑位数
                  </div>
                </div>
                <div className="h-10 w-10 rounded-xl bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400 flex items-center justify-center">
                  <AlertTriangle className="h-5 w-5" />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5 flex items-center justify-between">
                <div>
                  <div className="text-xs text-muted-foreground">待销项校对批注</div>
                  <div className="text-2xl font-bold font-mono mt-1 text-amber-600">
                    {dash.open_annotations_total}
                  </div>
                  <div className="text-[11px] text-muted-foreground mt-0.5">
                    已改待核 {dash.fixed_annotations_total} · 已核验 {dash.verified_annotations_total}
                  </div>
                </div>
                <div className="h-10 w-10 rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400 flex items-center justify-center">
                  <MessageSquareWarning className="h-5 w-5" />
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Digital Flatplan Wall */}
          <div className="rounded-2xl border border-border bg-card/70 flatplan-grid p-5 space-y-6">
            {/* Pinned Outer Cover Bay */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-primary" />
                  <h2 className="font-editorial font-bold text-base">
                    外封置顶区（C1~C4 / 跨页大展开 · 书脊 {dash.issue.spine_width_mm}mm）
                  </h2>
                </div>
                <span className="text-xs text-muted-foreground">
                  不计入内芯连续页码 · 印刷版独立导出为 00_Cover_Spread.pdf
                </span>
              </div>
              {dash.cover_slots.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  {dash.cover_slots.map((slot) => (
                    <SortableFlatplanCard
                      key={slot.id}
                      slot={slot}
                      canDrag={false}
                      onOpenViewer={(id) => navigate(`/viewer/${id}`)}
                    />
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border bg-card/60 py-6 text-center text-xs text-muted-foreground">
                  尚未配置外封坑位（可在「刊期与四类坑位」添加 FULL_SPREAD 或 C1~C4 外封）
                </div>
              )}
            </div>

            {/* Inner Body Spreads Wall with Drag-and-Drop Reorder */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-emerald-600" />
                  <h2 className="font-editorial font-bold text-base">
                    内芯对页电子落版墙（共 {dash.issue.total_inner_pages} 页）
                  </h2>
                  {isChief && (
                    <Badge variant="secondary" className="text-[10px]">
                      支持拖拽调序 · 实时重算页码
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-zinc-400" /> 未交稿
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-red-600" /> 体检拦截
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-amber-500" /> 校对/改稿中
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-emerald-600" /> 双审可合刊
                  </span>
                </div>
              </div>

              {dash.inner_slots.length > 0 ? (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handleDragEnd}
                >
                  <SortableContext
                    items={dash.inner_slots.map((s) => s.id)}
                    strategy={rectSortingStrategy}
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                      {dash.inner_slots.map((slot) => (
                        <SortableFlatplanCard
                          key={slot.id}
                          slot={slot}
                          canDrag={isChief}
                          onOpenViewer={(id) => navigate(`/viewer/${id}`)}
                        />
                      ))}
                    </div>
                  </SortableContext>
                </DndContext>
              ) : (
                <div className="rounded-xl border border-dashed border-border bg-card/60 py-10 text-center text-xs text-muted-foreground">
                  暂无内芯坑位，请前往「刊期与四类坑位」添加扉页、目录与正文栏目。
                </div>
              )}
            </div>
          </div>

          {/* Member Workload Matrix */}
          {dash.workloads.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>编辑部成员实时负载</CardTitle>
                <CardDescription>一目了然查看各责编与美编的当前任务与卡点</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {dash.workloads.map((w) => (
                    <div
                      key={w.user_id}
                      className="rounded-lg border border-border p-3 bg-background/60 space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-sm">{w.display_name}</span>
                        <div className="flex gap-1">
                          {w.roles.slice(0, 2).map((r) => (
                            <Badge key={r} variant="secondary" className="text-[10px] px-1.5 py-0">
                              {ROLE_LABELS[r] ?? r}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <div className="grid grid-cols-3 text-center text-xs font-mono pt-1 border-t border-border/60">
                        <div>
                          <div className="text-muted-foreground text-[10px]">负责版面</div>
                          <div className="font-bold">
                            {w.approved_slots}/{w.assigned_slots}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground text-[10px]">拦截卡点</div>
                          <div className={cn("font-bold", w.failed_slots > 0 && "text-red-600")}>
                            {w.failed_slots}
                          </div>
                        </div>
                        <div>
                          <div className="text-muted-foreground text-[10px]">责编稿件</div>
                          <div className="font-bold">{w.assigned_submissions}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
