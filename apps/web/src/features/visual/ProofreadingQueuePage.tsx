import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CheckCircle2, Eye, MessageSquareWarning } from "lucide-react";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, formatSlotPageRange, getSlotPipelineStage, SLOT_TYPE_LABELS } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";

export function ProofreadingQueuePage() {
  const navigate = useNavigate();
  const activeIssueId = useAppStore((s) => s.activeIssueId);
  const [filter, setFilter] = useState<"todo" | "delivered" | "approved">("todo");

  const slotsQuery = useQuery({
    queryKey: ["issue-slots", activeIssueId],
    enabled: Boolean(activeIssueId),
    refetchInterval: 10000,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const allSlots = slotsQuery.data ?? [];
  const todoSlots = allSlots.filter(
    (s) => s.status === "in_proofreading" || s.status === "layout_revision"
  );
  const deliveredSlots = allSlots.filter((s) => Boolean(s.latest_delivery));
  const approvedSlots = allSlots.filter((s) => s.status === "approved");

  const list =
    filter === "todo" ? todoSlots : filter === "approved" ? approvedSlots : deliveredSlots;

  return (
    <div className="flex flex-col h-full">
      {/* Top 48px Toolbar */}
      <div className="h-12 shrink-0 border-b border-border bg-card/60 px-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Eye className="h-4 w-4 text-primary" />
          <span className="font-editorial font-bold text-sm">看样与校对台</span>
          <div className="inline-flex rounded-lg border border-border bg-secondary/60 p-0.5 ml-2">
            {[
              { k: "todo" as const, label: `待二校 / 待核验 (${todoSlots.length})` },
              { k: "delivered" as const, label: `全部已交稿 (${deliveredSlots.length})` },
              { k: "approved" as const, label: `已过审 (${approvedSlots.length})` },
            ].map((item) => (
              <button
                key={item.k}
                type="button"
                onClick={() => setFilter(item.k)}
                className={cn(
                  "rounded-md px-2.5 py-0.5 text-xs font-medium cursor-pointer",
                  filter === item.k
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <span className="text-xs text-muted-foreground hidden md:inline">
          点击任意版面进入全屏三栏 PDF.js + Konva 看样器（支持圈点批注与叠图对比）
        </span>
      </div>

      {/* Main Queue */}
      <div className="flex-1 overflow-y-auto p-5">
        {!activeIssueId ? (
          <div className="max-w-md mx-auto mt-12 rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
            <Eye className="h-8 w-8 mx-auto text-muted-foreground/50" />
            <div className="font-editorial font-bold text-lg">尚未选择刊期</div>
            <p className="text-xs text-muted-foreground">请从顶部刊期选择器切换到在编刊期。</p>
          </div>
        ) : list.length === 0 ? (
          <div className="max-w-lg mx-auto mt-12 rounded-2xl border border-dashed border-border bg-card p-8 text-center space-y-3">
            <CheckCircle2 className="h-9 w-9 mx-auto text-emerald-600/80" />
            <div className="font-editorial font-bold text-lg">
              {filter === "todo" ? "当前没有待人工二校的版面" : "暂无匹配版面"}
            </div>
            <p className="text-xs text-muted-foreground">
              版面通过无网 Python 沙箱印前体检后，会自动流入此待校队列供校对人员圈点批注与核验销项。
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              {filter === "todo" && deliveredSlots.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setFilter("delivered")}>
                  查看全部已交稿版面 ({deliveredSlots.length})
                </Button>
              )}
              <Button size="sm" asChild>
                <Link to="/flatplan">返回电子落版总控台</Link>
              </Button>
            </div>
          </div>
        ) : (
          <div className="max-w-6xl mx-auto grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {list.map((slot) => {
              const stage = getSlotPipelineStage(slot);
              const thumbs = (slot.latest_delivery?.thumbnails_meta ?? []) as Array<{
                page?: number;
                url?: string;
              }>;
              return (
                <Card
                  key={slot.id}
                  className="overflow-hidden flex flex-col hover:border-primary/50 transition-colors"
                >
                  <div className="px-3.5 py-2.5 border-b border-border bg-secondary/35 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-mono text-xs font-bold text-primary">
                        {formatSlotPageRange(slot)}
                      </span>
                      <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                        {SLOT_TYPE_LABELS[slot.slot_type]}
                      </Badge>
                    </div>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium",
                        stage.badgeClass
                      )}
                    >
                      <span className={cn("h-1.5 w-1.5 rounded-full", stage.dotClass)} />
                      {stage.label}
                    </span>
                  </div>

                  {/* Thumbnail Preview Strip */}
                  <div
                    onClick={() => navigate(`/viewer/${slot.id}`)}
                    className="p-3 bg-muted/40 flex items-center justify-center gap-2 min-h-[156px] cursor-pointer hover:bg-muted/70 transition-colors"
                  >
                    {thumbs.length > 0 ? (
                      thumbs.slice(0, 2).map((th, idx) => (
                        <div
                          key={idx}
                          className="relative aspect-[210/297] h-[140px] rounded border border-border bg-white shadow-xs overflow-hidden"
                        >
                          <img
                            src={th.url}
                            alt={`P${th.page ?? idx + 1}`}
                            className="w-full h-full object-cover"
                            loading="lazy"
                          />
                          <span className="absolute bottom-0.5 right-0.5 bg-black/65 text-white font-mono text-[9px] px-1 rounded">
                            {th.page ?? idx + 1}
                          </span>
                        </div>
                      ))
                    ) : (
                      <span className="text-xs text-muted-foreground">暂无预览缩略图</span>
                    )}
                  </div>

                  <CardContent className="p-3.5 space-y-3 flex-1 flex flex-col justify-between">
                    <div>
                      <div className="font-semibold text-sm truncate">{slot.section_name}</div>
                      <div className="text-xs text-muted-foreground truncate">
                        {slot.submission_title || "—"} · 美编：{slot.designer_name || "未指派"}
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-xs font-mono pt-2 border-t border-border/70">
                      <div className="flex items-center gap-2">
                        <span>v{slot.latest_delivery?.version_num ?? 1}</span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-0.5",
                            slot.open_annotations_count > 0
                              ? "text-red-600 font-bold"
                              : "text-muted-foreground"
                          )}
                        >
                          <MessageSquareWarning className="h-3 w-3" /> Open:{slot.open_annotations_count}
                        </span>
                        <span
                          className={cn(
                            slot.fixed_annotations_count > 0
                              ? "text-sky-600 font-bold"
                              : "text-muted-foreground"
                          )}
                        >
                          Fixed:{slot.fixed_annotations_count}
                        </span>
                      </div>
                      <Button size="sm" className="h-7 text-xs" onClick={() => navigate(`/viewer/${slot.id}`)}>
                        全屏看样 <ArrowUpRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
