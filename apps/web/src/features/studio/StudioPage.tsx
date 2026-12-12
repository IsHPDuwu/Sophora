import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as pdfjsLib from "pdfjs-dist";
import { Stage, Layer, Rect, Text as KonvaText } from "react-konva";
import type { KonvaEventObject } from "konva/lib/Node";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Eye,
  FileText,
  FileUp,
  FolderArchive,
  Layers2,
  Loader2,
  MessageSquareWarning,
  MousePointer2,
  Package,
  Paintbrush,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  ShieldAlert,
  SquarePen,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, uploadToPresignedUrl, type Schemas } from "@/lib/api";
import {
  cn,
  formatDateTime,
  formatSlotPageRange,
  getSlotPipelineStage,
  getSpreadModeBadge,
  SLOT_TYPE_LABELS,
} from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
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
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  usePanelRef,
} from "@/components/ui/resizable";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

type SlotItem = Schemas["SlotResponse"];
type QueueTab = "mine" | "proofreading" | "failed" | "all";

interface DraftBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function StudioPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const {
    user,
    activeIssueId,
    viewerZoom,
    setViewerZoom,
    viewerTool,
    setViewerTool,
    viewerDiffOpacity,
    setViewerDiffOpacity,
    viewerShowPreflightBoxes,
    setViewerShowPreflightBoxes,
    viewerShowAnnotations,
    setViewerShowAnnotations,
  } = useAppStore();
  const roles = useActiveRoles();

  const isChief = roles.has("chief_editor");
  const isDesigner = roles.has("designer");
  const isProofreader = roles.has("proofreader");
  const canUpload = isChief || isDesigner;
  const canAnnotate = isChief || isProofreader || roles.has("text_editor");
  const canMarkFixed = isChief || isDesigner;
  const canVerify = isChief || isProofreader;

  // Smart default queue filter by role (overridden by ?tab= or ?slotId=)
  const computeDefaultTab = (): QueueTab => {
    const paramTab = searchParams.get("tab") as QueueTab | null;
    if (paramTab && ["mine", "proofreading", "failed", "all"].includes(paramTab)) {
      return paramTab;
    }
    if (searchParams.get("slotId")) return "all";
    if (isDesigner && !isProofreader && !isChief) return "mine";
    if (isProofreader && !isDesigner && !isChief) return "proofreading";
    return "all";
  };

  const [queueTab, setQueueTab] = useState<QueueTab>(computeDefaultTab);
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(
    () => searchParams.get("slotId")
  );
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const queuePanelRef = usePanelRef();

  // Proofing state
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(null);
  const [compareDeliveryId, setCompareDeliveryId] = useState<string>("");
  const [pageNumber, setPageNumber] = useState<number>(() =>
    Math.max(1, Number(searchParams.get("page") || 1) || 1)
  );
  const [numPages, setNumPages] = useState(1);
  const [canvasSize, setCanvasSize] = useState({ width: 580, height: 820 });
  const [activeFindingIdx, setActiveFindingIdx] = useState<number | null>(() =>
    searchParams.get("finding") !== null ? Number(searchParams.get("finding")) : null
  );
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"preflight" | "annotations">("annotations");

  // Drawing annotation state
  const [isDrawing, setIsDrawing] = useState(false);
  const [drawStart, setDrawStart] = useState<{ x: number; y: number } | null>(null);
  const [draftBox, setDraftBox] = useState<DraftBox | null>(null);
  const [newComment, setNewComment] = useState("");

  // Upload & Dropzone state
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [sourceType, setSourceType] = useState<"pdf" | "indd_archive">("pdf");
  const [checkedAnnIds, setCheckedAnnIds] = useState<string[]>([]);
  const [dragOverCanvas, setDragOverCanvas] = useState(false);

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Sync URL ?tab= / ?slotId= / ?page= / ?finding=
  useEffect(() => {
    const pSlot = searchParams.get("slotId");
    const pTab = searchParams.get("tab") as QueueTab | null;
    const pPage = searchParams.get("page");
    const pFinding = searchParams.get("finding");

    if (pSlot && pSlot !== selectedSlotId) {
      setSelectedSlotId(pSlot);
    }
    if (pTab && ["mine", "proofreading", "failed", "all"].includes(pTab)) {
      setQueueTab(pTab);
    }
    if (pPage) {
      const parsed = Math.max(1, Number(pPage) || 1);
      setPageNumber(parsed);
    }
    if (pFinding !== null) {
      setActiveFindingIdx(Number(pFinding));
      setInspectorTab("preflight");
    }
  }, [searchParams]);

  // All slots in active issue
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

  const allSlots = slotsQuery.data ?? [];

  const mineSlots = useMemo(
    () => allSlots.filter((s) => s.designer_id === user?.id),
    [allSlots, user?.id]
  );
  const proofreadingSlots = useMemo(
    () =>
      allSlots.filter(
        (s) => s.status === "in_proofreading" || s.status === "layout_revision"
      ),
    [allSlots]
  );
  const failedSlots = useMemo(
    () => allSlots.filter((s) => s.status === "preflight_failed"),
    [allSlots]
  );

  const visibleSlots = useMemo(() => {
    if (queueTab === "mine") return mineSlots;
    if (queueTab === "proofreading") return proofreadingSlots;
    if (queueTab === "failed") return failedSlots;
    return allSlots;
  }, [queueTab, mineSlots, proofreadingSlots, failedSlots, allSlots]);

  const activeSlot: SlotItem | null = useMemo(() => {
    if (selectedSlotId) {
      const found = allSlots.find((s) => s.id === selectedSlotId);
      if (found) return found;
    }
    return visibleSlots[0] ?? allSlots[0] ?? null;
  }, [selectedSlotId, allSlots, visibleSlots]);

  const activeSlotId = activeSlot?.id ?? null;

  // Reset per-slot transient proofing state when switching slots
  useEffect(() => {
    setSelectedDeliveryId(null);
    setCompareDeliveryId("");
    setDraftBox(null);
    setNewComment("");
    setActiveAnnotationId(null);
    if (!searchParams.get("page")) {
      setPageNumber(1);
    }
    if (searchParams.get("finding") === null) {
      setActiveFindingIdx(null);
    }
  }, [activeSlotId]);

  const selectSlot = (slot: SlotItem) => {
    setSelectedSlotId(slot.id);
    const next = new URLSearchParams(searchParams);
    next.set("slotId", slot.id);
    next.delete("page");
    next.delete("finding");
    setSearchParams(next, { replace: true });
  };

  // Deliveries of active slot
  const deliveriesQuery = useQuery({
    queryKey: ["slot-deliveries", activeSlotId],
    enabled: Boolean(activeSlotId),
    refetchInterval: () => (activeSlot?.status === "preflight_running" ? 2000 : false),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/slots/{slot_id}/deliveries", {
        params: { path: { slot_id: activeSlotId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const deliveries = deliveriesQuery.data ?? [];
  const activeDelivery =
    deliveries.find((d) => d.id === selectedDeliveryId) ?? deliveries[0] ?? null;
  const compareDelivery = deliveries.find((d) => d.id === compareDeliveryId) ?? null;

  useEffect(() => {
    if (deliveries.length > 0 && !deliveries.some((d) => d.id === selectedDeliveryId)) {
      setSelectedDeliveryId(deliveries[0].id);
    }
  }, [deliveries, selectedDeliveryId]);

  // Annotations of active delivery
  const annotationsQuery = useQuery({
    queryKey: ["delivery-annotations", activeDelivery?.id],
    enabled: Boolean(activeDelivery?.id),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/deliveries/{delivery_id}/annotations", {
        params: { path: { delivery_id: activeDelivery!.id } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const findings = (activeDelivery?.preflight_report ?? []) as Array<{
    rule_code?: string;
    rule_name?: string;
    level?: string;
    page?: number | null;
    location?: string;
    bbox?: number[] | null;
    message?: string;
    suggestion?: string;
  }>;

  const thumbs = (activeDelivery?.thumbnails_meta ?? []) as Array<{
    page?: number;
    url?: string;
  }>;

  const annotations = annotationsQuery.data ?? [];
  const openAnnotations = annotations.filter((a) => a.status === "open");
  const unresolvedCount = annotations.filter((a) => a.status !== "verified").length;

  // Smartly pick inspector tab when delivery loads
  useEffect(() => {
    if (!activeDelivery) return;
    if (searchParams.get("finding") !== null) {
      setInspectorTab("preflight");
    } else if (!activeDelivery.preflight_passed && findings.length > 0) {
      setInspectorTab("preflight");
    } else {
      setInspectorTab("annotations");
    }
  }, [activeDelivery?.id]);

  // Render main PDF page via PDF.js
  useEffect(() => {
    let cancelled = false;
    const pdfUrl = activeDelivery?.normalized_pdf_url;
    if (!pdfUrl || !mainCanvasRef.current) return;

    const loadingTask = pdfjsLib.getDocument({ url: pdfUrl, withCredentials: false });
    loadingTask.promise
      .then(async (pdf) => {
        if (cancelled) return;
        setNumPages(pdf.numPages);
        const clampedPage = Math.min(Math.max(1, pageNumber), pdf.numPages);
        if (clampedPage !== pageNumber) setPageNumber(clampedPage);
        const page = await pdf.getPage(clampedPage);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1.2 * viewerZoom });
        const canvas = mainCanvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        setCanvasSize({ width: canvas.width, height: canvas.height });
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(`PDF 渲染失败：${String(err)}`);
        }
      });

    return () => {
      cancelled = true;
      loadingTask.destroy().catch(() => {});
    };
  }, [activeDelivery?.normalized_pdf_url, pageNumber, viewerZoom]);

  // Render translucent Diff Overlay comparison version
  useEffect(() => {
    let cancelled = false;
    const diffUrl = compareDelivery?.normalized_pdf_url;
    if (!diffUrl || !diffCanvasRef.current) return;

    const loadingTask = pdfjsLib.getDocument({ url: diffUrl, withCredentials: false });
    loadingTask.promise
      .then(async (pdf) => {
        if (cancelled) return;
        const clampedPage = Math.min(Math.max(1, pageNumber), pdf.numPages);
        const page = await pdf.getPage(clampedPage);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1.2 * viewerZoom });
        const canvas = diffCanvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      loadingTask.destroy().catch(() => {});
    };
  }, [compareDelivery?.normalized_pdf_url, pageNumber, viewerZoom]);

  const invalidateAll = () => {
    queryClient.invalidateQueries({ queryKey: ["issue-slots", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
    queryClient.invalidateQueries({ queryKey: ["issues"] });
    if (activeSlotId) {
      queryClient.invalidateQueries({ queryKey: ["slot-deliveries", activeSlotId] });
      queryClient.invalidateQueries({ queryKey: ["slot-detail", activeSlotId] });
    }
    if (activeDelivery?.id) {
      queryClient.invalidateQueries({ queryKey: ["delivery-annotations", activeDelivery.id] });
    }
  };

  // Upload delivery mutation (supports both dropzone instant upload and dialog with annotation checklist)
  const uploadMutation = useMutation({
    mutationFn: async (opts: {
      file: File;
      type: "pdf" | "indd_archive";
      resolveAnnIds: string[];
    }) => {
      if (!activeSlot) throw new Error("未选择版面坑位");
      const contentType =
        opts.type === "pdf" ? "application/pdf" : opts.file.type || "application/zip";
      const initResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/init", {
        params: { path: { slot_id: activeSlot.id } },
        body: {
          filename: opts.file.name,
          source_type: opts.type,
          content_type: contentType,
        },
      });
      if (initResp.error || !initResp.data) {
        throw new Error(extractErrorMessage(initResp.error, "申请直传签名失败"));
      }
      await uploadToPresignedUrl(initResp.data.upload_url, opts.file, contentType);
      const compResp = await apiClient.POST("/api/v1/slots/{slot_id}/deliveries/complete", {
        params: { path: { slot_id: activeSlot.id } },
        body: {
          version_num: initResp.data.version_num,
          source_type: opts.type,
          source_file_key: initResp.data.file_key,
        },
      });
      if (compResp.error || !compResp.data) {
        throw new Error(extractErrorMessage(compResp.error, "触发沙箱体检失败"));
      }
      if (opts.resolveAnnIds.length > 0) {
        await Promise.allSettled(
          opts.resolveAnnIds.map((annId) =>
            apiClient.PATCH("/api/v1/annotations/{annotation_id}", {
              params: { path: { annotation_id: annId } },
              body: { status: "fixed" },
            })
          )
        );
      }
      return { delivery: compResp.data, resolvedCount: opts.resolveAnnIds.length };
    },
    onSuccess: ({ delivery, resolvedCount }) => {
      toast.success(
        `v${delivery.version_num} 已上传并进入无网沙箱体检` +
          (resolvedCount > 0 ? `，已同步标为已修改 ${resolvedCount} 条批注` : "")
      );
      setUploadDialogOpen(false);
      setUploadFile(null);
      setCheckedAnnIds([]);
      setSelectedDeliveryId(delivery.id);
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createAnnotationMutation = useMutation({
    mutationFn: async () => {
      if (!activeDelivery || !draftBox || !newComment.trim()) {
        throw new Error("请先在画布拉框并输入校对修改意见");
      }
      const { data, error } = await apiClient.POST("/api/v1/deliveries/{delivery_id}/annotations", {
        params: { path: { delivery_id: activeDelivery.id } },
        body: {
          page_number: pageNumber,
          bbox: draftBox,
          comment: newComment.trim(),
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已添加坐标定位批注");
      setDraftBox(null);
      setNewComment("");
      setViewerTool("pan");
      setInspectorTab("annotations");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const updateAnnStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: "open" | "fixed" | "verified" }) => {
      const { data, error } = await apiClient.PATCH("/api/v1/annotations/{annotation_id}", {
        params: { path: { annotation_id: id } },
        body: { status },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("批注状态已流转");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const approveMutation = useMutation({
    mutationFn: async (force: boolean) => {
      if (!activeSlotId) throw new Error("未选择坑位");
      const { data, error } = await apiClient.POST("/api/v1/slots/{slot_id}/approve", {
        params: { path: { slot_id: activeSlotId }, query: { force } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已签发版面过审（Approved）并永久归档源包");
      invalidateAll();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const rerunPreflightMutation = useMutation({
    mutationFn: async () => {
      if (!activeDelivery) return;
      const { error } = await apiClient.POST("/api/v1/deliveries/{delivery_id}/rerun-preflight", {
        params: { path: { delivery_id: activeDelivery.id } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已重新提交无网沙箱体检");
      invalidateAll();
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

  const handleDroppedFile = (file: File) => {
    if (!canUpload) {
      toast.error("当前账号无上传版面权限");
      return;
    }
    const isPdf = file.name.toLowerCase().endsWith(".pdf");
    const inferredType: "pdf" | "indd_archive" = isPdf ? "pdf" : "indd_archive";
    // If there are open annotations on current delivery, open dialog so designer can check off fixed items!
    if (openAnnotations.length > 0) {
      setSourceType(inferredType);
      setUploadFile(file);
      setCheckedAnnIds(openAnnotations.map((a) => a.id));
      setUploadDialogOpen(true);
    } else {
      uploadMutation.mutate({ file, type: inferredType, resolveAnnIds: [] });
    }
  };

  // Konva drawing handlers
  const handleStageMouseDown = (e: KonvaEventObject<MouseEvent>) => {
    if (viewerTool !== "annotate" || !canAnnotate) return;
    const pos = e.target.getStage()?.getPointerPosition();
    if (!pos) return;
    const nx = pos.x / canvasSize.width;
    const ny = pos.y / canvasSize.height;
    setIsDrawing(true);
    setDrawStart({ x: nx, y: ny });
    setDraftBox({ x: nx, y: ny, w: 0.01, h: 0.01 });
  };

  const handleStageMouseMove = (e: KonvaEventObject<MouseEvent>) => {
    if (!isDrawing || !drawStart) return;
    const pos = e.target.getStage()?.getPointerPosition();
    if (!pos) return;
    const nx = Math.max(0, Math.min(1, pos.x / canvasSize.width));
    const ny = Math.max(0, Math.min(1, pos.y / canvasSize.height));
    setDraftBox({
      x: Math.min(drawStart.x, nx),
      y: Math.min(drawStart.y, ny),
      w: Math.max(0.01, Math.abs(nx - drawStart.x)),
      h: Math.max(0.01, Math.abs(ny - drawStart.y)),
    });
  };

  const handleStageMouseUp = () => {
    if (isDrawing) setIsDrawing(false);
  };

  const toggleQueuePanel = () => {
    const panel = queuePanelRef.current;
    if (!panel) return;
    if (panel.isCollapsed()) {
      panel.expand();
      setQueueCollapsed(false);
    } else {
      panel.collapse();
      setQueueCollapsed(true);
    }
  };

  const pageFindings = findings.filter((f) => f.bbox && (f.page ?? 1) === pageNumber);
  const pageAnnotations = annotations.filter((a) => a.page_number === pageNumber);
  const readyToApprove = Boolean(
    activeDelivery?.preflight_passed &&
      unresolvedCount === 0 &&
      activeSlot &&
      activeSlot.status !== "approved"
  );

  if (!activeIssueId) {
    return (
      <div className="h-full flex items-center justify-center p-8">
        <div className="max-w-md rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
          <Paintbrush className="h-9 w-9 mx-auto text-primary/70" />
          <div className="font-editorial text-xl font-bold">尚未选择在编刊期</div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            请从顶部双下拉面包屑栏切换或新建刊期，即可进入一体化「排版与看样校对台」。
          </p>
          <Button size="sm" asChild>
            <Link to="/flatplan">前往电子落版总控台</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <ResizablePanelGroup
        storageId="sophora-studio-outer"
        orientation="horizontal"
        className="flex-1 min-h-0"
      >
        {/* Left Pane: Smart Role Queue (default 22%, collapsible to pure canvas proofing mode) */}
        <ResizablePanel
          id="studio-queue"
          panelRef={queuePanelRef}
          defaultSize="22%"
          minSize="15%"
          maxSize="35%"
          collapsible
          collapsedSize="0%"
          onResize={(sz) => setQueueCollapsed(sz.asPercentage < 2)}
          className="flex flex-col bg-card/60 border-r border-border/40"
        >
          {/* Queue Header & Role Filter Capsules */}
          <div className="p-2.5 border-b border-border space-y-2 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-editorial font-bold flex items-center gap-1.5">
                <Paintbrush className="h-3.5 w-3.5 text-primary" />
                排版与校对队列
              </span>
              <Link
                to="/assets"
                className="inline-flex items-center gap-1 text-[10px] text-primary hover:underline"
                title="前往下载官方 InDesign 母版与授权字体"
              >
                <FolderArchive className="h-3 w-3" /> 母版库
              </Link>
            </div>
            <div className="grid grid-cols-2 gap-1">
              {[
                { k: "mine" as const, label: "指派给我", count: mineSlots.length },
                { k: "proofreading" as const, label: "待二校/核验", count: proofreadingSlots.length },
                { k: "failed" as const, label: "体检拦截", count: failedSlots.length },
                { k: "all" as const, label: "全刊全部", count: allSlots.length },
              ].map((tab) => (
                <button
                  key={tab.k}
                  type="button"
                  onClick={() => setQueueTab(tab.k)}
                  className={cn(
                    "flex items-center justify-between rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                    queueTab === tab.k
                      ? "bg-primary text-primary-foreground shadow-2xs"
                      : "bg-secondary/70 text-muted-foreground hover:text-foreground hover:bg-secondary"
                  )}
                >
                  <span className="truncate">{tab.label}</span>
                  <span className="font-mono text-[10px] opacity-85 ml-1">{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Slot Card Stream */}
          <div className="flex-1 overflow-y-auto divide-y divide-border/70">
            {visibleSlots.length === 0 ? (
              <div className="p-6 text-center space-y-2.5">
                <CheckCircle2 className="h-7 w-7 mx-auto text-emerald-600/70" />
                <div className="text-xs font-medium">当前视角暂无待处理坑位</div>
                {queueTab !== "all" && allSlots.length > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setQueueTab("all")}
                  >
                    查看全刊全部 ({allSlots.length})
                  </Button>
                )}
              </div>
            ) : (
              visibleSlots.map((slot) => {
                const stage = getSlotPipelineStage(slot);
                const spreadBadge = getSpreadModeBadge(slot);
                const isSelected = activeSlotId === slot.id;
                return (
                  <div
                    key={slot.id}
                    onClick={() => selectSlot(slot)}
                    className={cn(
                      "px-3 py-2.5 transition-colors cursor-pointer space-y-1.5",
                      isSelected
                        ? "bg-accent/75 border-l-2 border-primary"
                        : "hover:bg-secondary/45"
                    )}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Badge variant="outline" className="font-mono text-[10px] px-1.5 py-0 shrink-0">
                          {formatSlotPageRange(slot)}
                        </Badge>
                        <span className="text-xs font-semibold truncate">{slot.section_name}</span>
                      </div>
                      {slot.submission_id && slot.submission_has_bundle && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDownloadBundle(slot.submission_id!);
                          }}
                          className="rounded p-1 text-primary hover:bg-primary/15 shrink-0 cursor-pointer"
                          title="一键下载《排版素材包》ZIP"
                        >
                          <Package className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="text-[11px] text-muted-foreground truncate flex items-center gap-1.5">
                      <span className="truncate">
                        {slot.submission_title
                          ? `《${slot.submission_title}》`
                          : `${SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type} · ${slot.effective_pages ?? slot.expected_pages}P`}
                      </span>
                      {spreadBadge && (
                        <span
                          title={spreadBadge.title}
                          className={cn(
                            "shrink-0 rounded px-1 py-0 text-[9px] font-medium leading-4",
                            spreadBadge.className
                          )}
                        >
                          {spreadBadge.label}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-1.5 pt-0.5">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium truncate",
                          stage.badgeClass
                        )}
                      >
                        <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", stage.dotClass)} />
                        <span className="truncate">{stage.label}</span>
                      </span>

                      <div className="flex items-center gap-1.5 font-mono text-[10px] shrink-0">
                        {slot.preflight_error_count > 0 && (
                          <span className="text-red-600 font-bold">E{slot.preflight_error_count}</span>
                        )}
                        {slot.open_annotations_count > 0 && (
                          <span className="text-amber-600 font-bold inline-flex items-center gap-0.5">
                            <MessageSquareWarning className="h-2.5 w-2.5" />
                            {slot.open_annotations_count}
                          </span>
                        )}
                        {slot.latest_delivery && (
                          <span className="text-muted-foreground">
                            v{slot.latest_delivery.version_num}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </ResizablePanel>

        <ResizableHandle />

        {/* Right Pane: Integrated Layout Delivery & Proofing Workspace (default 78%) */}
        <ResizablePanel
          id="studio-workspace"
          defaultSize="78%"
          minSize="55%"
          className="flex flex-col min-w-0 overflow-hidden"
        >
          {!activeSlot ? (
            <div className="flex-1 flex items-center justify-center p-8">
              <div className="max-w-md text-center space-y-3 rounded-2xl border border-dashed border-border bg-card p-8">
                <Eye className="h-8 w-8 mx-auto text-muted-foreground/50" />
                <div className="font-editorial text-lg font-bold">当前刊期尚未配置版面坑位</div>
                <p className="text-xs text-muted-foreground">
                  先前往「电子落版总控台」一键套用标准刊期骨架或手动添加坑位。
                </p>
                <Button size="sm" asChild>
                  <Link to="/flatplan">前往电子落版总控台</Link>
                </Button>
              </div>
            </div>
          ) : (
            <>
              {/* Top Integrated Role-Aware Action Bar */}
              <div className="min-h-12 px-3 py-1.5 border-b border-border bg-card flex flex-wrap items-center justify-between gap-2 shrink-0">
                {/* Left: Queue Toggle + Slot Identity + Version & Overlay Switches */}
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7 shrink-0"
                    onClick={toggleQueuePanel}
                    title={queueCollapsed ? "展开左侧队列" : "收起左侧队列（纯画布看样模式）"}
                  >
                    {queueCollapsed ? (
                      <PanelLeftOpen className="h-4 w-4" />
                    ) : (
                      <PanelLeftClose className="h-4 w-4" />
                    )}
                  </Button>

                  <Badge variant="outline" className="font-mono text-[11px] shrink-0">
                    {formatSlotPageRange(activeSlot)}
                  </Badge>
                  <span className="font-editorial font-bold text-sm truncate max-w-[14rem]">
                    {activeSlot.section_name}
                  </span>
                  {(() => {
                    const sb = getSpreadModeBadge(activeSlot);
                    return sb ? (
                      <span
                        title={sb.title}
                        className={cn(
                          "hidden xl:inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium shrink-0",
                          sb.className
                        )}
                      >
                        {sb.label}
                      </span>
                    ) : null;
                  })()}

                  {deliveries.length > 0 && (
                    <select
                      value={activeDelivery?.id ?? ""}
                      onChange={(e) => setSelectedDeliveryId(e.target.value)}
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs font-mono"
                      title="切换交付版本"
                    >
                      {deliveries.map((d) => (
                        <option key={d.id} value={d.id}>
                          v{d.version_num} ({d.preflight_passed ? "通过" : "拦截"})
                        </option>
                      ))}
                    </select>
                  )}

                  {/* v1 vs v2 Diff Overlay Controls */}
                  {deliveries.length > 1 && (
                    <div className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2 h-7">
                      <Layers2 className="h-3.5 w-3.5 text-primary shrink-0" />
                      <select
                        value={compareDeliveryId}
                        onChange={(e) => setCompareDeliveryId(e.target.value)}
                        className="text-xs bg-transparent focus:outline-none"
                        title="开启新旧版本叠图对比"
                      >
                        <option value="">叠图对比: 关</option>
                        {deliveries
                          .filter((d) => d.id !== activeDelivery?.id)
                          .map((d) => (
                            <option key={d.id} value={d.id}>
                              叠图 v{d.version_num}
                            </option>
                          ))}
                      </select>
                      {compareDelivery && (
                        <input
                          type="range"
                          min={0.1}
                          max={0.9}
                          step={0.05}
                          value={viewerDiffOpacity}
                          onChange={(e) => setViewerDiffOpacity(Number(e.target.value))}
                          className="w-14 accent-primary"
                          title={`叠图透明度 ${Math.round(viewerDiffOpacity * 100)}%`}
                        />
                      )}
                    </div>
                  )}

                  {/* Sandbox Red-Box Overlay Toggle */}
                  {activeDelivery && (
                    <button
                      type="button"
                      onClick={() => setViewerShowPreflightBoxes(!viewerShowPreflightBoxes)}
                      className={cn(
                        "h-7 rounded-md border px-2 text-[11px] inline-flex items-center gap-1 transition-colors cursor-pointer",
                        viewerShowPreflightBoxes
                          ? "border-red-300 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                          : "border-border bg-background text-muted-foreground hover:text-foreground"
                      )}
                      title="切换沙箱体检红框叠加层"
                    >
                      <ShieldAlert className="h-3 w-3" />
                      红框 ({pageFindings.length})
                    </button>
                  )}
                </div>

                {/* Right: Role-Aware Actions (Designer & Proofreader/Chief) */}
                <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                  {/* Designer: Download Bundle */}
                  {activeSlot.submission_id && activeSlot.submission_has_bundle ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => handleDownloadBundle(activeSlot.submission_id!)}
                    >
                      <Package className="h-3.5 w-3.5 text-primary" /> 下载素材包
                    </Button>
                  ) : activeSlot.submission_id ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => navigate(`/submissions?submissionId=${activeSlot.submission_id}`)}
                    >
                      <FileText className="h-3.5 w-3.5" /> 查看文稿
                    </Button>
                  ) : null}

                  {/* Designer / Chief: Upload / Update Layout */}
                  {canUpload && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => {
                        setUploadFile(null);
                        setSourceType("pdf");
                        setCheckedAnnIds(openAnnotations.map((a) => a.id));
                        setUploadDialogOpen(true);
                      }}
                    >
                      <FileUp className="h-3.5 w-3.5" />{" "}
                      {activeDelivery ? "上传新版" : "上传版面"}
                    </Button>
                  )}

                  {/* Proofreader / Chief: Box Annotate Mode Toggle */}
                  {activeDelivery && canAnnotate && (
                    <div className="inline-flex rounded-md border border-border overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setViewerTool("pan")}
                        className={cn(
                          "px-2 h-7 text-xs inline-flex items-center gap-1 cursor-pointer",
                          viewerTool === "pan"
                            ? "bg-primary text-primary-foreground"
                            : "bg-background hover:bg-secondary"
                        )}
                      >
                        <MousePointer2 className="h-3 w-3" /> 浏览
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewerTool("annotate")}
                        className={cn(
                          "px-2 h-7 text-xs inline-flex items-center gap-1 cursor-pointer",
                          viewerTool === "annotate"
                            ? "bg-primary text-primary-foreground"
                            : "bg-background hover:bg-secondary"
                        )}
                      >
                        <SquarePen className="h-3 w-3" /> 框选批注
                      </button>
                    </div>
                  )}

                  {/* Chief: Approve Slot */}
                  {isChief && activeDelivery && activeSlot.status !== "approved" && (
                    <Button
                      size="sm"
                      className={cn(
                        "h-7 text-xs",
                        readyToApprove
                          ? "bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm"
                          : ""
                      )}
                      variant={readyToApprove ? "default" : "secondary"}
                      disabled={approveMutation.isPending}
                      onClick={() => approveMutation.mutate(!activeDelivery.preflight_passed)}
                      title={
                        readyToApprove
                          ? "体检通过且所有批注已核验，可立即签发过审"
                          : "仍有未通过体检项或未核验批注，点击将按主编特权签发"
                      }
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> 签发过审
                    </Button>
                  )}
                  {activeSlot.status === "approved" && (
                    <Badge variant="success" className="h-7 px-2.5 text-xs">
                      <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> 已过审 · 可合刊
                    </Badge>
                  )}
                </div>
              </div>

              {/* Inner Resizable Split: Center Canvas (68%) | Right Preflight & Annotations (32%) */}
              <ResizablePanelGroup
                storageId="sophora-studio-inner"
                orientation="horizontal"
                className="flex-1 min-h-0"
              >
                {/* Center Canvas / Dropzone Area (default 68%) */}
                <ResizablePanel
                  id="studio-canvas"
                  defaultSize="68%"
                  minSize="42%"
                  className="flex flex-col min-w-0 relative overflow-hidden"
                >
                  <div
                    onDragOver={(e) => {
                      if (!canUpload) return;
                      e.preventDefault();
                      setDragOverCanvas(true);
                    }}
                    onDragLeave={(e) => {
                      if (e.currentTarget === e.target) setDragOverCanvas(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverCanvas(false);
                      const f = e.dataTransfer.files?.[0];
                      if (f) handleDroppedFile(f);
                    }}
                    className="flex-1 flex flex-col min-h-0 relative"
                  >
                    {/* Drag-and-Drop Overlay for Overwriting v2 onto existing canvas */}
                    {dragOverCanvas && canUpload && (
                      <div className="absolute inset-0 z-30 bg-primary/12 backdrop-blur-[2px] border-2 border-dashed border-primary m-3 rounded-2xl flex flex-col items-center justify-center gap-2 pointer-events-none">
                        <CloudUpload className="h-12 w-12 text-primary animate-bounce" />
                        <div className="font-editorial font-bold text-lg text-primary">
                          松开鼠标即刻上传 {activeDelivery ? `v${activeDelivery.version_num + 1}` : "v1"} 并触发沙箱体检
                        </div>
                        <div className="text-xs text-muted-foreground">
                          支持标准印刷 PDF 与 .indd 打包文件
                        </div>
                      </div>
                    )}

                    {/* Case A: Preflight Running */}
                    {activeSlot.status === "preflight_running" ? (
                      <div className="flex-1 flatplan-grid flex items-center justify-center p-8">
                        <div className="max-w-md rounded-2xl border border-sky-200 dark:border-sky-900 bg-card p-8 text-center space-y-3 shadow-sm">
                          <Loader2 className="h-10 w-10 mx-auto text-sky-600 animate-spin" />
                          <div className="font-editorial text-lg font-bold">
                            无网 Docker 沙箱正在深度体检...
                          </div>
                          <p className="text-xs text-muted-foreground leading-relaxed">
                            正在提取 PDF 几何出血盒、字体嵌入状态、CMYK/DPI 分辨率并执行防跨图跳读检测，结果将在数秒内自动渲染至画布。
                          </p>
                        </div>
                      </div>
                    ) : !activeDelivery ? (
                      /* Case B: Undelivered Slot -> Atmospheric Full-Canvas Dropzone */
                      <div className="flex-1 flatplan-grid flex items-center justify-center p-6 overflow-y-auto">
                        <div className="w-full max-w-xl space-y-4">
                          {activeSlot.slot_type === "article" &&
                            activeSlot.submission_id &&
                            activeSlot.submission_status !== "text_locked" && (
                              <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/80 dark:bg-amber-950/30 p-3.5 text-xs text-amber-800 dark:text-amber-300 flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2">
                                  <AlertTriangle className="h-4 w-4 shrink-0" />
                                  <span>
                                    绑定文稿《{activeSlot.submission_title}》仍在三审中，尚未终审定稿打包。
                                  </span>
                                </div>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs shrink-0"
                                  onClick={() =>
                                    navigate(`/submissions?submissionId=${activeSlot.submission_id}`)
                                  }
                                >
                                  去审稿
                                </Button>
                              </div>
                            )}

                          <label
                            className={cn(
                              "flex flex-col items-center justify-center rounded-2xl border-2 border-dashed bg-card/90 p-10 text-center transition-all shadow-xs",
                              canUpload
                                ? "cursor-pointer hover:border-primary/70 hover:bg-accent/25"
                                : "opacity-80",
                              dragOverCanvas ? "border-primary bg-primary/10" : "border-border"
                            )}
                          >
                            <div className="h-14 w-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4">
                              <CloudUpload className="h-7 w-7" />
                            </div>
                            <div className="font-editorial text-lg font-bold">
                              {activeSlot.section_name} · 尚未交付版面
                            </div>
                            <p className="text-xs text-muted-foreground mt-1.5 max-w-md leading-relaxed">
                              {canUpload
                                ? "将印刷级 .pdf 或 .indd 打包压缩包拖拽至此处，或点击选择文件上传；落地后自动运行无网沙箱印前体检并生成高清看样图。"
                                : "等待美编上传首版 PDF 交付物，通过沙箱体检后将自动进入看样校对流程。"}
                            </p>
                            <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-[11px] font-mono text-muted-foreground">
                              <Badge variant="secondary">
                                {formatSlotPageRange(activeSlot)} · 预计{" "}
                                {activeSlot.effective_pages ?? activeSlot.expected_pages}P
                              </Badge>
                              {activeSlot.delivery_structure_mode === "p1_blank_p2_cond_cover" && (
                                <Badge variant="outline">
                                  跨页规范：需上传 {activeSlot.expected_pages + 2}P（P1 留空 + P2 封面 + {activeSlot.expected_pages}P 正文）
                                </Badge>
                              )}
                              {activeSlot.designer_name && (
                                <Badge variant="outline">美编：{activeSlot.designer_name}</Badge>
                              )}
                              {activeSlot.preflight_profile_name && (
                                <Badge variant="outline">方案：{activeSlot.preflight_profile_name}</Badge>
                              )}
                            </div>
                            {canUpload && (
                              <input
                                type="file"
                                className="hidden"
                                accept=".pdf,.zip,.indd,application/pdf"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) handleDroppedFile(f);
                                  e.target.value = "";
                                }}
                              />
                            )}
                          </label>

                          {activeSlot.submission_id && activeSlot.submission_has_bundle && (
                            <div className="rounded-xl border border-primary/25 bg-card p-3.5 flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="text-xs font-semibold text-primary">
                                  第一步：下载定稿《排版素材包》
                                </div>
                                <div className="text-[11px] text-muted-foreground truncate">
                                  《{activeSlot.submission_title}》· 内含纯净正文文本与全量高清原图
                                </div>
                              </div>
                              <Button
                                size="sm"
                                className="h-8 text-xs shrink-0"
                                onClick={() => handleDownloadBundle(activeSlot.submission_id!)}
                              >
                                <Package className="h-3.5 w-3.5" /> 下载 ZIP
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                    ) : (
                      /* Case C: Delivered Slot -> PDF.js + Konva Proofing Canvas */
                      <>
                        {/* Compact Canvas Sub-Toolbar (Page Switcher / Zoom / Layer Checkboxes / Rerun) */}
                        <div className="h-9 px-3 border-b border-border/70 bg-card/70 flex items-center justify-between gap-2 text-xs shrink-0 overflow-x-auto">
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-6 w-6"
                              disabled={pageNumber <= 1}
                              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                            >
                              <ChevronLeft className="h-3.5 w-3.5" />
                            </Button>
                            <div className="flex items-center gap-1">
                              {Array.from({ length: numPages }, (_, i) => i + 1).map((pNum) => {
                                const pErr = findings.filter(
                                  (f) => f.level === "ERROR" && (f.page ?? 1) === pNum
                                ).length;
                                const pAnn = annotations.filter(
                                  (a) => a.page_number === pNum && a.status !== "verified"
                                ).length;
                                const isCondSpread =
                                  activeSlot.delivery_structure_mode === "p1_blank_p2_cond_cover";
                                const spreadTag = isCondSpread
                                  ? pNum === 1
                                    ? "留空·剥离"
                                    : pNum === 2
                                      ? activeSlot.includes_p2_cover
                                        ? "封面·保留"
                                        : "封面·跳过"
                                      : pNum === 3
                                        ? "正文起"
                                        : null
                                  : null;
                                const dimmed =
                                  isCondSpread &&
                                  (pNum === 1 || (pNum === 2 && !activeSlot.includes_p2_cover));
                                return (
                                  <button
                                    key={pNum}
                                    type="button"
                                    onClick={() => setPageNumber(pNum)}
                                    className={cn(
                                      "h-6 px-2 rounded font-mono text-[11px] inline-flex items-center gap-1 transition-colors cursor-pointer",
                                      pageNumber === pNum
                                        ? "bg-primary text-primary-foreground font-semibold"
                                        : dimmed
                                          ? "bg-secondary/40 text-muted-foreground/65 hover:text-foreground line-through decoration-muted-foreground/50"
                                          : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                                    )}
                                  >
                                    <span>P{pNum}</span>
                                    {spreadTag && (
                                      <span className="font-sans text-[9px] opacity-85">
                                        {spreadTag}
                                      </span>
                                    )}
                                    {pErr > 0 && (
                                      <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                                    )}
                                    {pAnn > 0 && (
                                      <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-6 w-6"
                              disabled={pageNumber >= numPages}
                              onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
                            >
                              <ChevronRight className="h-3.5 w-3.5" />
                            </Button>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <label className="hidden sm:inline-flex items-center gap-1 text-[11px] text-muted-foreground cursor-pointer">
                              <input
                                type="checkbox"
                                checked={viewerShowAnnotations}
                                onChange={(e) => setViewerShowAnnotations(e.target.checked)}
                              />
                              批注框 ({pageAnnotations.length})
                            </label>
                            <div className="flex items-center gap-0.5">
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-6 w-6"
                                onClick={() => setViewerZoom(viewerZoom - 0.15)}
                              >
                                <ZoomOut className="h-3.5 w-3.5" />
                              </Button>
                              <span className="font-mono text-[11px] w-10 text-center">
                                {Math.round(viewerZoom * 100)}%
                              </span>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-6 w-6"
                                onClick={() => setViewerZoom(viewerZoom + 0.15)}
                              >
                                <ZoomIn className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                            {canUpload && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 px-2 text-[11px]"
                                disabled={rerunPreflightMutation.isPending}
                                onClick={() => rerunPreflightMutation.mutate()}
                              >
                                <RefreshCw className="h-3 w-3" /> 重跑体检
                              </Button>
                            )}
                          </div>
                        </div>

                        {/* Interactive PDF + Konva Scrollable Stage */}
                        <div className="flex-1 overflow-auto flatplan-grid p-4 flex flex-col items-center">
                          {viewerTool === "annotate" && (
                            <div className="mb-2.5">
                              <Badge variant="default" className="text-xs">
                                框选批注模式已开启：按住鼠标左键在版面任意位置拉框写批注
                              </Badge>
                            </div>
                          )}

                          <div
                            className="relative shadow-xl border border-border bg-white select-none shrink-0"
                            style={{ width: canvasSize.width, height: canvasSize.height }}
                          >
                            <canvas ref={mainCanvasRef} className="block" />

                            {compareDelivery && (
                              <canvas
                                ref={diffCanvasRef}
                                className="absolute inset-0 pointer-events-none"
                                style={{
                                  opacity: viewerDiffOpacity,
                                  mixBlendMode: "multiply",
                                  filter: "sepia(1) hue-rotate(190deg) saturate(3)",
                                }}
                              />
                            )}

                            <div
                              className={cn(
                                "absolute inset-0",
                                viewerTool === "annotate" ? "cursor-crosshair" : "cursor-default"
                              )}
                            >
                              <Stage
                                width={canvasSize.width}
                                height={canvasSize.height}
                                onMouseDown={handleStageMouseDown}
                                onMouseMove={handleStageMouseMove}
                                onMouseUp={handleStageMouseUp}
                              >
                                <Layer>
                                  {viewerShowPreflightBoxes &&
                                    pageFindings.map((f, idx) => {
                                      const b = f.bbox!;
                                      const x = b[0] * canvasSize.width;
                                      const y = b[1] * canvasSize.height;
                                      const w = Math.max(8, (b[2] - b[0]) * canvasSize.width);
                                      const h = Math.max(8, (b[3] - b[1]) * canvasSize.height);
                                      const isErr = f.level === "ERROR";
                                      const globalIdx = findings.indexOf(f);
                                      const isFocused = activeFindingIdx === globalIdx;
                                      return (
                                        <Rect
                                          key={`pf-${idx}`}
                                          x={x}
                                          y={y}
                                          width={w}
                                          height={h}
                                          stroke={isErr ? "#dc2626" : "#d97706"}
                                          strokeWidth={isFocused ? 4 : 2}
                                          dash={[7, 4]}
                                          fill={
                                            isErr
                                              ? isFocused
                                                ? "rgba(220, 38, 38, 0.24)"
                                                : "rgba(220, 38, 38, 0.12)"
                                              : "rgba(217, 119, 6, 0.14)"
                                          }
                                        />
                                      );
                                    })}

                                  {viewerShowAnnotations &&
                                    pageAnnotations.map((a, idx) => {
                                      const b = a.bbox as {
                                        x?: number;
                                        y?: number;
                                        w?: number;
                                        h?: number;
                                      };
                                      const x = (b.x ?? 0) * canvasSize.width;
                                      const y = (b.y ?? 0) * canvasSize.height;
                                      const w = (b.w ?? 0.1) * canvasSize.width;
                                      const h = (b.h ?? 0.05) * canvasSize.height;
                                      const color =
                                        a.status === "verified"
                                          ? "#059669"
                                          : a.status === "fixed"
                                            ? "#0284c7"
                                            : "#c23b2b";
                                      const isFocused = activeAnnotationId === a.id;
                                      return (
                                        <Fragment key={a.id}>
                                          <Rect
                                            x={x}
                                            y={y}
                                            width={w}
                                            height={h}
                                            stroke={color}
                                            strokeWidth={isFocused ? 4 : 2}
                                            fill={isFocused ? `${color}38` : `${color}20`}
                                          />
                                          <KonvaText
                                            x={x + 2}
                                            y={Math.max(2, y - 15)}
                                            text={`#${idx + 1} ${a.status.toUpperCase()}`}
                                            fontSize={11}
                                            fontStyle="bold"
                                            fill={color}
                                          />
                                        </Fragment>
                                      );
                                    })}

                                  {draftBox && (
                                    <Rect
                                      x={draftBox.x * canvasSize.width}
                                      y={draftBox.y * canvasSize.height}
                                      width={draftBox.w * canvasSize.width}
                                      height={draftBox.h * canvasSize.height}
                                      stroke="#1f5e4b"
                                      strokeWidth={2.5}
                                      dash={[4, 4]}
                                      fill="rgba(31, 94, 75, 0.18)"
                                    />
                                  )}
                                </Layer>
                              </Stage>
                            </div>
                          </div>

                          {/* Optional Mini Page Thumbnails Strip below canvas for multi-page deliveries */}
                          {thumbs.length > 1 && (
                            <div className="mt-4 flex items-center gap-2 overflow-x-auto max-w-full pb-2">
                              {thumbs.map((th, idx) => {
                                const pNum = th.page ?? idx + 1;
                                return (
                                  <button
                                    key={pNum}
                                    type="button"
                                    onClick={() => setPageNumber(pNum)}
                                    className={cn(
                                      "shrink-0 rounded-md border p-1 bg-card transition-all cursor-pointer",
                                      pageNumber === pNum
                                        ? "border-primary ring-1 ring-primary"
                                        : "border-border opacity-75 hover:opacity-100"
                                    )}
                                  >
                                    <div className="w-12 aspect-[210/297] rounded-xs overflow-hidden bg-white">
                                      {th.url && (
                                        <img
                                          src={th.url}
                                          alt={`P${pNum}`}
                                          className="w-full h-full object-cover"
                                          loading="lazy"
                                        />
                                      )}
                                    </div>
                                    <div className="text-[9px] font-mono text-center mt-0.5">
                                      P{pNum}
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </ResizablePanel>

                <ResizableHandle />

                {/* Right Preflight & Annotations Inspector Pane (default 32%) */}
                <ResizablePanel
                  id="studio-inspector"
                  defaultSize="32%"
                  minSize="20%"
                  maxSize="48%"
                  className="flex flex-col bg-card min-w-0 overflow-hidden"
                >
                  {/* Inline New Annotation Composer when user drew a box */}
                  {draftBox && (
                    <div className="p-3.5 border-b border-border bg-accent/40 space-y-2 shrink-0">
                      <div className="text-xs font-semibold text-primary">
                        新建第 {pageNumber} 页坐标批注
                      </div>
                      <Textarea
                        rows={3}
                        placeholder="请输入给美编的具体修改意见..."
                        value={newComment}
                        onChange={(e) => setNewComment(e.target.value)}
                        autoFocus
                      />
                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setDraftBox(null);
                            setNewComment("");
                          }}
                        >
                          取消框选
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => createAnnotationMutation.mutate()}
                          disabled={createAnnotationMutation.isPending || !newComment.trim()}
                        >
                          提交批注
                        </Button>
                      </div>
                    </div>
                  )}

                  {readyToApprove && isChief && (
                    <div className="p-3 border-b border-emerald-200 dark:border-emerald-900 bg-emerald-50/75 dark:bg-emerald-950/30 flex items-center justify-between gap-2 shrink-0">
                      <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                        体检零错且批注已核验清零
                      </span>
                      <Button
                        size="sm"
                        className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white shrink-0"
                        onClick={() => approveMutation.mutate(false)}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> 签发过审
                      </Button>
                    </div>
                  )}

                  <Tabs
                    value={inspectorTab}
                    onValueChange={(v) => setInspectorTab(v as "preflight" | "annotations")}
                    className="flex-1 flex flex-col min-h-0"
                  >
                    <div className="p-2.5 border-b border-border shrink-0">
                      <TabsList className="w-full grid grid-cols-2">
                        <TabsTrigger value="preflight">
                          沙箱体检 ({findings.length})
                        </TabsTrigger>
                        <TabsTrigger value="annotations">
                          批注销项 ({annotations.length})
                        </TabsTrigger>
                      </TabsList>
                    </div>

                    <TabsContent
                      value="preflight"
                      className="flex-1 overflow-y-auto p-3 space-y-2 mt-0"
                    >
                      {!activeDelivery ? (
                        <div className="py-12 text-center text-xs text-muted-foreground space-y-1.5">
                          <ShieldAlert className="h-6 w-6 mx-auto opacity-35" />
                          <div>上传首版 PDF 后将在此展示沙箱自动化体检报告</div>
                        </div>
                      ) : findings.length === 0 ? (
                        <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 text-center space-y-1">
                          <CheckCircle2 className="h-6 w-6 mx-auto text-emerald-600" />
                          <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                            v{activeDelivery.version_num} 沙箱印前体检全部通过
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            出血、字体嵌入、CMYK/DPI 与跨图跳读均无阻断项
                          </div>
                        </div>
                      ) : (
                        findings.map((f, idx) => (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => {
                              if (f.page) setPageNumber(f.page);
                              setActiveFindingIdx(idx);
                              setActiveAnnotationId(null);
                              setViewerShowPreflightBoxes(true);
                            }}
                            className={cn(
                              "w-full text-left rounded-xl border p-3 space-y-1 transition-all cursor-pointer",
                              f.level === "ERROR"
                                ? "border-red-200 bg-red-50/60 hover:bg-red-50 dark:border-red-900/60 dark:bg-red-950/20"
                                : "border-amber-200 bg-amber-50/60 hover:bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/20",
                              activeFindingIdx === idx && "ring-2 ring-primary"
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <Badge variant={f.level === "ERROR" ? "destructive" : "warning"}>
                                <AlertTriangle className="h-3 w-3 mr-1" />
                                {f.level}
                              </Badge>
                              <span className="text-[10px] font-mono text-muted-foreground">
                                {f.location || (f.page ? `第 ${f.page} 页` : "")}
                              </span>
                            </div>
                            <div className="text-xs font-semibold leading-snug">{f.message}</div>
                            {f.suggestion && (
                              <div className="text-[11px] text-muted-foreground">
                                建议：{f.suggestion}
                              </div>
                            )}
                          </button>
                        ))
                      )}
                    </TabsContent>

                    <TabsContent
                      value="annotations"
                      className="flex-1 overflow-y-auto p-3 space-y-2 mt-0"
                    >
                      {!activeDelivery ? (
                        <div className="py-12 text-center text-xs text-muted-foreground space-y-1.5">
                          <SquarePen className="h-6 w-6 mx-auto opacity-35" />
                          <div>版面交付后可在此查看并销项校对坐标批注</div>
                        </div>
                      ) : annotations.length === 0 ? (
                        <div className="py-12 text-center text-xs text-muted-foreground space-y-1.5">
                          <SquarePen className="h-6 w-6 mx-auto opacity-40" />
                          <div>当前版本暂无校对批注</div>
                          {canAnnotate && (
                            <div>点击顶部「框选批注」即可在左侧画布任意位置拉框批注</div>
                          )}
                        </div>
                      ) : (
                        annotations.map((ann, idx) => (
                          <div
                            key={ann.id}
                            onClick={() => {
                              setPageNumber(ann.page_number);
                              setActiveAnnotationId(ann.id);
                              setActiveFindingIdx(null);
                              setViewerShowAnnotations(true);
                            }}
                            className={cn(
                              "rounded-xl border border-border p-3 space-y-2 hover:bg-secondary/30 cursor-pointer transition-all",
                              activeAnnotationId === ann.id && "ring-2 ring-primary border-primary/60"
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-mono font-semibold">
                                #{idx + 1} · P{ann.page_number}
                              </span>
                              <Badge
                                variant={
                                  ann.status === "verified"
                                    ? "success"
                                    : ann.status === "fixed"
                                      ? "default"
                                      : "destructive"
                                }
                              >
                                {ann.status === "verified"
                                  ? "已核验 Verified"
                                  : ann.status === "fixed"
                                    ? "已修改 Fixed"
                                    : "待修改 Open"}
                              </Badge>
                            </div>
                            <p className="text-xs leading-relaxed">{ann.comment}</p>
                            <div className="text-[10px] text-muted-foreground flex items-center justify-between">
                              <span>提出：{ann.author_name || "校对"}</span>
                              <span>{formatDateTime(ann.created_at)}</span>
                            </div>
                            <div
                              className="flex items-center gap-1.5 pt-1.5 border-t border-border/60"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {ann.status === "open" && canMarkFixed && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs flex-1"
                                  onClick={() =>
                                    updateAnnStatusMutation.mutate({ id: ann.id, status: "fixed" })
                                  }
                                >
                                  标记已修改 (Fixed)
                                </Button>
                              )}
                              {ann.status === "fixed" && canVerify && (
                                <>
                                  <Button
                                    size="sm"
                                    className="h-7 text-xs flex-1"
                                    onClick={() =>
                                      updateAnnStatusMutation.mutate({
                                        id: ann.id,
                                        status: "verified",
                                      })
                                    }
                                  >
                                    核验通过 (Verified)
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 text-xs"
                                    onClick={() =>
                                      updateAnnStatusMutation.mutate({
                                        id: ann.id,
                                        status: "open",
                                      })
                                    }
                                  >
                                    退回
                                  </Button>
                                </>
                              )}
                              {ann.status === "verified" && (
                                <span className="text-[11px] text-emerald-700 dark:text-emerald-400">
                                  ✓ 已由 {ann.resolver_name || "校对"} 核验销项
                                </span>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </TabsContent>
                  </Tabs>
                </ResizablePanel>
              </ResizablePanelGroup>
            </>
          )}
        </ResizablePanel>
      </ResizablePanelGroup>

      {/* Upload / Update Layout Dialog with Open Annotations Resolution Checklist */}
      <Dialog open={uploadDialogOpen} onOpenChange={setUploadDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>上传 / 更新版面 · {activeSlot?.section_name}</DialogTitle>
            <DialogDescription>
              直传至 MinIO 并自动触发无网沙箱印前体检；若本次已修复校对批注，可同步勾选销项为 Fixed。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!uploadFile) return;
              uploadMutation.mutate({
                file: uploadFile,
                type: sourceType,
                resolveAnnIds: checkedAnnIds,
              });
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
                required={!uploadFile}
                accept={sourceType === "pdf" ? ".pdf,application/pdf" : ".zip,.indd"}
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
              />
              {uploadFile && (
                <div className="text-[11px] text-primary mt-1 font-mono">
                  已选文件：{uploadFile.name}
                </div>
              )}
            </div>

            {openAnnotations.length > 0 && (
              <div className="space-y-2 rounded-xl border border-border bg-secondary/30 p-3">
                <div className="text-xs font-semibold">
                  勾选本次新版本已解决的校对批注（自动标为 Fixed）
                </div>
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {openAnnotations.map((ann) => (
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
              <Button type="button" variant="outline" onClick={() => setUploadDialogOpen(false)}>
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
