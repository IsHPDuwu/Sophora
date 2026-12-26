import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Eye, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { apiClient, extractErrorMessage } from "@/lib/api";

interface DocEditorInstance {
  destroyEditor: () => void;
  refreshHistory?: (data: Record<string, unknown>) => void;
  setHistoryData?: (data: Record<string, unknown>) => void;
}

interface DocsAPIGlobal {
  DocEditor: new (placeholderId: string, config: Record<string, unknown>) => DocEditorInstance;
}

declare global {
  interface Window {
    DocsAPI?: DocsAPIGlobal;
  }
}

const scriptLoadPromises = new Map<string, Promise<void>>();

function loadOnlyOfficeScript(scriptUrl: string): Promise<void> {
  if (typeof window !== "undefined" && window.DocsAPI?.DocEditor) {
    return Promise.resolve();
  }
  const existing = scriptLoadPromises.get(scriptUrl);
  if (existing) return existing;

  const promise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = scriptUrl;
    script.async = true;
    script.onload = () => {
      if (window.DocsAPI?.DocEditor) {
        resolve();
      } else {
        scriptLoadPromises.delete(scriptUrl);
        reject(new Error("OnlyOffice DocsAPI 未初始化，请检查代理路径 /onlyoffice/"));
      }
    };
    script.onerror = () => {
      scriptLoadPromises.delete(scriptUrl);
      script.remove();
      reject(new Error("无法加载 OnlyOffice Docs 脚本，请确认文档服务已启动"));
    };
    document.head.appendChild(script);
  });

  scriptLoadPromises.set(scriptUrl, promise);
  return promise;
}

function resolveDocumentServerBase(configuredUrl: string): string {
  const trimmed = configuredUrl.replace(/\/+$/, "");
  if (typeof window !== "undefined") {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      if (parsed.pathname === "/onlyoffice") {
        return `${window.location.origin}/onlyoffice`;
      }
    } catch {
      // fall through
    }
  }
  return trimmed;
}

interface OnlyOfficeEditorProps {
  submissionId?: string;
  versionId?: string;
  enableHistory?: boolean;
  documentServerUrl: string;
  config: Record<string, unknown>;
  documentKey: string;
  loadingTitle?: string;
  loadingSubtitle?: string;
  fallbackButtonLabel?: string;
  onDirtyChange?: (isDirty: boolean) => void;
  onFallbackMsPreview?: () => void;
  onHistoryClose?: () => Promise<unknown> | void;
}

