import * as React from "react";
import {
  Group,
  Panel,
  Separator,
  useDefaultLayout,
  usePanelRef,
  type GroupProps,
  type LayoutStorage,
  type PanelImperativeHandle,
  type PanelProps,
  type SeparatorProps,
} from "react-resizable-panels";
import { GripVertical, GripHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";

const safeStorage: LayoutStorage = {
  getItem(key: string) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // ignore storage quota errors
    }
  },
};

export interface ResizablePanelGroupProps extends Omit<GroupProps, "id"> {
  /** Unique localStorage key to persist user-dragged ratios across reloads */
  storageId?: string;
  id?: string;
}

function PersistedPanelGroup({
  storageId,
  className,
  orientation = "horizontal",
  onLayoutChanged,
  ...props
}: ResizablePanelGroupProps & { storageId: string }) {
  const { defaultLayout, onLayoutChanged: persistLayout } = useDefaultLayout({
    id: storageId,
    storage: safeStorage,
  });

  return (
    <Group
      id={storageId}
      orientation={orientation}
      defaultLayout={defaultLayout}
      onLayoutChanged={(layout, meta) => {
        persistLayout(layout, meta);
        onLayoutChanged?.(layout, meta);
      }}
      className={cn(
        "flex h-full w-full",
        orientation === "vertical" ? "flex-col" : "flex-row",
        className
      )}
      {...props}
    />
  );
}

export function ResizablePanelGroup({
  storageId,
  className,
  orientation = "horizontal",
  ...props
}: ResizablePanelGroupProps) {
  if (storageId) {
    return (
      <PersistedPanelGroup
        storageId={storageId}
        orientation={orientation}
        className={className}
        {...props}
      />
    );
  }
  return (
    <Group
      orientation={orientation}
      className={cn(
        "flex h-full w-full",
        orientation === "vertical" ? "flex-col" : "flex-row",
        className
      )}
      {...props}
    />
  );
}

export function ResizablePanel({ className, ...props }: PanelProps) {
  return <Panel className={cn("min-w-0 min-h-0", className)} {...props} />;
}

export interface ResizableHandleProps extends SeparatorProps {
  withHandle?: boolean;
  orientation?: "horizontal" | "vertical";
}

export function ResizableHandle({
  withHandle = true,
  orientation = "horizontal",
  className,
  ...props
}: ResizableHandleProps) {
  const isVerticalSplit = orientation === "vertical";

  return (
    <Separator
      className={cn(
        "group relative flex shrink-0 items-center justify-center bg-border/80 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary",
        isVerticalSplit
          ? "h-px w-full cursor-row-resize py-[3px] bg-clip-content hover:bg-primary/60 data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary"
          : "w-px h-full cursor-col-resize px-[3px] bg-clip-content hover:bg-primary/60 data-[separator=hover]:bg-primary/60 data-[separator=active]:bg-primary",
        className
      )}
      title="拖动调节分栏比例（双击重置）"
      {...props}
    >
      {withHandle && (
        <div
          className={cn(
            "z-10 flex items-center justify-center rounded-sm border border-border/90 bg-card text-muted-foreground/70 shadow-2xs transition-all opacity-60 group-hover:opacity-100 group-hover:border-primary/60 group-hover:text-primary group-data-[separator=active]:opacity-100 group-data-[separator=active]:border-primary group-data-[separator=active]:bg-primary/10 group-data-[separator=active]:text-primary",
            isVerticalSplit ? "h-3 w-7" : "h-7 w-3"
          )}
        >
          {isVerticalSplit ? (
            <GripHorizontal className="h-2.5 w-2.5" />
          ) : (
            <GripVertical className="h-2.5 w-2.5" />
          )}
        </div>
      )}
    </Separator>
  );
}

export { usePanelRef, type PanelImperativeHandle };
