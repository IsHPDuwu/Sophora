import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  FileCode2,
  FileText,
  Layers,
  Link2,
  Paintbrush,
  Plus,
  Printer,
  Search,
  User,
} from "lucide-react";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, formatSlotPageRange, ROLE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

interface CommandItem {
  id: string;
  group: "快捷指令" | "当前刊期坑位" | "投稿文稿" | "编辑部成员";
  title: string;
  subtitle?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

export function CommandPalette() {
  const navigate = useNavigate();
  const {
    activePublicationId,
    activeIssueId,
    commandPaletteOpen,
    setCommandPaletteOpen,
    setCreateIssueModalOpen,
  } = useAppStore();
  const roles = useActiveRoles();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Cmd/Ctrl + K global shortcut (registered once)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const state = useAppStore.getState();
        state.setCommandPaletteOpen(!state.commandPaletteOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (commandPaletteOpen) {
      setQuery("");
      setSelectedIndex(0);
    }
  }, [commandPaletteOpen]);

  const slotsQuery = useQuery({
    queryKey: ["issue-slots", activeIssueId],
    enabled: commandPaletteOpen && Boolean(activeIssueId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}/slots", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const subsQuery = useQuery({
    queryKey: ["submissions", activePublicationId],
    enabled: commandPaletteOpen && Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const membersQuery = useQuery({
    queryKey: ["pub-members", activePublicationId],
    enabled: commandPaletteOpen && Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications/current/members");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const allItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [];
    const close = () => setCommandPaletteOpen(false);

    // Pinned quick actions
    if (roles.has("chief_editor")) {
      items.push(
        {
          id: "act-new-slot",
          group: "快捷指令",
          title: "新增版面坑位",
          subtitle: "在当前刊期电子落版总控台添加外封 / 前置页 / 目录 / 正文坑位",
          icon: <Plus className="h-4 w-4 text-primary" />,
          onSelect: () => {
            close();
            navigate("/flatplan?action=new-slot");
          },
        },
        {
          id: "act-new-issue",
          group: "快捷指令",
          title: "新建刊期",
          subtitle: "在当前刊物工作空间创建新刊期与书脊规格",
          icon: <Layers className="h-4 w-4 text-primary" />,
          onSelect: () => {
            close();
            setCreateIssueModalOpen(true);
          },
        }
      );
    }

    if (roles.has("chief_editor") || roles.has("text_editor")) {
      items.push({
        id: "act-invite",
        group: "快捷指令",
        title: "生成外部作者免登约稿链接",
        subtitle: "创建带有效期的 Magic Upload Token",
        icon: <Link2 className="h-4 w-4 text-primary" />,
        onSelect: () => {
          close();
          navigate("/submissions?action=new-invite");
        },
      });
    }

    if (roles.has("chief_editor") || roles.has("designer") || roles.has("proofreader")) {
      items.push({
        id: "act-studio",
        group: "快捷指令",
        title: "上传版面交付物 / 看样校对台",
        subtitle: "直达一体化排版与看样校对台下载素材包、上传 PDF 或框选批注",
        icon: <Paintbrush className="h-4 w-4 text-primary" />,
        onSelect: () => {
          close();
          navigate("/studio");
        },
      });
    }

    if (roles.has("chief_editor")) {
      items.push(
        {
          id: "act-export",
          group: "快捷指令",
          title: "导出清样 / 双轨成刊包",
          subtitle: "进入拼版与成刊工坊生成印刷交付包与电子传阅版",
          icon: <Printer className="h-4 w-4 text-primary" />,
          onSelect: () => {
            close();
            navigate("/assembly");
          },
        },
        {
          id: "act-preflight",
          group: "快捷指令",
          title: "打开沙箱体检规则引擎",
          subtitle: "编辑 Python 预检脚本或复制 LLM 编写提示词",
          icon: <FileCode2 className="h-4 w-4 text-primary" />,
          onSelect: () => {
            close();
            navigate("/preflight");
          },
        }
      );
    }

    // Active issue slots
    for (const s of slotsQuery.data ?? []) {
      const range = formatSlotPageRange(s);
      items.push({
        id: `slot-${s.id}`,
        group: "当前刊期坑位",
        title: `${range} · ${s.section_name}`,
        subtitle: s.submission_title
          ? `《${s.submission_title}》${s.designer_name ? ` · 美编 ${s.designer_name}` : ""}`
          : s.designer_name
            ? `美编 ${s.designer_name}`
            : "未绑定文稿",
        icon: <Layers className="h-4 w-4 text-muted-foreground" />,
        onSelect: () => {
          close();
          navigate(`/studio?slotId=${s.id}`);
        },
      });
    }

    // Submissions
    for (const sub of subsQuery.data ?? []) {
      items.push({
        id: `sub-${sub.id}`,
        group: "投稿文稿",
        title: sub.title,
        subtitle: `作者 ${sub.author_name} · ${sub.latest_word_count ?? 0} 字 · v${sub.latest_version_num ?? 1}`,
        icon: <FileText className="h-4 w-4 text-muted-foreground" />,
        onSelect: () => {
          close();
          navigate(`/submissions?submissionId=${sub.id}`);
        },
      });
    }

    // Members
    for (const m of membersQuery.data ?? []) {
      items.push({
        id: `mem-${m.id}`,
        group: "编辑部成员",
        title: m.display_name,
        subtitle: `@${m.username} · ${m.roles.map((r) => ROLE_LABELS[r] ?? r).join(" / ")}`,
        icon: <User className="h-4 w-4 text-muted-foreground" />,
        onSelect: () => {
          close();
          navigate("/settings");
        },
      });
    }

    return items;
  }, [roles, slotsQuery.data, subsQuery.data, membersQuery.data, navigate, setCommandPaletteOpen, setCreateIssueModalOpen]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems.slice(0, 18);
    return allItems
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          (item.subtitle ?? "").toLowerCase().includes(q) ||
          item.group.toLowerCase().includes(q)
      )
      .slice(0, 20);
  }, [allItems, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activeIndex = filtered.length > 0 ? Math.min(selectedIndex, filtered.length - 1) : 0;

  useEffect(() => {
    if (!commandPaletteOpen) return;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, commandPaletteOpen]);

  const grouped = useMemo(() => {
    const groups: Array<{ name: string; items: Array<CommandItem & { flatIdx: number }> }> = [];
    const map = new Map<string, Array<CommandItem & { flatIdx: number }>>();
    filtered.forEach((item, flatIdx) => {
      let arr = map.get(item.group);
      if (!arr) {
        arr = [];
        map.set(item.group, arr);
        groups.push({ name: item.group, items: arr });
      }
      arr.push({ ...item, flatIdx });
    });
    return groups;
  }, [filtered]);

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (filtered.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && filtered[activeIndex]) {
      e.preventDefault();
      filtered[activeIndex].onSelect();
    }
  };

  return (
    <Dialog open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen}>
      <DialogContent hideCloseButton className="max-w-xl p-0 overflow-hidden gap-0">
        <DialogTitle className="sr-only">全局指令面板</DialogTitle>
        <div className="flex items-center border-b border-border px-4 h-12 gap-2.5">
          <Search className="h-4 w-4 text-muted-foreground shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder="搜索坑位、文章标题、编辑部成员，或触发快捷指令..."
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          <kbd className="text-xs font-mono px-1.5 py-0.5 rounded border border-border text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div className="max-h-[400px] overflow-y-auto p-2 space-y-3">
          {grouped.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              未匹配到相关坑位、文稿或指令
            </div>
          ) : (
            grouped.map((g) => (
              <div key={g.name}>
                <div className="px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {g.name}
                </div>
                <div className="space-y-0.5">
                  {g.items.map((item) => (
                    <button
                      key={item.id}
                      ref={(el) => {
                        itemRefs.current[item.flatIdx] = el;
                      }}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(item.flatIdx)}
                      onClick={item.onSelect}
                      className={cn(
                        "w-full flex items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer",
                        activeIndex === item.flatIdx
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-secondary/60"
                      )}
                    >
                      <span className="shrink-0">{item.icon}</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium truncate">{item.title}</div>
                        {item.subtitle && (
                          <div className="text-xs text-muted-foreground truncate">
                            {item.subtitle}
                          </div>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="border-t border-border px-4 py-2 bg-secondary/30 flex items-center justify-between text-xs text-muted-foreground">
          <span>↑↓ 选择 · Enter 执行</span>
          <span className="font-mono">⌘K / Ctrl+K</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
