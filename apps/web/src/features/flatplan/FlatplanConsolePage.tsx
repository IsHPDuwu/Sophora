import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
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
  verticalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowUpRight,
  BookOpen,
  GripVertical,
  LayoutGrid,
  List,
  Plus,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, type Schemas } from "@/lib/api";
import {
  cn,
  formatSlotPageRange,
  getInitials,
  getSlotPipelineStage,
  getSpreadModeBadge,
  parseNumberInput,
  SLOT_TYPE_LABELS,
} from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { SlotWorkDrawer } from "@/features/flatplan/SlotWorkDrawer";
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

type SlotItem = Schemas["SlotResponse"];
type SlotType = "cover" | "front_matter" | "toc" | "article";
type CoverPos = "C1" | "C2" | "C3" | "C4" | "FULL_SPREAD";
type DeliveryStructureMode = "standard" | "p1_blank_p2_cond_cover";

function SortableFlatplanRow({
  slot,
  canDrag,
  isChief,
  members,
  submissions,
  onInlinePatch,
  onOpenViewer,
  onOpenDrawer,
  onOpenSubmission,
}: {
  slot: SlotItem;
  canDrag: boolean;
  isChief: boolean;
  members: Schemas["MemberResponse"][];
  submissions: Schemas["SubmissionResponse"][];
  onInlinePatch: (slotId: string, body: Schemas["SlotUpdateRequest"]) => void;
  onOpenViewer: (slotId: string) => void;
  onOpenDrawer: (slot: SlotItem, tab?: "config" | "delivery" | "history") => void;
  onOpenSubmission: (submissionId: string) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: slot.id,
    disabled: !canDrag,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const stage = getSlotPipelineStage(slot);
  const pageRange = formatSlotPageRange(slot);
  const spreadBadge = getSpreadModeBadge(slot);
  const displayPages = slot.effective_pages ?? slot.expected_pages;

  return (
    <tr
      ref={setNodeRef}
      style={style}
      className={cn(
        "group border-b border-border/70 hover:bg-secondary/35 transition-colors",
        isDragging && "bg-accent/70 shadow-md relative z-20"
      )}
    >
      {/* 1. Drag Handle + Physical Page Range + Single-Line 跨 Badge */}
      <td className="py-2.5 pl-3 pr-2 whitespace-nowrap align-middle w-[14%]">
        <div className="flex items-center gap-1.5">
          {canDrag ? (
            <button
              type="button"
              {...attributes}
              {...listeners}
              className="p-0.5 text-muted-foreground/60 hover:text-foreground cursor-grab active:cursor-grabbing shrink-0"
              title="拖拽调序"
            >
              <GripVertical className="h-4 w-4" />
            </button>
          ) : (
            <span className="w-5 inline-block shrink-0" />
          )}
          <span
            className={cn(
              "text-sm font-bold text-primary",
              slot.slot_type === "cover" || !slot.computed_start_page
                ? "tabular-nums"
                : "font-mono"
            )}
          >
            {pageRange}
          </span>
          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground leading-none">
            {displayPages}P
          </span>
          {spreadBadge && (
            <span
              title={spreadBadge.title}
              className={cn(
                "inline-flex items-center justify-center rounded px-1.5 py-0.5 text-xs font-medium leading-none shrink-0",
                spreadBadge.className
              )}
            >
              {spreadBadge.label}
            </span>
          )}
        </div>
      </td>

      {/* 2. Slot Type + Section Name */}
      <td className="py-2.5 px-3 align-middle w-[16%]">
        <div className="flex items-center gap-2 min-w-0">
          <Badge
            variant={slot.slot_type === "cover" ? "default" : "outline"}
            className="text-xs px-2 py-0.5 shrink-0"
          >
            {slot.slot_type === "front_matter"
              ? "前置占页"
              : (SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type)}
          </Badge>
          <span className="font-medium text-base truncate">{slot.section_name}</span>
        </div>
      </td>

      {/* 3. Linked Submission (Clickable Direct Jump or Inline Bind) */}
      <td className="py-2.5 px-3 align-middle w-[23%] max-w-0">
        {slot.submission_id && slot.submission_title ? (
          <button
            type="button"
            onClick={() => onOpenSubmission(slot.submission_id!)}
            className="group/link block w-full text-left max-w-full cursor-pointer"
            title="点击直达投稿池与三审台展开该文稿"
          >
            <div className="text-sm font-medium text-foreground group-hover/link:text-primary group-hover/link:underline truncate flex items-center gap-1">
              <span className="truncate">{slot.submission_title}</span>
              <ArrowUpRight className="h-3.5 w-3.5 opacity-0 group-hover/link:opacity-100 shrink-0 transition-opacity" />
            </div>
            <div className="text-xs tabular-nums text-muted-foreground truncate">
              {slot.submission_author || "—"}
              {slot.submission_word_count != null
                ? ` · ${slot.submission_word_count.toLocaleString()}字`
                : ""}
            </div>
          </button>
        ) : slot.slot_type === "article" && isChief ? (
          <select
            value=""
            onChange={(e) => {
              if (e.target.value) {
                onInlinePatch(slot.id, { submission_id: e.target.value });
              }
            }}
            className="h-8 w-full max-w-[14rem] rounded border border-dashed border-input bg-background/80 px-2 text-xs text-muted-foreground hover:border-primary/60 focus:outline-none focus:ring-1 focus:ring-ring"
          >
            <option value="">+ 行内绑定文稿...</option>
            {submissions.map((s) => (
              <option key={s.id} value={s.id}>
                [{s.status === "text_locked" ? "定稿" : "审校"}] {s.title}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-sm text-muted-foreground/70">
            {slot.slot_type === "article" ? "待配稿" : "—"}
          </span>
        )}
      </td>

      {/* 4. Text Editor + Designer Chips (Inline Quick Assign) */}
      <td className="py-2.5 px-3 whitespace-nowrap align-middle w-[16%]">
        <div className="flex items-center gap-1.5">
          {slot.submission_editor_name && (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-xs"
              title="责任编辑"
            >
              <span className="h-5 w-5 rounded-full bg-blue-600/15 text-blue-700 dark:text-blue-300 text-xs font-bold flex items-center justify-center">
                {getInitials(slot.submission_editor_name)}
              </span>
              <span>责:{slot.submission_editor_name}</span>
            </span>
          )}

          {isChief ? (
            <select
              value={slot.designer_id ?? ""}
              onChange={(e) =>
                onInlinePatch(slot.id, { designer_id: e.target.value || null })
              }
              className={cn(
                "h-7 rounded-full border px-2 text-xs bg-card cursor-pointer focus:outline-none focus:ring-1 focus:ring-ring",
                slot.designer_id
                  ? "border-border text-foreground font-medium"
                  : "border-dashed border-input text-muted-foreground"
              )}
              title="行内快捷指派 / 改派美编"
            >
              <option value="">+ 派美编</option>
              {members.map((m) => (
                <option key={m.user_id} value={m.user_id}>
                  美:{m.display_name}
                </option>
              ))}
            </select>
          ) : slot.designer_name ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-xs">
              <span className="h-5 w-5 rounded-full bg-primary/15 text-primary text-xs font-bold flex items-center justify-center">
                {getInitials(slot.designer_name)}
              </span>
              <span>美:{slot.designer_name}</span>
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">未派美编</span>
          )}
        </div>
      </td>

      {/* 5. Unified End-to-End Pipeline Stage */}
      <td className="py-2.5 px-3 whitespace-nowrap align-middle w-[17%]">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
            stage.badgeClass
          )}
        >
          <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", stage.dotClass)} />
          {stage.label}
        </span>
      </td>

      {/* 6. Quick Actions */}
      <td className="py-2.5 pl-2 pr-4 whitespace-nowrap align-middle text-right w-[14%]">
        <div className="inline-flex items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            className="h-8 px-2.5 text-xs"
            onClick={() => onOpenViewer(slot.id)}
          >
            看样校对 <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-2.5 text-xs"
            onClick={() => onOpenDrawer(slot, slot.latest_delivery ? "delivery" : "config")}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" /> 交稿 / 配置
          </Button>
        </div>
      </td>
    </tr>
  );
}

function MobileFlatplanCard({
  slot,
  onOpenViewer,
  onOpenDrawer,
  onOpenSubmission,
}: {
  slot: SlotItem;
  onOpenViewer: (slotId: string) => void;
  onOpenDrawer: (slot: SlotItem, tab?: "config" | "delivery" | "history") => void;
  onOpenSubmission: (submissionId: string) => void;
}) {
  const stage = getSlotPipelineStage(slot);
  const pageRange = formatSlotPageRange(slot);
  const spreadBadge = getSpreadModeBadge(slot);
  const displayPages = slot.effective_pages ?? slot.expected_pages;

  return (
    <div className="p-3.5 space-y-2.5 border-b border-border/70 last:border-b-0">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={cn(
              "text-sm font-bold text-primary shrink-0",
              slot.slot_type === "cover" || !slot.computed_start_page
                ? "tabular-nums"
                : "font-mono"
            )}
          >
            {pageRange}
          </span>
          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground leading-none shrink-0">
            {displayPages}P
          </span>
          {spreadBadge && (
            <span
              title={spreadBadge.title}
              className={cn(
                "inline-flex items-center justify-center rounded px-1.5 py-0.5 text-xs font-medium leading-none shrink-0",
                spreadBadge.className
              )}
            >
              {spreadBadge.label}
            </span>
          )}
          <Badge
            variant={slot.slot_type === "cover" ? "default" : "outline"}
            className="text-xs px-1.5 py-0 shrink-0"
          >
            {slot.slot_type === "front_matter"
              ? "前置占页"
              : (SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type)}
          </Badge>
        </div>
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium shrink-0",
            stage.badgeClass
          )}
        >
          <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", stage.dotClass)} />
          {stage.label}
        </span>
      </div>

      <div className="space-y-1">
        <div className="font-semibold text-base">{slot.section_name}</div>
        {slot.submission_id && slot.submission_title && (
          <button
            type="button"
            onClick={() => onOpenSubmission(slot.submission_id!)}
            className="text-left text-sm text-primary hover:underline flex items-center gap-1 max-w-full cursor-pointer"
          >
            <span className="truncate">《{slot.submission_title}》</span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
          </button>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2 text-xs text-muted-foreground min-w-0 truncate">
          {slot.submission_editor_name && <span>责:{slot.submission_editor_name}</span>}
          {slot.designer_name && <span>美:{slot.designer_name}</span>}
          {!slot.submission_editor_name && !slot.designer_name && <span>未指派负责人</span>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            size="sm"
            variant="secondary"
            className="h-8 px-2.5 text-xs"
            onClick={() => onOpenViewer(slot.id)}
          >
            看样 <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-2.5 text-xs"
            onClick={() => onOpenDrawer(slot, slot.latest_delivery ? "delivery" : "config")}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" /> 配置
          </Button>
        </div>
      </div>
    </div>
  );
}

export function FlatplanConsolePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { activePublicationId, activeIssueId, setCreateIssueModalOpen } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [viewMode, setViewMode] = useState<"table" | "spreads">("table");
  const [drawerSlotId, setDrawerSlotId] = useState<string | null>(null);
  const [drawerInitialTab, setDrawerInitialTab] = useState<"config" | "delivery" | "history">(
    "delivery"
  );

  // Add Slot dialog
  const [addSlotOpen, setAddSlotOpen] = useState(false);
  const [slotType, setSlotType] = useState<SlotType>("article");
  const [coverPos, setCoverPos] = useState<CoverPos>("FULL_SPREAD");
  const [structureMode, setStructureMode] = useState<DeliveryStructureMode>("standard");
  const [sectionName, setSectionName] = useState("");
  const [expectedPages, setExpectedPages] = useState("2");
  const [suppressPg, setSuppressPg] = useState(false);
  const [includeToc, setIncludeToc] = useState(true);
  const [submissionId, setSubmissionId] = useState("");
  const [designerId, setDesignerId] = useState("");
  const [profileId, setProfileId] = useState("");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const dashboardQuery = useQuery({
    queryKey: ["issue-dashboard", activeIssueId],
    enabled: Boolean(activePublicationId && activeIssueId),
    refetchInterval: (q) => {
      const d = q.state.data;
      const anyRunning =
        d &&
        [...d.cover_slots, ...d.inner_slots].some((s) => s.status === "preflight_running");
      return anyRunning ? 2500 : 12000;
    },
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/dashboard", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const membersQuery = useQuery({
    queryKey: ["pub-members", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications/current/members");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const subsQuery = useQuery({
    queryKey: ["submissions", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const profilesQuery = useQuery({
    queryKey: ["preflight-profiles", activePublicationId, "pdf"],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/preflight/profiles", {
        params: { query: { target_type: "pdf" } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  // Reset drawer selection when switching issues
  useEffect(() => {
    setDrawerSlotId(null);
  }, [activeIssueId]);

  // React to Cmd+K query params (?action=new-slot or ?slotId=...)
  useEffect(() => {
    const action = searchParams.get("action");
    const slotIdParam = searchParams.get("slotId");
    if (action === "new-slot" && activeIssueId) {
      if (isChief) {
        setSlotType("article");
        setStructureMode("standard");
        setSectionName("");
        setExpectedPages("2");
        setSuppressPg(false);
        setIncludeToc(true);
        setSubmissionId("");
        setDesignerId("");
        setProfileId("");
        setAddSlotOpen(true);
      }
      const next = new URLSearchParams(searchParams);
      next.delete("action");
      setSearchParams(next, { replace: true });
    } else if (slotIdParam) {
      setDrawerSlotId(slotIdParam);
      setDrawerInitialTab("delivery");
      const next = new URLSearchParams(searchParams);
      next.delete("slotId");
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, activeIssueId, isChief, setSearchParams]);

  const dash = dashboardQuery.data ?? null;
  const allSlots = useMemo(
    () => (dash ? [...dash.cover_slots, ...dash.inner_slots] : []),
    [dash]
  );
  const activeDrawerSlot = allSlots.find((s) => s.id === drawerSlotId) ?? null;

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issues"] });
  };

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
      toast.success("已调序并实时重算全刊页码");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const inlinePatchMutation = useMutation({
    mutationFn: async ({ slotId, body }: { slotId: string; body: Schemas["SlotUpdateRequest"] }) => {
      const { data, error } = await apiClient.PATCH("/api/v1/slots/{slot_id}", {
        params: { path: { slot_id: slotId } },
        body,
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已就地更新派单信息");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const applyTemplateMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST(
        "/api/v1/issues/{issue_id}/apply-standard-template",
        { params: { path: { issue_id: activeIssueId! } } }
      );
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (created) => {
      toast.success(`已一键生成标准刊期骨架（共 ${created.length} 个坑位）`);
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createSlotMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) throw new Error("请先新建或选择刊期");
      const { data, error } = await apiClient.POST("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          section_name: sectionName.trim(),
          slot_type: slotType,
          cover_position: slotType === "cover" ? coverPos : null,
          delivery_structure_mode: slotType === "article" ? structureMode : "standard",
          expected_pages: parseNumberInput(expectedPages, 1, { min: 1, max: 200, integer: true }),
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
      toast.success("已新增坑位并重算页码");
      setAddSlotOpen(false);
      setSectionName("");
      setSubmissionId("");
      setStructureMode("standard");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const handleDragEnd = (event: DragEndEvent) => {
    if (!dash || !isChief) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const inner = dash.inner_slots;
    const oldIndex = inner.findIndex((s) => s.id === active.id);
    const newIndex = inner.findIndex((s) => s.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    const reordered = arrayMove(inner, oldIndex, newIndex);
    reorderMutation.mutate([
      ...dash.cover_slots.map((s) => s.id),
      ...reordered.map((s) => s.id),
    ]);
  };

  const applySlotTypeDefaults = (nextType: SlotType) => {
    setSlotType(nextType);
    if (nextType !== "article") setStructureMode("standard");
    if (nextType === "cover") {
      setExpectedPages("1");
      setSuppressPg(true);
      setIncludeToc(false);
      if (!sectionName) setSectionName("跨页外封");
    } else if (nextType === "front_matter") {
      setExpectedPages("2");
      setSuppressPg(true);
      setIncludeToc(false);
      if (!sectionName) setSectionName("扉页与版权页");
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

  // Build Spread Pairs (Left Even / Verso + Right Odd / Recto) for Thumbnail View
  const spreadPages = useMemo(() => {
    if (!dash) return [];
    const flatPages: Array<{
      slot: SlotItem;
      physicalPage: number;
      thumbUrl: string | null;
      relPage: number;
      isP2Cover: boolean;
    }> = [];
    for (const s of dash.inner_slots) {
      const start = s.computed_start_page ?? 1;
      const thumbs = (s.latest_delivery?.thumbnails_meta ?? []) as Array<{
        page?: number;
        url?: string;
      }>;
      const effPages = Math.max(1, s.effective_pages ?? s.expected_pages);
      const isCondSpread = s.delivery_structure_mode === "p1_blank_p2_cond_cover";
      // In p1_blank_p2_cond_cover: P1 (idx 0) is always stripped; if includes_p2_cover start at idx 1 (P2), else idx 2 (P3)
      const thumbStartIdx = isCondSpread ? (s.includes_p2_cover ? 1 : 2) : 0;
      for (let i = 0; i < effPages; i++) {
        const srcIdx = thumbStartIdx + i;
        flatPages.push({
          slot: s,
          physicalPage: start + i,
          thumbUrl: thumbs[srcIdx]?.url ?? null,
          relPage: srcIdx + 1,
          isP2Cover: Boolean(isCondSpread && s.includes_p2_cover && i === 0),
        });
      }
    }
    // Pair into real print spreads: [null, P1], [P2, P3], [P4, P5]...
    const pairs: Array<{
      left: (typeof flatPages)[number] | null;
      right: (typeof flatPages)[number] | null;
    }> = [];
    if (flatPages.length > 0) {
      pairs.push({ left: null, right: flatPages[0] });
      for (let i = 1; i < flatPages.length; i += 2) {
        pairs.push({ left: flatPages[i] ?? null, right: flatPages[i + 1] ?? null });
      }
    }
    return pairs;
  }, [dash]);

  // Zero Dead-End Empty State: No Issue Yet
  if (!activeIssueId) {
    return (
      <div className="h-full flex items-center justify-center p-8">
        <div className="max-w-lg text-center rounded-2xl border border-border bg-card p-8 space-y-4 shadow-xs">
          <div className="mx-auto h-12 w-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
            <BookOpen className="h-6 w-6" />
          </div>
          <h2 className="font-editorial text-2xl font-bold">当前刊物尚未规划刊期</h2>
          <p className="text-sm text-muted-foreground leading-relaxed">
            创建刊期（如「2026 冬季刊 VOL.12」）后，即可一键套用标准出版骨架，在一张电子落版总控大表中统筹全刊文稿、派单、沙箱体检与校对进度。
          </p>
          {isChief ? (
            <Button onClick={() => setCreateIssueModalOpen(true)}>
              <Plus className="h-4 w-4" /> 新建首个刊期
            </Button>
          ) : (
            <Badge variant="outline">请联系主编创建本期排期</Badge>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {/* Compact KPI & Toolbar Bar (responsive wrap on portrait mobile) */}
      <div className="min-h-12 shrink-0 border-b border-border bg-card/60 px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2.5 sm:gap-4">
        {/* Left: Compact Inline KPI Strip */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">文稿定稿</span>
            <span className="font-mono font-bold text-foreground">
              {dash ? `${dash.submission_lock_rate}%` : "—"}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              ({dash?.locked_submissions ?? 0}/{dash?.total_submissions ?? 0})
            </span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">版面过审</span>
            <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
              {dash ? `${dash.slot_approval_rate}%` : "—"}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              ({dash?.approved_slots ?? 0}/{dash?.total_slots ?? 0})
            </span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">沙箱拦截</span>
            <span
              className={cn(
                "font-mono font-bold",
                (dash?.preflight_failed_slots ?? 0) > 0 ? "text-red-600" : "text-foreground"
              )}
            >
              {dash?.preflight_failed_slots ?? 0}
            </span>
          </div>
          <span className="text-border">|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">待销批注</span>
            <span
              className={cn(
                "font-mono font-bold",
                (dash?.open_annotations_total ?? 0) > 0 ? "text-amber-600" : "text-foreground"
              )}
            >
              {dash?.open_annotations_total ?? 0}
            </span>
          </div>
        </div>

        {/* Right: Segmented Switcher + Add Slot CTA */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex rounded-lg border border-border bg-secondary/60 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("table")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium transition-colors cursor-pointer",
                viewMode === "table"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <List className="h-3.5 w-3.5" /> 总控大表
            </button>
            <button
              type="button"
              onClick={() => setViewMode("spreads")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium transition-colors cursor-pointer",
                viewMode === "spreads"
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <LayoutGrid className="h-3.5 w-3.5" /> 缩略图预览
            </button>
          </div>
          {isChief && (
            <Button
              size="sm"
              className="h-8"
              onClick={() => {
                setSlotType("article");
                setStructureMode("standard");
                setSectionName("");
                setExpectedPages("2");
                setSuppressPg(false);
                setIncludeToc(true);
                setSubmissionId("");
                setDesignerId("");
                setProfileId("");
                setAddSlotOpen(true);
              }}
            >
              <Plus className="h-4 w-4" /> 新增坑位
            </Button>
          )}
        </div>
      </div>

      {/* Main Scrollable Stage */}
      <div className="flex-1 overflow-y-auto p-3 sm:p-4 lg:p-5">
        {dash && allSlots.length === 0 ? (
          /* Zero Dead-End Empty State with One-Click Standard Template */
          <div className="max-w-xl mx-auto mt-10 rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-4">
            <div className="mx-auto h-12 w-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Sparkles className="h-6 w-6" />
            </div>
            <h3 className="font-editorial text-2xl font-bold">
              {dash.issue.name}（{dash.issue.issue_code}）尚未配置版面坑位
            </h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              可直接一键套用标准出版骨架（含跨页外封 + 2P 扉页版权页 + 2P 总目录 + 8 篇正文栏目，共 36P），或手动添加首个坑位。
            </p>
            {isChief && (
              <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
                <Button
                  onClick={() => applyTemplateMutation.mutate()}
                  disabled={applyTemplateMutation.isPending}
                >
                  <Sparkles className="h-4 w-4" />{" "}
                  {applyTemplateMutation.isPending
                    ? "正在生成骨架..."
                    : "一键套用标准刊期骨架（外封 + 扉页 + 目录 + 8篇正文）"}
                </Button>
                <Button variant="outline" onClick={() => setAddSlotOpen(true)}>
                  <Plus className="h-4 w-4" /> 手动添加首个坑位
                </Button>
              </div>
            )}
          </div>
        ) : viewMode === "table" && dash ? (
          /* Default Primary View: Master Flatplan Table */
          <div className="space-y-4 w-full">
            {/* Pinned Outer Cover Group */}
            <div className="rounded-xl border border-border bg-card overflow-hidden shadow-xs">
              <div className="px-3.5 sm:px-4 py-2.5 bg-secondary/45 border-b border-border flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-primary shrink-0" />
                  <span>外封组（C1~C4 / 跨页外封 · 书脊 {dash.issue.spine_width_mm}mm）</span>
                </div>
                <span className="hidden sm:inline text-xs text-muted-foreground">
                  不计入内芯连续页码 · 独立导出 00_Cover_Spread.pdf
                </span>
              </div>
              {dash.cover_slots.length > 0 ? (
                <>
                  {/* Mobile Portrait Cards */}
                  <div className="md:hidden">
                    {dash.cover_slots.map((slot) => (
                      <MobileFlatplanCard
                        key={slot.id}
                        slot={slot}
                        onOpenViewer={(id) => navigate(`/studio?slotId=${id}`)}
                        onOpenDrawer={(s, t) => {
                          setDrawerInitialTab(t ?? "delivery");
                          setDrawerSlotId(s.id);
                        }}
                        onOpenSubmission={(subId) =>
                          navigate(`/submissions?submissionId=${subId}`)
                        }
                      />
                    ))}
                  </div>
                  {/* Desktop Master Table */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <tbody>
                        {dash.cover_slots.map((slot) => (
                          <SortableFlatplanRow
                            key={slot.id}
                            slot={slot}
                            canDrag={false}
                            isChief={isChief}
                            members={membersQuery.data ?? []}
                            submissions={subsQuery.data ?? []}
                            onInlinePatch={(slotId, body) =>
                              inlinePatchMutation.mutate({ slotId, body })
                            }
                            onOpenViewer={(id) => navigate(`/studio?slotId=${id}`)}
                            onOpenDrawer={(s, t) => {
                              setDrawerInitialTab(t ?? "delivery");
                              setDrawerSlotId(s.id);
                            }}
                            onOpenSubmission={(subId) =>
                              navigate(`/submissions?submissionId=${subId}`)
                            }
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : (
                <div className="px-4 py-3 text-sm text-muted-foreground flex items-center justify-between">
                  <span>暂未设置外封坑位</span>
                  {isChief && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 text-sm text-primary"
                      onClick={() => {
                        applySlotTypeDefaults("cover");
                        setAddSlotOpen(true);
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" /> 添加外封坑位
                    </Button>
                  )}
                </div>
              )}
            </div>

            {/* Inner Body Sequential Flatplan Table with Drag-and-Drop Reorder */}
            <div className="rounded-xl border border-border bg-card overflow-hidden shadow-xs">
              <div className="px-3.5 sm:px-4 py-2.5 bg-secondary/45 border-b border-border flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span className="h-2 w-2 rounded-full bg-emerald-600 shrink-0" />
                  <span>内芯连续页序总控表（P1 – P{dash.issue.total_inner_pages}）</span>
                  {isChief && (
                    <Badge variant="outline" className="hidden md:inline-flex text-xs font-normal">
                      拖拽左侧手柄调序
                    </Badge>
                  )}
                </div>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {dash.issue.page_width_mm}×{dash.issue.page_height_mm}mm · 出血{" "}
                  {dash.issue.bleed_mm}mm
                </span>
              </div>

              {/* Mobile Portrait Stacked Flatplan Cards */}
              <div className="md:hidden">
                {dash.inner_slots.map((slot) => (
                  <MobileFlatplanCard
                    key={slot.id}
                    slot={slot}
                    onOpenViewer={(id) => navigate(`/studio?slotId=${id}`)}
                    onOpenDrawer={(s, t) => {
                      setDrawerInitialTab(t ?? "delivery");
                      setDrawerSlotId(s.id);
                    }}
                    onOpenSubmission={(subId) =>
                      navigate(`/submissions?submissionId=${subId}`)
                    }
                  />
                ))}
              </div>

              {/* Desktop Master Flatplan Table */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                      <th className="py-2 pl-3 pr-2 align-middle w-[14%]">物理页码</th>
                      <th className="py-2 px-3 align-middle w-[16%]">坑位类型 / 栏目</th>
                      <th className="py-2 px-3 align-middle w-[23%]">绑定文稿（点击直达三审）</th>
                      <th className="py-2 px-3 align-middle w-[16%]">责编 / 美编负责人</th>
                      <th className="py-2 px-3 align-middle w-[17%]">全流程进度</th>
                      <th className="py-2 pl-2 pr-4 align-middle text-right w-[14%]">快捷直达</th>
                    </tr>
                  </thead>
                  <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    onDragEnd={handleDragEnd}
                  >
                    <SortableContext
                      items={dash.inner_slots.map((s) => s.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      <tbody>
                        {dash.inner_slots.map((slot) => (
                          <SortableFlatplanRow
                            key={slot.id}
                            slot={slot}
                            canDrag={isChief}
                            isChief={isChief}
                            members={membersQuery.data ?? []}
                            submissions={subsQuery.data ?? []}
                            onInlinePatch={(slotId, body) =>
                              inlinePatchMutation.mutate({ slotId, body })
                            }
                            onOpenViewer={(id) => navigate(`/studio?slotId=${id}`)}
                            onOpenDrawer={(s, t) => {
                              setDrawerInitialTab(t ?? "delivery");
                              setDrawerSlotId(s.id);
                            }}
                            onOpenSubmission={(subId) =>
                              navigate(`/submissions?submissionId=${subId}`)
                            }
                          />
                        ))}
                      </tbody>
                    </SortableContext>
                  </DndContext>
                </table>
              </div>
            </div>
          </div>
        ) : dash ? (
          /* Secondary View: Spread Thumbnail Preview (Verso Even + Recto Odd) */
          <div className="w-full space-y-5 sm:space-y-6 flatplan-grid rounded-2xl border border-border p-3 sm:p-5">
            {/* Cover Strip */}
            {dash.cover_slots.length > 0 && (
              <div className="space-y-2.5">
                <div className="text-sm font-semibold flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-primary" /> 外封预览
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-4">
                  {dash.cover_slots.map((slot) => {
                    const st = getSlotPipelineStage(slot);
                    const thumbs = (slot.latest_delivery?.thumbnails_meta ?? []) as Array<{
                      url?: string;
                    }>;
                    return (
                      <div
                        key={slot.id}
                        onClick={() => navigate(`/studio?slotId=${slot.id}`)}
                        className="rounded-xl border border-border bg-card p-3 shadow-xs cursor-pointer hover:border-primary/60 transition-all space-y-2"
                      >
                        <div className="flex items-center justify-between text-sm">
                          <span
                            className={cn(
                              "font-bold text-primary",
                              slot.slot_type === "cover" ? "tabular-nums" : "font-mono"
                            )}
                          >
                            {formatSlotPageRange(slot)}
                          </span>
                          <span className={cn("h-2.5 w-2.5 rounded-full", st.dotClass)} title={st.label} />
                        </div>
                        <div className="aspect-[16/10] rounded-lg bg-muted/50 border border-border/70 overflow-hidden flex items-center justify-center">
                          {thumbs[0]?.url ? (
                            <img
                              src={thumbs[0].url}
                              alt={slot.section_name}
                              className="w-full h-full object-contain"
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">待上传外封</span>
                          )}
                        </div>
                        <div className="text-sm font-medium truncate">{slot.section_name}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Inner Spreads (Left Even + Right Odd) */}
            <div className="space-y-3">
              <div className="text-sm font-semibold flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-emerald-600" /> 内芯对页拼版预览（左偶页 + 右奇页）
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(20rem,1fr))] gap-4 sm:gap-5">
                {spreadPages.map((pair, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-border bg-card p-3 shadow-xs space-y-2"
                  >
                    <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                      <span>
                        {pair.left ? `P${pair.left.physicalPage}` : "封二内侧"} /{" "}
                        {pair.right ? `P${pair.right.physicalPage}` : "封三内侧"}
                      </span>
                      <span>对页 #{idx + 1}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-0.5 bg-border/60 p-0.5 rounded-lg overflow-hidden">
                      {[pair.left, pair.right].map((cell, sideIdx) => {
                        if (!cell) {
                          return (
                            <div
                              key={sideIdx}
                              className="aspect-[210/297] bg-muted/40 flex items-center justify-center text-xs text-muted-foreground/60"
                            >
                              内封留白
                            </div>
                          );
                        }
                        const st = getSlotPipelineStage(cell.slot);
                        return (
                          <button
                            key={sideIdx}
                            type="button"
                            onClick={() =>
                              navigate(`/studio?slotId=${cell.slot.id}&page=${cell.relPage}`)
                            }
                            className={cn(
                              "relative aspect-[210/297] overflow-hidden group cursor-pointer text-left",
                              cell.thumbUrl ? "bg-white" : "bg-secondary/70"
                            )}
                          >
                            {cell.thumbUrl ? (
                              <img
                                src={cell.thumbUrl}
                                alt={`${cell.slot.section_name} P${cell.physicalPage}`}
                                className="w-full h-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center">
                                <span className="font-mono text-sm font-bold text-primary">
                                  P{cell.physicalPage}
                                </span>
                                <span className="text-xs font-medium text-foreground line-clamp-2 mt-1">
                                  {cell.slot.submission_title || cell.slot.section_name}
                                </span>
                              </div>
                            )}
                            <span
                              className={cn(
                                "absolute top-1.5 right-1.5 h-2.5 w-2.5 rounded-full ring-2 ring-white",
                                st.dotClass
                              )}
                              title={st.label}
                            />
                            <span className="absolute bottom-1 left-1 rounded bg-black/65 text-white font-mono text-xs px-1.5 leading-snug">
                              P{cell.physicalPage}
                            </span>
                            {cell.isP2Cover && (
                              <span className="absolute top-1.5 left-1.5 rounded bg-indigo-600/90 text-white text-xs font-medium px-1.5 py-0.5 leading-none">
                                P2 过渡封面
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : dashboardQuery.isError ? (
          <div className="py-16 text-center space-y-3">
            <div className="text-sm text-destructive">
              加载电子落版总控台失败：{extractErrorMessage(dashboardQuery.error)}
            </div>
            <Button size="sm" variant="outline" onClick={() => dashboardQuery.refetch()}>
              重新加载
            </Button>
          </div>
        ) : (
          <div className="py-16 text-center text-sm text-muted-foreground">正在加载电子落版总控台...</div>
        )}
      </div>

      {/* Right Fluid Resizable Slide-Over Slot Work Drawer (default 38vw) */}
      <SlotWorkDrawer
        slot={activeDrawerSlot}
        open={Boolean(activeDrawerSlot)}
        onOpenChange={(open) => !open && setDrawerSlotId(null)}
        members={membersQuery.data ?? []}
        submissions={subsQuery.data ?? []}
        profiles={profilesQuery.data ?? []}
        initialTab={drawerInitialTab}
      />

      {/* Add New Slot Dialog */}
      <Dialog open={addSlotOpen} onOpenChange={setAddSlotOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新增版面坑位</DialogTitle>
            <DialogDescription>
              四类专业印刷坑位自动应用页码计数、水印抑制与目录收录规则。
            </DialogDescription>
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
                  <option value="front_matter">前置功能页 (占页不印码)</option>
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
                  <Label>
                    {slotType === "article" && structureMode === "p1_blank_p2_cond_cover"
                      ? "正文基础页数（P3 起，触发 P2 自动 +1P）*"
                      : "预计占页数 *"}
                  </Label>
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

            {slotType === "article" && (
              <div>
                <Label>交稿结构规范</Label>
                <select
                  value={structureMode}
                  onChange={(e) => setStructureMode(e.target.value as DeliveryStructureMode)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="standard">标准直排（按完整页数直接拼入）</option>
                  <option value="p1_blank_p2_cond_cover">
                    跨页特化（P1 留空 + P2 左页条件过渡封面 + P3 起右页正文）
                  </option>
                </select>
                {structureMode === "p1_blank_p2_cond_cover" && (
                  <p className="text-xs text-muted-foreground mt-1">
                    美编需上传完整 {Number(expectedPages || 1) + 2}P（含 P1 留空与 P2 过渡封面）；合刊时自动剥离 P1，并根据前文奇偶性自动决定保留 P2 (+1P) 或直入 P3。
                  </p>
                )}
              </div>
            )}

            <div>
              <Label>栏目 / 坑位名称 *</Label>
              <Input
                required
                placeholder="例如：卷首语 / 扉页 / 总目录 / 风物志"
                value={sectionName}
                onChange={(e) => setSectionName(e.target.value)}
              />
            </div>

            {slotType === "article" && (
              <div>
                <Label>绑定上游文稿（可选）</Label>
                <select
                  value={submissionId}
                  onChange={(e) => setSubmissionId(e.target.value)}
                  className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                >
                  <option value="">暂不绑定</option>
                  {(subsQuery.data ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      [{s.status === "text_locked" ? "定稿" : s.status}] {s.title} — {s.author_name}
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
                  <option value="">未指派</option>
                  {(membersQuery.data ?? []).map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.display_name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <Label>预检规则方案</Label>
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
              <div className="flex flex-wrap items-center gap-4 pt-1 text-sm">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={suppressPg}
                    onChange={(e) => setSuppressPg(e.target.checked)}
                  />
                  合刊时移除母版 {"{{PAGE}}"} 占位符（占页不印码，无白块遮挡）
                </label>
                {slotType === "article" && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeToc}
                      onChange={(e) => setIncludeToc(e.target.checked)}
                    />
                    进入全刊目录
                  </label>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setAddSlotOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createSlotMutation.isPending}>
                确认添加
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
