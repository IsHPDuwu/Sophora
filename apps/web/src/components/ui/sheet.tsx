import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { GripVertical, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/lib/useIsMobile";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  /** Default fluid width in viewport width percentage (default: 38vw per spec) */
  defaultWidthVw?: number;
  minWidthVw?: number;
  maxWidthVw?: number;
  storageKey?: string;
  resizable?: boolean;
}

function readStoredVw(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(max, Math.max(min, parsed));
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function SheetContent({
  className,
  children,
  defaultWidthVw = 38,
  minWidthVw = 24,
  maxWidthVw = 78,
  storageKey = "sophora-sheet-width-vw",
  resizable = true,
  style,
  ...props
}: SheetContentProps) {
  const isMobile = useIsMobile(639);
  const [widthVw, setWidthVw] = React.useState<number>(() =>
    readStoredVw(storageKey, defaultWidthVw, minWidthVw, maxWidthVw)
  );
  const [dragging, setDragging] = React.useState(false);
  const dragCleanupRef = React.useRef<(() => void) | null>(null);

  React.useEffect(() => {
    setWidthVw(readStoredVw(storageKey, defaultWidthVw, minWidthVw, maxWidthVw));
  }, [storageKey, defaultWidthVw, minWidthVw, maxWidthVw]);

  React.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizable) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    setDragging(true);

    const calcClampedVw = (clientX: number) => {
      if (window.innerWidth <= 0) return defaultWidthVw;
      const vw = ((window.innerWidth - clientX) / window.innerWidth) * 100;
      return Math.min(maxWidthVw, Math.max(minWidthVw, Number(vw.toFixed(1))));
    };

    const onMove = (ev: PointerEvent) => {
      setWidthVw(calcClampedVw(ev.clientX));
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragCleanupRef.current = null;
    };

    const onUp = (ev: PointerEvent) => {
      setDragging(false);
      const clamped = calcClampedVw(ev.clientX);
      setWidthVw(clamped);
      try {
        window.localStorage.setItem(storageKey, String(clamped));
      } catch {
        // ignore
      }
      cleanup();
    };

    const onCancel = () => {
      setDragging(false);
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const resetWidth = () => {
    setWidthVw(defaultWidthVw);
    try {
      window.localStorage.setItem(storageKey, String(defaultWidthVw));
    } catch {
      // ignore
    }
  };

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px] transition-opacity" />
      <DialogPrimitive.Content
        style={isMobile ? style : { width: `${widthVw}vw`, ...style }}
        className={cn(
          "fixed inset-y-0 right-0 z-50 flex h-full w-full sm:min-w-[22rem] sm:max-w-[92vw] flex-col border-l border-border bg-card shadow-2xl outline-none",
          dragging && "select-none",
          className
        )}
        {...props}
      >
        {resizable && !isMobile && (
          <div
            onPointerDown={handlePointerDown}
            onDoubleClick={resetWidth}
            title="拖动左边缘调节抽屉宽度（双击恢复默认 38vw）"
            className={cn(
              "group absolute inset-y-0 -left-1.5 z-20 flex w-3 cursor-col-resize items-center justify-center",
              dragging && "bg-primary/15"
            )}
          >
            <div
              className={cn(
                "h-full w-0.5 transition-colors",
                dragging ? "bg-primary" : "bg-transparent group-hover:bg-primary/60"
              )}
            />
            <div
              className={cn(
                "absolute left-0 flex h-8 w-3 items-center justify-center rounded-sm border border-border bg-card text-muted-foreground/80 shadow-xs transition-opacity",
                dragging ? "opacity-100 border-primary text-primary" : "opacity-0 group-hover:opacity-100"
              )}
            >
              <GripVertical className="h-3 w-3" />
            </div>
          </div>
        )}
        {children}
        <DialogPrimitive.Close
          aria-label="关闭抽屉"
          className="absolute right-4 top-3.5 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
        >
          <X className="h-4 w-4" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function SheetHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex flex-col space-y-1 border-b border-border px-5 py-4 pr-12 shrink-0", className)}
      {...props}
    />
  );
}

export function SheetTitle({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      className={cn("text-lg font-bold font-editorial tracking-tight", className)}
      {...props}
    />
  );
}

export function SheetDescription({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}