export function OnlyOfficeEditor({
  submissionId,
  versionId,
  enableHistory,
  documentServerUrl,
  config,
  documentKey,
  loadingTitle = "正在启动 OnlyOffice Docs 在线审校工作台...",
  loadingSubtitle = "支持原生 Word 排版编辑、修订追踪与批注气泡（自动保存并支持 Ctrl+S 实时落盘）",
  fallbackButtonLabel = "切换至 MS 预览",
  onDirtyChange,
  onFallbackMsPreview,
  onHistoryClose,
}: OnlyOfficeEditorProps) {
  const rawId = useId();
  const containerId = `sophora-onlyoffice-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const editorRef = useRef<DocEditorInstance | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const isDirtyRef = useRef(false);
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const onHistoryCloseRef = useRef(onHistoryClose);
  onHistoryCloseRef.current = onHistoryClose;

  const historyEnabled = enableHistory ?? Boolean(submissionId && versionId);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const configJson = JSON.stringify(config);
  const latestConfigJsonRef = useRef(configJson);
  latestConfigJsonRef.current = configJson;

  // Global anti-data-loss browser unload guard shared by both editorial desk & author portal
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!isDirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, []);

  useEffect(() => {
    let cancelled = false;
    isDirtyRef.current = false;
    onDirtyRef.current?.(false);
    setLoading(true);
    setErrorMsg(null);

    const serverBase = resolveDocumentServerBase(documentServerUrl);
    const scriptUrl = `${serverBase}/web-apps/apps/api/documents/api.js`;

    // Recreate a fresh mount target inside hostRef so DocEditor never clashes with React's DOM node
    const hostEl = hostRef.current;
    if (!hostEl) return;
    hostEl.innerHTML = "";
    const mountEl = document.createElement("div");
    mountEl.id = containerId;
    mountEl.style.width = "100%";
    mountEl.style.height = "100%";
    hostEl.appendChild(mountEl);

    loadOnlyOfficeScript(scriptUrl)
      .then(() => {
        if (cancelled) return;
        const parsedConfig = JSON.parse(configJson) as Record<string, unknown>;
        const historyEvents: Record<string, unknown> =
          historyEnabled && submissionId && versionId
            ? {
                onRequestHistory: async () => {
                  try {
                    const { data, error } = await apiClient.GET(
                      "/api/v1/submissions/{submission_id}/versions/{version_id}/onlyoffice-history",
                      {
                        params: {
                          path: { submission_id: submissionId, version_id: versionId },
                        },
                      }
                    );
                    if (cancelled) return;
                    if (error || !data) {
                      toast.error(`加载版本历史失败：${extractErrorMessage(error)}`);
                      return;
                    }
                    editorRef.current?.refreshHistory?.(data as unknown as Record<string, unknown>);
                  } catch (err) {
                    if (!cancelled) {
                      toast.error(`加载版本历史失败：${extractErrorMessage(err)}`);
                    }
                  }
                },
                onRequestHistoryData: async (ev: { data?: number | string }) => {
                  const rev = Number(ev?.data);
                  if (!Number.isFinite(rev) || rev < 1) return;
                  try {
                    const { data, error } = await apiClient.GET(
                      "/api/v1/submissions/{submission_id}/versions/{version_id}/onlyoffice-history/{rev}",
                      {
                        params: {
                          path: { submission_id: submissionId, version_id: versionId, rev },
                        },
                      }
                    );
                    if (cancelled) return;
                    if (error || !data) {
                      toast.error(`加载修订 v${rev} 差异失败：${extractErrorMessage(error)}`);
                      return;
                    }
                    editorRef.current?.setHistoryData?.(data as unknown as Record<string, unknown>);
                  } catch (err) {
                    if (!cancelled) {
                      toast.error(`加载修订 v${rev} 差异失败：${extractErrorMessage(err)}`);
                    }
                  }
                },
                onRequestHistoryClose: () => {
                  if (cancelled) return;
                  const beforeJson = latestConfigJsonRef.current;
                  if (onHistoryCloseRef.current) {
                    void Promise.resolve(onHistoryCloseRef.current())
                      .then(() => {
                        if (!cancelled && latestConfigJsonRef.current === beforeJson) {
                          setRetryTick((t) => t + 1);
                        }
                      })
                      .catch(() => {
                        if (!cancelled) setRetryTick((t) => t + 1);
                      });
                  } else {
                    setRetryTick((t) => t + 1);
                  }
                },
              }
            : {};

        const fullConfig: Record<string, unknown> = {
          ...parsedConfig,
          width: "100%",
          height: "100%",
          events: {
            onAppReady: () => {
              if (!cancelled) setLoading(false);
            },
            onDocumentReady: () => {
              if (!cancelled) setLoading(false);
            },
            onDocumentStateChange: (ev: { data?: boolean }) => {
              const dirty = Boolean(ev?.data);
              isDirtyRef.current = dirty;
              if (!cancelled && onDirtyRef.current) {
                onDirtyRef.current(dirty);
              }
            },
            ...historyEvents,
            onError: (ev: { data?: { errorCode?: number; errorDescription?: string } | string }) => {
              if (cancelled) return;
              const desc =
                typeof ev?.data === "string"
                  ? ev.data
                  : ev?.data?.errorDescription ||
                    (ev?.data?.errorCode ? `错误码 ${ev.data.errorCode}` : "文档加载失败");
              setLoading(false);
              setErrorMsg(`OnlyOffice 编辑器报错：${desc}`);
            },
          },
        };

        if (!window.DocsAPI?.DocEditor) {
          throw new Error("OnlyOffice DocsAPI 不可用");
        }
        editorRef.current = new window.DocsAPI.DocEditor(containerId, fullConfig);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setErrorMsg(err instanceof Error ? err.message : "加载 OnlyOffice 文档服务失败");
      });

    return () => {
      cancelled = true;
      isDirtyRef.current = false;
      if (editorRef.current) {
        try {
          editorRef.current.destroyEditor();
        } catch {
          // ignore destroy errors during unmount
        }
        editorRef.current = null;
      }
      if (hostEl) {
        hostEl.innerHTML = "";
      }
    };
  }, [
    containerId,
    historyEnabled,
    submissionId,
    versionId,
    documentServerUrl,
    documentKey,
    configJson,
    retryTick,
  ]);

  return (
    <div className="relative flex-1 min-h-0 w-full h-full rounded-xl border border-border bg-card overflow-hidden shadow-xs">
      <div ref={hostRef} className="w-full h-full" />

      {loading && !errorMsg && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-card/95 backdrop-blur-xs p-6 text-center">
          <Loader2 className="h-7 w-7 animate-spin text-primary" />
          <div className="space-y-1">
            <div className="text-sm font-medium text-foreground">{loadingTitle}</div>
            <div className="text-xs text-muted-foreground">{loadingSubtitle}</div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3.5 bg-card/98 p-6 text-center">
          <div className="h-11 w-11 rounded-xl bg-destructive/10 text-destructive flex items-center justify-center">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="space-y-1 max-w-md">
            <div className="text-sm font-semibold text-foreground">{errorMsg}</div>
            <div className="text-xs text-muted-foreground">
              OnlyOffice 首次冷启动可能需要 20～40 秒；您可点击重试，或临时切至「MS 预览」查看原稿。
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRetryTick((t) => t + 1)}
            >
              <RefreshCw className="h-3.5 w-3.5" /> 重新连接
            </Button>
            {onFallbackMsPreview && (
              <Button type="button" size="sm" onClick={onFallbackMsPreview}>
                <Eye className="h-3.5 w-3.5" /> {fallbackButtonLabel}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
