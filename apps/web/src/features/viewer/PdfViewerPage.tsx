import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as pdfjsLib from "pdfjs-dist";
import { Stage, Layer, Rect, Text as KonvaText } from "react-konva";
import type { KonvaEventObject } from "konva/lib/Node";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Layers2,
  MousePointer2,
  RefreshCw,
  SquarePen,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, formatDateTime, formatSlotPageRange, getSlotPipelineStage } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

interface DraftBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function PdfViewerPage() {
  const { slotId } = useParams<{ slotId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const canAnnotate =
    roles.has("chief_editor") || roles.has("proofreader") || roles.has("text_editor");
  const canMarkFixed = roles.has("chief_editor") || roles.has("designer");
  const canVerify = roles.has("chief_editor") || roles.has("proofreader");

  const {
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

  const initialPage = Math.max(1, Number(searchParams.get("page") || 1) || 1);
  const initialFinding =
    searchParams.get("finding") !== null ? Number(searchParams.get("finding")) : null;

  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(null);
  const [compareDeliveryId, setCompareDeliveryId] = useState<string>("");
  const [pageNumber, setPageNumber] = useState(initialPage);
  const [numPages, setNumPages] = useState(1);
  const [canvasSize, setCanvasSize] = useState({ width: 600, height: 848 });
  const [activeFindingIdx, setActiveFindingIdx] = useState<number | null>(initialFinding);

  const [isDrawing, setIsDrawing] = useState(false);
  const [drawStart, setDrawStart] = useState<{ x: number; y: number } | null>(null);
  const [draftBox, setDraftBox] = useState<DraftBox | null>(null);
  const [newComment, setNewComment] = useState("");

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const slotQuery = useQuery({
    queryKey: ["slot-detail", slotId],
    enabled: Boolean(slotId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/slots/{slot_id}", {
        params: { path: { slot_id: slotId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const deliveriesQuery = useQuery({
    queryKey: ["slot-deliveries", slotId],
    enabled: Boolean(slotId),
    refetchInterval: () => (slotQuery.data?.status === "preflight_running" ? 2500 : false),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/slots/{slot_id}/deliveries", {
        params: { path: { slot_id: slotId! } },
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
    if (deliveries.length > 0 && !selectedDeliveryId) {
      setSelectedDeliveryId(deliveries[0].id);
    }
  }, [deliveries, selectedDeliveryId]);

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
        const viewport = page.getViewport({ scale: 1.25 * viewerZoom });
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

  // Render translucent Diff Overlay comparison PDF version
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
        const viewport = page.getViewport({ scale: 1.25 * viewerZoom });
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

  const createAnnotationMutation = useMutation({
    mutationFn: async () => {
      if (!activeDelivery || !draftBox || !newComment.trim()) {
        throw new Error("请先框选页面区域并填写校对意见");
      }
      const { data, error } = await apiClient.POST(
        "/api/v1/deliveries/{delivery_id}/annotations",
        {
          params: { path: { delivery_id: activeDelivery.id } },
          body: {
            page_number: pageNumber,
            bbox: draftBox,
            comment: newComment.trim(),
          },
        }
      );
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已添加定位批注");
      setDraftBox(null);
      setNewComment("");
      setViewerTool("pan");
      queryClient.invalidateQueries({ queryKey: ["delivery-annotations", activeDelivery?.id] });
      queryClient.invalidateQueries({ queryKey: ["slot-detail", slotId] });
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
      toast.success("批注状态已更新");
      queryClient.invalidateQueries({ queryKey: ["delivery-annotations", activeDelivery?.id] });
      queryClient.invalidateQueries({ queryKey: ["slot-detail", slotId] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const approveMutation = useMutation({
    mutationFn: async (force: boolean) => {
      const { data, error } = await apiClient.POST("/api/v1/slots/{slot_id}/approve", {
        params: { path: { slot_id: slotId! }, query: { force } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已签发版面过审（Approved）并永久归档源包");
      queryClient.invalidateQueries({ queryKey: ["slot-detail", slotId] });
      queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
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
      queryClient.invalidateQueries({ queryKey: ["slot-detail", slotId] });
      queryClient.invalidateQueries({ queryKey: ["slot-deliveries", slotId] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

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

  const pageFindings = findings.filter((f) => f.bbox && (f.page ?? 1) === pageNumber);
  const annotations = annotationsQuery.data ?? [];
  const pageAnnotations = annotations.filter((a) => a.page_number === pageNumber);
  const unresolvedCount = annotations.filter((a) => a.status !== "verified").length;
  const readyToApprove = Boolean(
    activeDelivery?.preflight_passed && unresolvedCount === 0 && slotQuery.data?.status !== "approved"
  );

  const slot = slotQuery.data;
  const stage = slot ? getSlotPipelineStage(slot) : null;

  return (
    <div className="h-screen flex flex-col bg-background overflow-hidden">
      {/* Top Viewer Toolbar (52px) */}
      <header className="h-[52px] px-4 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <Button variant="ghost" size="sm" className="h-8 px-2" onClick={() => navigate(-1)}>
            <ArrowLeft className="h-4 w-4" /> 返回
          </Button>
          {slot && (
            <Badge variant="outline" className="font-mono text-[11px] shrink-0">
              {formatSlotPageRange(slot)}
            </Badge>
          )}
          <span className="font-editorial font-bold text-sm truncate">
            {slot?.section_name ?? "加载中..."}
          </span>
          {slot?.submission_title && (
            <span className="hidden lg:inline text-xs text-muted-foreground truncate">
              《{slot.submission_title}》
            </span>
          )}
          {stage && (
            <span
              className={cn(
                "hidden sm:inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0",
                stage.badgeClass
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", stage.dotClass)} />
              {stage.label}
            </span>
          )}
        </div>

        {/* Center Controls: Version / Diff Overlay / Tool / Zoom / Page */}
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={activeDelivery?.id ?? ""}
            onChange={(e) => setSelectedDeliveryId(e.target.value)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs font-mono"
          >
            {deliveries.map((d) => (
              <option key={d.id} value={d.id}>
                v{d.version_num} ({d.preflight_passed ? "体检通过" : "含拦截"})
              </option>
            ))}
          </select>

          {deliveries.length > 1 && (
            <div className="flex items-center gap-1.5 border border-border rounded-md px-2 h-8 bg-background">
              <Layers2 className="h-3.5 w-3.5 text-primary" />
              <select
                value={compareDeliveryId}
                onChange={(e) => setCompareDeliveryId(e.target.value)}
                className="text-xs bg-transparent focus:outline-none"
              >
                <option value="">叠图对比: 关</option>
                {deliveries
                  .filter((d) => d.id !== activeDelivery?.id)
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      对比 v{d.version_num}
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
                  className="w-16 accent-primary"
                  title={`叠图透明度 ${Math.round(viewerDiffOpacity * 100)}%`}
                />
              )}
            </div>
          )}

          <div className="flex items-center border border-border rounded-md overflow-hidden">
            <button
              type="button"
              onClick={() => setViewerTool("pan")}
              className={cn(
                "px-2.5 h-8 text-xs inline-flex items-center gap-1 cursor-pointer",
                viewerTool === "pan"
                  ? "bg-primary text-primary-foreground"
                  : "bg-card hover:bg-secondary"
              )}
            >
              <MousePointer2 className="h-3.5 w-3.5" /> 浏览
            </button>
            {canAnnotate && (
              <button
                type="button"
                onClick={() => setViewerTool("annotate")}
                className={cn(
                  "px-2.5 h-8 text-xs inline-flex items-center gap-1 cursor-pointer",
                  viewerTool === "annotate"
                    ? "bg-primary text-primary-foreground"
                    : "bg-card hover:bg-secondary"
                )}
              >
                <SquarePen className="h-3.5 w-3.5" /> 拉框批注
              </button>
            )}
          </div>

          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8"
              onClick={() => setViewerZoom(viewerZoom - 0.15)}
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </Button>
            <span className="text-xs font-mono w-10 text-center">
              {Math.round(viewerZoom * 100)}%
            </span>
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8"
              onClick={() => setViewerZoom(viewerZoom + 0.15)}
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </Button>
          </div>

          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8"
              disabled={pageNumber <= 1}
              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <span className="text-xs font-mono px-1">
              {pageNumber}/{numPages}
            </span>
            <Button
              size="icon"
              variant="outline"
              className="h-8 w-8"
              disabled={pageNumber >= numPages}
              onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <Button
            size="sm"
            variant="outline"
            className="h-8"
            onClick={() => rerunPreflightMutation.mutate()}
            disabled={rerunPreflightMutation.isPending}
          >
            <RefreshCw className="h-3.5 w-3.5" /> 重跑体检
          </Button>
          {isChief && slot && slot.status !== "approved" && (
            <Button
              size="sm"
              className={cn(
                "h-8",
                readyToApprove && "bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm"
              )}
              onClick={() => approveMutation.mutate(!activeDelivery?.preflight_passed)}
              disabled={approveMutation.isPending}
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> 签发版面过审
            </Button>
          )}
        </div>
      </header>

      {/* Three-Column Immersive Workspace: Left 160px Thumbs | Center Canvas | Right 340px Panel */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left 160px Page Thumbnails Strip */}
        <aside className="w-[160px] shrink-0 border-r border-border bg-card/70 overflow-y-auto p-2.5 space-y-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground px-1">
            版面缩略图 ({numPages}P)
          </div>
          {Array.from({ length: numPages }, (_, i) => i + 1).map((pNum) => {
            const th = thumbs.find((t) => (t.page ?? 0) === pNum) ?? thumbs[pNum - 1];
            const pErrs = findings.filter(
              (f) => f.level === "ERROR" && (f.page ?? 1) === pNum
            ).length;
            const pAnns = annotations.filter(
              (a) => a.page_number === pNum && a.status !== "verified"
            ).length;
            return (
              <button
                key={pNum}
                type="button"
                onClick={() => setPageNumber(pNum)}
                className={cn(
                  "w-full rounded-lg border p-1.5 text-left transition-all cursor-pointer space-y-1",
                  pageNumber === pNum
                    ? "border-primary bg-accent/60 ring-1 ring-primary"
                    : "border-border bg-background/60 hover:border-primary/40"
                )}
              >
                <div className="aspect-[210/297] w-full rounded bg-white border border-border/70 overflow-hidden flex items-center justify-center relative">
                  {th?.url ? (
                    <img
                      src={th.url}
                      alt={`Page ${pNum}`}
                      className="w-full h-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="font-mono text-xs text-muted-foreground">P{pNum}</span>
                  )}
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono px-0.5">
                  <span className="font-semibold">第 {pNum} 页</span>
                  <span className="flex items-center gap-1">
                    {pErrs > 0 && <span className="text-red-600 font-bold">E{pErrs}</span>}
                    {pAnns > 0 && <span className="text-amber-600 font-bold">批{pAnns}</span>}
                  </span>
                </div>
              </button>
            );
          })}
        </aside>

        {/* Center Adaptive PDF.js + Konva Canvas */}
        <div className="flex-1 overflow-auto flatplan-grid p-5 flex flex-col items-center">
          <div className="mb-3 flex items-center gap-4 text-xs text-muted-foreground">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={viewerShowPreflightBoxes}
                onChange={(e) => setViewerShowPreflightBoxes(e.target.checked)}
              />
              沙箱报错红色虚线框 ({pageFindings.length})
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={viewerShowAnnotations}
                onChange={(e) => setViewerShowAnnotations(e.target.checked)}
              />
              校对批注框 ({pageAnnotations.length})
            </label>
            {viewerTool === "annotate" && (
              <Badge variant="default">按住左键拖拽画框创建定位批注</Badge>
            )}
          </div>

          <div
            className="relative shadow-xl border border-border bg-white select-none"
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
                      const isFocused = activeFindingIdx === idx;
                      return (
                        <Rect
                          key={`pf-${idx}`}
                          x={x}
                          y={y}
                          width={w}
                          height={h}
                          stroke={isErr ? "#dc2626" : "#d97706"}
                          strokeWidth={isFocused ? 3.5 : 2}
                          dash={[7, 4]}
                          fill={
                            isErr
                              ? "rgba(220, 38, 38, 0.14)"
                              : "rgba(217, 119, 6, 0.14)"
                          }
                        />
                      );
                    })}

                  {viewerShowAnnotations &&
                    pageAnnotations.map((a, idx) => {
                      const b = a.bbox as { x?: number; y?: number; w?: number; h?: number };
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
                      return (
                        <>
                          <Rect
                            key={`ann-${a.id}`}
                            x={x}
                            y={y}
                            width={w}
                            height={h}
                            stroke={color}
                            strokeWidth={2}
                            fill={`${color}22`}
                          />
                          <KonvaText
                            key={`ann-lbl-${a.id}`}
                            x={x + 2}
                            y={Math.max(2, y - 15)}
                            text={`#${idx + 1} ${a.status.toUpperCase()}`}
                            fontSize={11}
                            fontStyle="bold"
                            fill={color}
                          />
                        </>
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
        </div>

        {/* Right 340px Inspection & Annotations Sidebar */}
        <aside className="w-[340px] shrink-0 border-l border-border bg-card flex flex-col">
          {draftBox && (
            <div className="p-3.5 border-b border-border bg-accent/40 space-y-2">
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
            <div className="p-3 border-b border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                体检通过且批注已清零
              </span>
              <Button
                size="sm"
                className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={() => approveMutation.mutate(false)}
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> 签发过审
              </Button>
            </div>
          )}

          <Tabs defaultValue={findings.length > 0 ? "preflight" : "annotations"} className="flex-1 flex flex-col min-h-0">
            <div className="p-2.5 border-b border-border">
              <TabsList className="w-full grid grid-cols-2">
                <TabsTrigger value="preflight">沙箱体检 ({findings.length})</TabsTrigger>
                <TabsTrigger value="annotations">批注销项 ({annotations.length})</TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="preflight" className="flex-1 overflow-y-auto p-3 space-y-2 mt-0">
              {findings.length === 0 ? (
                <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 text-center space-y-1">
                  <CheckCircle2 className="h-6 w-6 mx-auto text-emerald-600" />
                  <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-300">
                    沙箱印前体检全部通过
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
                      <div className="text-[11px] text-muted-foreground">建议：{f.suggestion}</div>
                    )}
                  </button>
                ))
              )}
            </TabsContent>

            <TabsContent value="annotations" className="flex-1 overflow-y-auto p-3 space-y-2 mt-0">
              {annotations.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground space-y-1.5">
                  <SquarePen className="h-6 w-6 mx-auto opacity-40" />
                  <div>暂无校对批注</div>
                  <div>切换顶部「拉框批注」即可在页面画框批注</div>
                </div>
              ) : (
                annotations.map((ann, idx) => (
                  <div
                    key={ann.id}
                    onClick={() => setPageNumber(ann.page_number)}
                    className="rounded-xl border border-border p-3 space-y-2 hover:bg-secondary/30 cursor-pointer"
                  >
                    <div className="flex items-center justify-between">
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
                      className="flex items-center gap-1.5 pt-1 border-t border-border/60"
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
                          标为已修改 (Fixed)
                        </Button>
                      )}
                      {ann.status === "fixed" && canVerify && (
                        <>
                          <Button
                            size="sm"
                            className="h-7 text-xs flex-1"
                            onClick={() =>
                              updateAnnStatusMutation.mutate({ id: ann.id, status: "verified" })
                            }
                          >
                            一键核验 (Verified)
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() =>
                              updateAnnStatusMutation.mutate({ id: ann.id, status: "open" })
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
        </aside>
      </div>
    </div>
  );
}
