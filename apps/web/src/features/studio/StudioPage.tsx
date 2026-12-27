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
  openSafeUrl,
  SLOT_TYPE_LABELS,
} from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";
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
  const isMobile = useIsMobile();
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
  const [mobilePane, setMobilePane] = useState<"queue" | "canvas" | "inspector">(() =>
    searchParams.get("slotId") ? "canvas" : "queue"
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
  const [mainPdfDoc, setMainPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [diffPdfDoc, setDiffPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfRenderError, setPdfRenderError] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit-width" | "custom">("fit-width");
  const [stageClientWidth, setStageClientWidth] = useState<number>(0);
  const [activeFindingIdx, setActiveFindingIdx] = useState<number | null>(() => {
    const raw = searchParams.get("finding");
    if (raw === null || raw.trim() === "") return null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  });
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
  const stageOuterRef = useRef<HTMLDivElement | null>(null);
  const stageScrollRef = useRef<HTMLDivElement | null>(null);
  const prevIssueIdRef = useRef<string | null>(activeIssueId);
  const prevSlotStatusRef = useRef<string | undefined>(undefined);

  // Reset slot selection & URL params when actively switching to a different issue
  useEffect(() => {
    if (prevIssueIdRef.current && prevIssueIdRef.current !== activeIssueId) {
      setSelectedSlotId(null);
      setPageNumber(1);
      setActiveFindingIdx(null);
      const next = new URLSearchParams(searchParams);
      if (next.has("slotId") || next.has("page") || next.has("finding")) {
        next.delete("slotId");
        next.delete("page");
        next.delete("finding");
        setSearchParams(next, { replace: true });
      }
    }
    prevIssueIdRef.current = activeIssueId;
  }, [activeIssueId]);

  // Sync URL ?tab= / ?slotId= / ?page= / ?finding=
  useEffect(() => {
    const pSlot = searchParams.get("slotId");
    const pTab = searchParams.get("tab") as QueueTab | null;
    const pPage = searchParams.get("page");
    const pFinding = searchParams.get("finding");

    if (pSlot && pSlot !== selectedSlotId) {
      setSelectedSlotId(pSlot);
      setMobilePane("canvas");
    }
    if (pTab && ["mine", "proofreading", "failed", "all"].includes(pTab)) {
      setQueueTab(pTab);
    }
    if (pPage) {
      const parsed = Math.max(1, Number(pPage) || 1);
      setPageNumber(parsed);
    }
    if (pFinding !== null && pFinding.trim() !== "") {
      const parsedFinding = Number(pFinding);
      if (Number.isInteger(parsedFinding) && parsedFinding >= 0) {
        setActiveFindingIdx(parsedFinding);
        setInspectorTab("preflight");
      }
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
    if (isMobile) setMobilePane("canvas");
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

  // Prevent comparing a delivery with itself
  useEffect(() => {
    if (compareDeliveryId && compareDeliveryId === activeDelivery?.id) {
      setCompareDeliveryId("");
    }
  }, [activeDelivery?.id, compareDeliveryId]);

  // Refresh deliveries immediately when active slot finishes preflight_running
  useEffect(() => {
    if (
      prevSlotStatusRef.current === "preflight_running" &&
      activeSlot?.status &&
      activeSlot.status !== "preflight_running" &&
      activeSlotId
    ) {
      queryClient.invalidateQueries({ queryKey: ["slot-deliveries", activeSlotId] });
    }
    prevSlotStatusRef.current = activeSlot?.status;
  }, [activeSlotId, activeSlot?.status, queryClient]);

  // Clear in-progress draft annotation box on page/delivery/slot/tool change
  useEffect(() => {
    setIsDrawing(false);
    setDrawStart(null);
    setDraftBox(null);
  }, [pageNumber, activeDelivery?.id, activeSlotId]);

  useEffect(() => {
    if (viewerTool !== "annotate") {
      setIsDrawing(false);
      setDrawStart(null);
    }
  }, [viewerTool]);

  // End Konva box-draw safely even if pointer is released outside the stage
  useEffect(() => {
    if (!isDrawing) return;
    const finishDrawing = () => setIsDrawing(false);
    window.addEventListener("mouseup", finishDrawing);
    window.addEventListener("pointerup", finishDrawing);
    window.addEventListener("pointercancel", finishDrawing);
    return () => {
      window.removeEventListener("mouseup", finishDrawing);
      window.removeEventListener("pointerup", finishDrawing);
      window.removeEventListener("pointercancel", finishDrawing);
    };
  }, [isDrawing]);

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
    const reportLen = (activeDelivery.preflight_report ?? []).length;
    if (searchParams.get("finding") !== null) {
      setInspectorTab("preflight");
    } else if (!activeDelivery.preflight_passed && reportLen > 0) {
      setInspectorTab("preflight");
    } else {
      setInspectorTab("annotations");
    }
  }, [activeDelivery?.id]);

  // 1a. Load main PDF document once per delivery URL (cleanly destroys worker/doc on change or unmount)
  useEffect(() => {
    let cancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    const pdfUrl = activeDelivery?.normalized_pdf_url;

    setMainPdfDoc(null);
    setPdfRenderError(null);
    if (!pdfUrl) {
      setNumPages(1);
      return;
    }

    const loadingTask = pdfjsLib.getDocument({ url: pdfUrl, withCredentials: false });
    loadingTask.promise
      .then((pdf) => {
        if (cancelled) {
          pdf.destroy().catch(() => {});
          return;
        }
        loadedDoc = pdf;
        setNumPages(pdf.numPages);
        setPageNumber((prev) => Math.min(Math.max(1, prev), pdf.numPages));
        setMainPdfDoc(pdf);
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = `PDF 加载失败：${String(err)}`;
          setPdfRenderError(msg);
          toast.error(msg);
        }
      });

    return () => {
      cancelled = true;
      if (loadedDoc) {
        loadedDoc.destroy().catch(() => {});
      }
      loadingTask.destroy().catch(() => {});
    };
  }, [activeDelivery?.normalized_pdf_url]);

  // Measure the non-scrolling outer stage wrapper to completely prevent scrollbar <-> ResizeObserver oscillation
  useEffect(() => {
    const el = stageOuterRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const applyWidth = (rawWidth: number) => {
      const next = Math.floor(rawWidth);
      if (next <= 0) return;
      setStageClientWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };

    applyWidth(el.clientWidth);

    if (typeof ResizeObserver === "undefined") {
      const onResize = () => applyWidth(el.clientWidth);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const boxWidth =
        entry?.contentBoxSize && entry.contentBoxSize.length > 0
          ? entry.contentBoxSize[0].inlineSize
          : el.clientWidth;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        applyWidth(boxWidth);
      });
    });
    observer.observe(el);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [activeSlotId, isMobile, mobilePane]);

  const computePdfScale = (basePageWidth: number) => {
    // Deduct container horizontal padding + permanent vertical scrollbar gutter buffer
    const horizontalBuffer = isMobile ? 28 : 54;
    const containerWidth =
      stageClientWidth > 0
        ? stageClientWidth
        : Math.max(320, window.innerWidth - (isMobile ? 16 : 520));
    const availableWidth = Math.max(240, containerWidth - horizontalBuffer);
    const fitWidthScale = Math.max(0.25, Math.min(2.5, availableWidth / basePageWidth));
    return zoomMode === "fit-width" ? fitWidthScale : fitWidthScale * viewerZoom;
  };

  // 1b. Render current page from loaded main PDF document (cancels previous RenderTask cleanly)
  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    if ((isMobile && mobilePane !== "canvas") || !mainPdfDoc || !mainCanvasRef.current) return;

    const clampedPage = Math.min(Math.max(1, pageNumber), mainPdfDoc.numPages);
    mainPdfDoc
      .getPage(clampedPage)
      .then((page) => {
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: computePdfScale(baseViewport.width) });
        const canvas = mainCanvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const cssW = Math.floor(viewport.width);
        const cssH = Math.floor(viewport.height);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(cssW * dpr);
        canvas.height = Math.floor(cssH * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        setCanvasSize({ width: cssW, height: cssH });

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        return renderTask.promise;
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err && typeof err === "object" && "name" in err && err.name === "RenderingCancelledException") {
          return;
        }
        toast.error(`PDF 渲染失败：${String(err)}`);
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [mainPdfDoc, pageNumber, viewerZoom, zoomMode, stageClientWidth, isMobile, mobilePane]);

  // 2a. Load comparison Diff Overlay PDF document once per compare URL
  useEffect(() => {
    let cancelled = false;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    const diffUrl = compareDelivery?.normalized_pdf_url;

    setDiffPdfDoc(null);
    if (!diffUrl) return;

    const loadingTask = pdfjsLib.getDocument({ url: diffUrl, withCredentials: false });
    loadingTask.promise
      .then((pdf) => {
        if (cancelled) {
          pdf.destroy().catch(() => {});
          return;
        }
        loadedDoc = pdf;
        setDiffPdfDoc(pdf);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (loadedDoc) {
        loadedDoc.destroy().catch(() => {});
      }
      loadingTask.destroy().catch(() => {});
    };
  }, [compareDelivery?.normalized_pdf_url]);

  // 2b. Render matching page of Diff Overlay PDF (clears canvas if compare PDF lacks that page)
  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    const canvas = diffCanvasRef.current;
    if ((isMobile && mobilePane !== "canvas") || !diffPdfDoc || !canvas) return;

    if (pageNumber > diffPdfDoc.numPages) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    diffPdfDoc
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: computePdfScale(baseViewport.width) });
        const currentCanvas = diffCanvasRef.current;
        if (!currentCanvas) return;
        const ctx = currentCanvas.getContext("2d");
        if (!ctx) return;

        const cssW = Math.floor(viewport.width);
        const cssH = Math.floor(viewport.height);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        currentCanvas.width = Math.floor(cssW * dpr);
        currentCanvas.height = Math.floor(cssH * dpr);
        currentCanvas.style.width = `${cssW}px`;
        currentCanvas.style.height = `${cssH}px`;

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          canvas: currentCanvas,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        return renderTask.promise;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [diffPdfDoc, pageNumber, viewerZoom, zoomMode, stageClientWidth, isMobile, mobilePane]);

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
      let resolvedCount = 0;
      let failedCount = 0;
      if (opts.resolveAnnIds.length > 0) {
        const results = await Promise.allSettled(
          opts.resolveAnnIds.map((annId) =>
            apiClient.PATCH("/api/v1/annotations/{annotation_id}", {
              params: { path: { annotation_id: annId } },
              body: { status: "fixed" },
            })
          )
        );
        for (const r of results) {
          if (r.status === "fulfilled" && !r.value.error) {
            resolvedCount += 1;
          } else {
            failedCount += 1;
          }
        }
      }
      return { delivery: compResp.data, resolvedCount, failedCount };
    },
    onSuccess: ({ delivery, resolvedCount, failedCount }) => {
      toast.success(
        `v${delivery.version_num} 已上传并进入无网沙箱体检` +
          (resolvedCount > 0 ? `，已同步标为已修改 ${resolvedCount} 条批注` : "")
      );
      if (failedCount > 0) {
        toast.warning(`有 ${failedCount} 条批注未能自动标记为已修改，请稍后手动更新`);
      }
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
    if (!openSafeUrl(data.download_url)) {
      toast.error("素材包下载链接无效");
    }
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

  // Konva drawing handlers (supports both mouse and mobile touch)
  const handleStagePointerDown = (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
    if (viewerTool !== "annotate" || !canAnnotate) return;
    const pos = e.target.getStage()?.getPointerPosition();
    if (!pos) return;
    const nx = pos.x / canvasSize.width;
    const ny = pos.y / canvasSize.height;
    setIsDrawing(true);
    setDrawStart({ x: nx, y: ny });
    setDraftBox({ x: nx, y: ny, w: 0.01, h: 0.01 });
  };

  const handleStagePointerMove = (e: KonvaEventObject<MouseEvent | TouchEvent>) => {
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

  const handleStagePointerUp = () => {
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
          <div className="font-editorial text-2xl font-bold">尚未选择在编刊期</div>
          <p className="text-sm text-muted-foreground leading-relaxed">
            请从顶部双下拉面包屑栏切换或新建刊期，即可进入一体化「排版与看样校对台」。
          </p>
          <Button size="sm" asChild>
            <Link to="/flatplan">前往电子落版总控台</Link>
          </Button>
        </div>
      </div>
    );
  }

  const emptySlotStage = (
    <div className="flex-1 flex items-center justify-center p-4 sm:p-8">
      <div className="max-w-md text-center space-y-3 rounded-2xl border border-dashed border-border bg-card p-6 sm:p-8">
        <Eye className="h-8 w-8 mx-auto text-muted-foreground/50" />
        <div className="font-editorial text-xl font-bold">当前刊期尚未配置版面坑位</div>
        <p className="text-sm text-muted-foreground">
          先前往「电子落版总控台」一键套用标准刊期骨架或手动添加坑位。
        </p>
        <Button size="sm" asChild>
          <Link to="/flatplan">前往电子落版总控台</Link>
        </Button>
      </div>
    </div>
  );

  const queuePaneContent = (
    <>
      {/* Queue Header & Role Filter Capsules */}
      <div className="p-2.5 border-b border-border space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-editorial font-bold flex items-center gap-1.5">
            <Paintbrush className="h-4 w-4 text-primary" />
            排版与校对队列
          </span>
          <Link
            to="/assets"
            className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            title="前往下载官方 InDesign 母版与授权字体"
          >
            <FolderArchive className="h-3.5 w-3.5" /> 母版库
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
                "flex items-center justify-between rounded-md px-2 py-1 text-xs font-medium transition-colors cursor-pointer",
                queueTab === tab.k
                  ? "bg-primary text-primary-foreground shadow-2xs"
                  : "bg-secondary/70 text-muted-foreground hover:text-foreground hover:bg-secondary"
              )}
            >
              <span className="truncate">{tab.label}</span>
              <span className="font-mono text-xs opacity-85 ml-1">{tab.count}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Slot Card Stream */}
      <div className="flex-1 overflow-y-auto divide-y divide-border/70">
        {visibleSlots.length === 0 ? (
          <div className="p-6 text-center space-y-2.5">
            <CheckCircle2 className="h-7 w-7 mx-auto text-emerald-600/70" />
            <div className="text-sm font-medium">当前视角暂无待处理坑位</div>
            {queueTab !== "all" && allSlots.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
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
                    <Badge
                      variant="outline"
                      className={cn(
                        "text-xs px-1.5 py-0 shrink-0",
                        slot.slot_type === "cover" || !slot.computed_start_page
                          ? "tabular-nums"
                          : "font-mono"
                      )}
                    >
                      {formatSlotPageRange(slot)}
                    </Badge>
                    {spreadBadge && (
                      <span
                        title={spreadBadge.title}
                        className={cn(
                          "shrink-0 rounded px-1.5 py-0.5 text-xs font-medium leading-none",
                          spreadBadge.className
                        )}
                      >
                        {spreadBadge.label}
                      </span>
                    )}
                    <span className="text-sm font-semibold truncate">{slot.section_name}</span>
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
                      <Package className="h-4 w-4" />
                    </button>
                  )}
                </div>

                <div className="text-xs text-muted-foreground truncate">
                  {slot.submission_title
                    ? `《${slot.submission_title}》`
                    : `${SLOT_TYPE_LABELS[slot.slot_type] ?? slot.slot_type} · ${slot.effective_pages ?? slot.expected_pages}P`}
                </div>

                <div className="flex items-center justify-between gap-1.5 pt-0.5">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium truncate",
                      stage.badgeClass
                    )}
                  >
                    <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", stage.dotClass)} />
                    <span className="truncate">{stage.label}</span>
                  </span>

                  <div className="flex items-center gap-1.5 font-mono text-xs shrink-0">
                    {slot.preflight_error_count > 0 && (
                      <span className="text-red-600 font-bold">E{slot.preflight_error_count}</span>
                    )}
                    {slot.open_annotations_count > 0 && (
                      <span className="text-amber-600 font-bold inline-flex items-center gap-0.5">
                        <MessageSquareWarning className="h-3 w-3" />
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
    </>
  );

  const draftComposerCard = draftBox ? (
    <div className="p-3.5 border-b border-border bg-accent/40 space-y-2 shrink-0">
      <div className="text-sm font-semibold text-primary">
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
  ) : null;

  const workspaceTopBar = activeSlot ? (
    <div className="min-h-12 px-2.5 sm:px-3 py-1.5 border-b border-border bg-card flex flex-wrap items-center justify-between gap-2 shrink-0">
      {/* Left: Queue Toggle + Slot Identity + Version & Overlay Switches */}
      <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-wrap">
        {!isMobile && (
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 shrink-0"
            onClick={toggleQueuePanel}
            title={queueCollapsed ? "展开左侧队列" : "收起左侧队列（纯画布看样模式）"}
          >
            {queueCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </Button>
        )}

        <Badge
          variant="outline"
          className={cn(
            "text-xs shrink-0",
            activeSlot.slot_type === "cover" || !activeSlot.computed_start_page
              ? "tabular-nums"
              : "font-mono"
          )}
        >
          {formatSlotPageRange(activeSlot)}
        </Badge>
        {(() => {
          const sb = getSpreadModeBadge(activeSlot);
          return sb ? (
            <span
              title={sb.title}
              className={cn(
                "inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium leading-none shrink-0",
                sb.className
              )}
            >
              {sb.label}
            </span>
          ) : null;
        })()}
        <span className="font-editorial font-bold text-base truncate max-w-[10rem] sm:max-w-[15rem]">
          {activeSlot.section_name}
        </span>

        {deliveries.length > 0 && (
          <select
            value={activeDelivery?.id ?? ""}
            onChange={(e) => setSelectedDeliveryId(e.target.value)}
            className="h-8 rounded-md border border-input bg-background px-2 text-xs tabular-nums"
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
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2 h-8">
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
              "h-8 rounded-md border px-2 text-xs inline-flex items-center gap-1 transition-colors cursor-pointer",
              viewerShowPreflightBoxes
                ? "border-red-300 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            )}
            title="切换沙箱体检红框叠加层"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            红框 ({pageFindings.length})
          </button>
        )}
      </div>

      {/* Right: Role-Aware Actions (Designer & Proofreader/Chief) */}
      <div className="flex items-center gap-1.5 flex-wrap shrink-0">
        {activeSlot.submission_id && activeSlot.submission_has_bundle ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            onClick={() => handleDownloadBundle(activeSlot.submission_id!)}
          >
            <Package className="h-3.5 w-3.5 text-primary" /> 下载素材包
          </Button>
        ) : activeSlot.submission_id ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            onClick={() => navigate(`/submissions?submissionId=${activeSlot.submission_id}`)}
          >
            <FileText className="h-3.5 w-3.5" /> 查看文稿
          </Button>
        ) : null}

        {canUpload && (
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            onClick={() => {
              setUploadFile(null);
              setSourceType("pdf");
              setCheckedAnnIds(openAnnotations.map((a) => a.id));
              setUploadDialogOpen(true);
            }}
          >
            <FileUp className="h-3.5 w-3.5" /> {activeDelivery ? "上传新版" : "上传版面"}
          </Button>
        )}

        {activeDelivery && canAnnotate && (
          <div className="inline-flex rounded-md border border-border overflow-hidden">
            <button
              type="button"
              onClick={() => setViewerTool("pan")}
              className={cn(
                "px-2.5 h-8 text-xs inline-flex items-center gap-1 cursor-pointer",
                viewerTool === "pan"
                  ? "bg-primary text-primary-foreground"
                  : "bg-background hover:bg-secondary"
              )}
            >
              <MousePointer2 className="h-3.5 w-3.5" /> 浏览
            </button>
            <button
              type="button"
              onClick={() => setViewerTool("annotate")}
              className={cn(
                "px-2.5 h-8 text-xs inline-flex items-center gap-1 cursor-pointer",
                viewerTool === "annotate"
                  ? "bg-primary text-primary-foreground"
                  : "bg-background hover:bg-secondary"
              )}
            >
              <SquarePen className="h-3.5 w-3.5" /> 框选批注
            </button>
          </div>
        )}

        {isChief && activeDelivery && activeSlot.status !== "approved" && (
          <Button
            size="sm"
            className={cn(
              "h-8 text-xs",
              readyToApprove ? "bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm" : ""
            )}
            variant={readyToApprove ? "default" : "secondary"}
            disabled={approveMutation.isPending}
            onClick={() => {
              const force = !activeDelivery.preflight_passed;
              if (
                (!readyToApprove) &&
                !window.confirm(
                  force
                    ? "当前版本尚有未通过的沙箱体检项，确认以主编特权强制签发过审吗？"
                    : "当前版本仍有未核验销项的校对批注，确认直接签发过审吗？"
                )
              ) {
                return;
              }
              approveMutation.mutate(force);
            }}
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
          <Badge variant="success" className="h-8 px-2.5 text-xs">
            <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> 已过审 · 可合刊
          </Badge>
        )}
      </div>
    </div>
  ) : null;

  const canvasPaneContent = activeSlot ? (
    <div
      ref={stageOuterRef}
      onDragOver={(e) => {
        if (!canUpload) return;
        e.preventDefault();
        setDragOverCanvas(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOverCanvas(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOverCanvas(false);
        const f = e.dataTransfer.files?.[0];
        if (f) handleDroppedFile(f);
      }}
      className="flex-1 flex flex-col min-h-0 relative overflow-hidden"
    >
      {/* Drag-and-Drop Overlay for Overwriting v2 onto existing canvas */}
      {dragOverCanvas && canUpload && (
        <div className="absolute inset-0 z-30 bg-primary/12 backdrop-blur-[2px] border-2 border-dashed border-primary m-3 rounded-2xl flex flex-col items-center justify-center gap-2 pointer-events-none">
          <CloudUpload className="h-12 w-12 text-primary animate-bounce" />
          <div className="font-editorial font-bold text-xl text-primary">
            松开鼠标即刻上传 {activeDelivery ? `v${activeDelivery.version_num + 1}` : "v1"} 并触发沙箱体检
          </div>
          <div className="text-sm text-muted-foreground">
            支持标准印刷 PDF 与 .indd 打包文件
          </div>
        </div>
      )}

      {/* Case A: Preflight Running */}
      {activeSlot.status === "preflight_running" ? (
        <div className="flex-1 flatplan-grid flex items-center justify-center p-4 sm:p-8">
          <div className="max-w-md rounded-2xl border border-sky-200 dark:border-sky-900 bg-card p-6 sm:p-8 text-center space-y-3 shadow-sm">
            <Loader2 className="h-10 w-10 mx-auto text-sky-600 animate-spin" />
            <div className="font-editorial text-xl font-bold">
              无网 Docker 沙箱正在深度体检...
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed">
              正在提取 PDF 几何出血盒、字体嵌入状态、CMYK/DPI 分辨率并执行防跨图跳读检测，结果将在数秒内自动渲染至画布。
            </p>
          </div>
        </div>
      ) : !activeDelivery ? (
        /* Case B: Undelivered Slot -> Atmospheric Full-Canvas Dropzone */
        <div className="flex-1 flatplan-grid flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
          <div className="w-full max-w-xl space-y-4">
            {activeSlot.slot_type === "article" &&
              activeSlot.submission_id &&
              activeSlot.submission_status !== "text_locked" && (
                <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/80 dark:bg-amber-950/30 p-3.5 text-sm text-amber-800 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      绑定文稿《{activeSlot.submission_title}》仍在三审中，尚未终审定稿打包。
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    onClick={() => navigate(`/submissions?submissionId=${activeSlot.submission_id}`)}
                  >
                    去审稿
                  </Button>
                </div>
              )}

            <label
              className={cn(
                "flex flex-col items-center justify-center rounded-2xl border-2 border-dashed bg-card/90 p-6 sm:p-10 text-center transition-all shadow-xs",
                canUpload
                  ? "cursor-pointer hover:border-primary/70 hover:bg-accent/25"
                  : "opacity-80",
                dragOverCanvas ? "border-primary bg-primary/10" : "border-border"
              )}
            >
              <div className="h-14 w-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4">
                <CloudUpload className="h-7 w-7" />
              </div>
              <div className="font-editorial text-xl font-bold">
                {activeSlot.section_name} · 尚未交付版面
              </div>
              <p className="text-sm text-muted-foreground mt-1.5 max-w-md leading-relaxed">
                {canUpload
                  ? "将印刷级 .pdf 或 .indd 打包压缩包拖拽至此处，或点击选择文件上传；落地后自动运行无网沙箱印前体检并生成高清看样图。"
                  : "等待美编上传首版 PDF 交付物，通过沙箱体检后将自动进入看样校对流程。"}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-xs tabular-nums text-muted-foreground">
                <Badge variant="secondary">
                  {formatSlotPageRange(activeSlot)} · 预计{" "}
                  {activeSlot.effective_pages ?? activeSlot.expected_pages}P
                </Badge>
                {activeSlot.delivery_structure_mode === "p1_blank_p2_cond_cover" && (
                  <Badge variant="outline">
                    跨页规范：需上传 {activeSlot.expected_pages + 2}P（P1 留空 + P2 封面 +{" "}
                    {activeSlot.expected_pages}P 正文）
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
              <div className="rounded-xl border border-primary/25 bg-card p-3.5 flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-primary">
                    第一步：下载定稿《排版素材包》
                  </div>
                  <div className="text-xs text-muted-foreground truncate">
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
          <div className="min-h-10 py-1.5 px-2.5 sm:px-3 border-b border-border/70 bg-card/70 flex items-center justify-between gap-2 text-xs shrink-0 overflow-hidden">
            <div className="min-w-0 flex-1 flex items-center gap-1 overflow-hidden">
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                disabled={pageNumber <= 1}
                onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                title="上一页"
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <div className="min-w-0 flex items-center gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
                        "h-7 px-2 rounded font-mono text-xs inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0 whitespace-nowrap",
                        pageNumber === pNum
                          ? "bg-primary text-primary-foreground font-semibold"
                          : dimmed
                            ? "bg-secondary/40 text-muted-foreground/65 hover:text-foreground line-through decoration-muted-foreground/50"
                            : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span>P{pNum}</span>
                      {spreadTag && (
                        <span className="font-sans text-xs opacity-85">{spreadTag}</span>
                      )}
                      {pErr > 0 && <span className="h-1.5 w-1.5 rounded-full bg-red-500" />}
                      {pAnn > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />}
                    </button>
                  );
                })}
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 shrink-0"
                disabled={pageNumber >= numPages}
                onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
                title="下一页"
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <label className="hidden sm:inline-flex items-center gap-1 text-xs text-muted-foreground cursor-pointer">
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
                  className="h-7 w-7"
                  title="缩小"
                  onClick={() => {
                    const base = zoomMode === "fit-width" ? 1.0 : viewerZoom;
                    setZoomMode("custom");
                    setViewerZoom(base - 0.15);
                  }}
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    setZoomMode("fit-width");
                    setViewerZoom(1.0);
                    if (stageScrollRef.current) stageScrollRef.current.scrollLeft = 0;
                  }}
                  title="适应容器宽度（fit-width）"
                  className={cn(
                    "h-7 px-1.5 rounded font-mono text-xs min-w-[3.25rem] text-center transition-colors cursor-pointer",
                    zoomMode === "fit-width"
                      ? "bg-primary/12 text-primary font-semibold"
                      : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                  )}
                >
                  {zoomMode === "fit-width" ? "适宽" : `${Math.round(viewerZoom * 100)}%`}
                </button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-7 w-7"
                  title="放大"
                  onClick={() => {
                    const base = zoomMode === "fit-width" ? 1.0 : viewerZoom;
                    setZoomMode("custom");
                    setViewerZoom(base + 0.15);
                  }}
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </Button>
              </div>
              {canUpload && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={rerunPreflightMutation.isPending}
                  onClick={() => rerunPreflightMutation.mutate()}
                >
                  <RefreshCw className="h-3.5 w-3.5" /> 重跑体检
                </Button>
              )}
            </div>
          </div>

          {/* Mobile inline composer when user drew a box directly on canvas */}
          {isMobile && draftComposerCard}

          {/* Interactive PDF + Konva Scrollable Stage (stable vertical gutter + fit-width hides x-overflow) */}
          <div
            ref={stageScrollRef}
            className={cn(
              "flex-1 overflow-y-scroll [scrollbar-gutter:stable] flatplan-grid p-2.5 sm:p-4",
              zoomMode === "fit-width" ? "overflow-x-hidden" : "overflow-x-auto"
            )}
          >
            <div className="min-w-full w-fit min-h-full flex flex-col items-start">
              {viewerTool === "annotate" && (
                <div className="mb-2.5 mx-auto">
                  <Badge variant="default" className="text-xs">
                    框选批注模式已开启：在版面任意位置拖曳拉框写批注
                  </Badge>
                </div>
              )}

              {!activeDelivery.normalized_pdf_url ? (
                <div className="m-auto max-w-md rounded-2xl border border-dashed border-border bg-card p-6 text-center space-y-2">
                  <AlertTriangle className="h-7 w-7 mx-auto text-amber-500" />
                  <div className="font-editorial text-lg font-bold">该版本暂无可在线看样的 PDF</div>
                  <p className="text-sm text-muted-foreground">
                    可能是 .indd 打包源包正在等待转换，或尚未生成标准化预览文件；请上传印刷 PDF 或点击上方「重跑体检」。
                  </p>
                </div>
              ) : pdfRenderError ? (
                <div className="m-auto max-w-md rounded-2xl border border-destructive/40 bg-card p-6 text-center space-y-2">
                  <AlertTriangle className="h-7 w-7 mx-auto text-destructive" />
                  <div className="font-semibold text-destructive">{pdfRenderError}</div>
                </div>
              ) : (
                <div
                  className="relative mx-auto shadow-xl border border-border bg-white select-none shrink-0"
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
                  viewerTool === "annotate" ? "cursor-crosshair touch-none" : "cursor-default"
                )}
              >
                <Stage
                  width={canvasSize.width}
                  height={canvasSize.height}
                  onMouseDown={handleStagePointerDown}
                  onMouseMove={handleStagePointerMove}
                  onMouseUp={handleStagePointerUp}
                  onTouchStart={handleStagePointerDown}
                  onTouchMove={handleStagePointerMove}
                  onTouchEnd={handleStagePointerUp}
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
                      pageAnnotations.map((a) => {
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
                        const globalNumber = annotations.indexOf(a) + 1;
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
                              y={Math.max(2, y - 16)}
                              text={`#${globalNumber} ${a.status.toUpperCase()}`}
                              fontSize={12}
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
            )}

            {/* Optional Mini Page Thumbnails Strip below canvas for multi-page deliveries */}
            {thumbs.length > 1 && (
              <div className="mt-4 mx-auto flex items-center gap-2 overflow-x-auto max-w-full pb-2">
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
                      <div className="text-xs font-mono text-center mt-0.5">P{pNum}</div>
                    </button>
                  );
                })}
              </div>
            )}
            </div>
          </div>
        </>
      )}
    </div>
  ) : null;

  const inspectorPaneContent = (
    <>
      {!isMobile && draftComposerCard}

      {readyToApprove && isChief && (
        <div className="p-3 border-b border-emerald-200 dark:border-emerald-900 bg-emerald-50/75 dark:bg-emerald-950/30 flex items-center justify-between gap-2 shrink-0">
          <span className="text-sm font-medium text-emerald-800 dark:text-emerald-300">
            体检零错且批注已核验清零
          </span>
          <Button
            size="sm"
            className="h-8 text-xs bg-emerald-600 hover:bg-emerald-700 text-white shrink-0"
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
            <TabsTrigger value="preflight">沙箱体检 ({findings.length})</TabsTrigger>
            <TabsTrigger value="annotations">批注销项 ({annotations.length})</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="preflight" className="flex-1 overflow-y-auto p-3 space-y-2 mt-0">
          {!activeDelivery ? (
            <div className="py-12 text-center text-sm text-muted-foreground space-y-1.5">
              <ShieldAlert className="h-6 w-6 mx-auto opacity-35" />
              <div>上传首版 PDF 后将在此展示沙箱自动化体检报告</div>
            </div>
          ) : findings.length === 0 ? (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 text-center space-y-1">
              <CheckCircle2 className="h-6 w-6 mx-auto text-emerald-600" />
              <div className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                v{activeDelivery.version_num} 沙箱印前体检全部通过
              </div>
              <div className="text-xs text-muted-foreground">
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
                  if (isMobile) setMobilePane("canvas");
                }}
                className={cn(
                  "w-full text-left rounded-xl border p-3.5 space-y-1 transition-all cursor-pointer",
                  f.level === "ERROR"
                    ? "border-red-200 bg-red-50/60 hover:bg-red-50 dark:border-red-900/60 dark:bg-red-950/20"
                    : "border-amber-200 bg-amber-50/60 hover:bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/20",
                  activeFindingIdx === idx && "ring-2 ring-primary"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <Badge variant={f.level === "ERROR" ? "destructive" : "warning"}>
                    <AlertTriangle className="h-3.5 w-3.5 mr-1" />
                    {f.level}
                  </Badge>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {f.location || (f.page ? `第 ${f.page} 页` : "")}
                  </span>
                </div>
                <div className="text-sm font-semibold leading-snug">{f.message}</div>
                {f.suggestion && (
                  <div className="text-xs text-muted-foreground">建议：{f.suggestion}</div>
                )}
              </button>
            ))
          )}
        </TabsContent>

        <TabsContent value="annotations" className="flex-1 overflow-y-auto p-3 space-y-2 mt-0">
          {!activeDelivery ? (
            <div className="py-12 text-center text-sm text-muted-foreground space-y-1.5">
              <SquarePen className="h-6 w-6 mx-auto opacity-35" />
              <div>版面交付后可在此查看并销项校对坐标批注</div>
            </div>
          ) : annotations.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground space-y-1.5">
              <SquarePen className="h-6 w-6 mx-auto opacity-40" />
              <div>当前版本暂无校对批注</div>
              {canAnnotate && <div>点击顶部「框选批注」即可在画布任意位置拉框批注</div>}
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
                  if (isMobile) setMobilePane("canvas");
                }}
                className={cn(
                  "rounded-xl border border-border p-3.5 space-y-2 hover:bg-secondary/30 cursor-pointer transition-all",
                  activeAnnotationId === ann.id && "ring-2 ring-primary border-primary/60"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-mono font-semibold">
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
                <p className="text-sm leading-relaxed">{ann.comment}</p>
                <div className="text-xs text-muted-foreground flex items-center justify-between">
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
                      className="h-8 text-xs flex-1"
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
                        className="h-8 text-xs flex-1"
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
                        className="h-8 text-xs"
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
                    <span className="text-xs text-emerald-700 dark:text-emerald-400">
                      ✓ 已由 {ann.resolver_name || "校对"} 核验销项
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </TabsContent>
      </Tabs>
    </>
  );

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {isMobile ? (
        <>
          {/* Mobile 3-Segment Workbench Switcher */}
          <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5 grid grid-cols-3 gap-1">
            {[
              { k: "queue" as const, label: `队列 (${visibleSlots.length})` },
              {
                k: "canvas" as const,
                label: activeSlot ? `画布 · ${formatSlotPageRange(activeSlot)}` : "看样画布",
              },
              {
                k: "inspector" as const,
                label: `体检/批注 (${findings.length + annotations.length})`,
              },
            ].map((tab) => (
              <button
                key={tab.k}
                type="button"
                onClick={() => setMobilePane(tab.k)}
                className={cn(
                  "rounded-md py-1.5 px-1.5 text-sm font-medium truncate transition-colors cursor-pointer",
                  mobilePane === tab.k
                    ? "bg-primary text-primary-foreground shadow-2xs"
                    : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {mobilePane === "queue" ? (
            <div className="flex-1 min-h-0 flex flex-col bg-card/60 overflow-hidden">
              {queuePaneContent}
            </div>
          ) : !activeSlot ? (
            emptySlotStage
          ) : mobilePane === "canvas" ? (
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              {workspaceTopBar}
              {canvasPaneContent}
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col bg-card overflow-hidden">
              {inspectorPaneContent}
            </div>
          )}
        </>
      ) : (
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
            {queuePaneContent}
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
              emptySlotStage
            ) : (
              <>
                {workspaceTopBar}

                {/* Inner Resizable Split: Center Canvas (68%) | Right Preflight & Annotations (32%) */}
                <ResizablePanelGroup
                  storageId="sophora-studio-inner"
                  orientation="horizontal"
                  className="flex-1 min-h-0"
                >
                  <ResizablePanel
                    id="studio-canvas"
                    defaultSize="68%"
                    minSize="42%"
                    className="flex flex-col min-w-0 relative overflow-hidden"
                  >
                    {canvasPaneContent}
                  </ResizablePanel>

                  <ResizableHandle />

                  <ResizablePanel
                    id="studio-inspector"
                    defaultSize="32%"
                    minSize="20%"
                    maxSize="48%"
                    className="flex flex-col bg-card min-w-0 overflow-hidden"
                  >
                    {inspectorPaneContent}
                  </ResizablePanel>
                </ResizablePanelGroup>
              </>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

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
                <div className="text-xs text-primary mt-1">
                  已选文件：<span className="font-mono">{uploadFile.name}</span>
                </div>
              )}
            </div>

            {openAnnotations.length > 0 && (
              <div className="space-y-2 rounded-xl border border-border bg-secondary/30 p-3">
                <div className="text-sm font-semibold">
                  勾选本次新版本已解决的校对批注（自动标为 Fixed）
                </div>
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {openAnnotations.map((ann) => (
                    <label
                      key={ann.id}
                      className="flex items-start gap-2 text-sm cursor-pointer rounded p-1.5 hover:bg-card"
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
