import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  BookOpen,
  Check,
  ChevronDown,
  Command,
  Compass,
  Crown,
  Eye,
  FileCode2,
  FileText,
  FolderArchive,
  KeyRound,
  LayoutList,
  LogOut,
  Moon,
  Paintbrush,
  PenTool,
  Plus,
  Printer,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, getInitials, ISSUE_STATUS_LABELS, ROLE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";

interface NavItemDef {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badgeText?: string;
  badgeVariant?: "default" | "warning" | "destructive";
}

interface NavGroupDef {
  key: string;
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  visible: boolean;
  items: NavItemDef[];
}

export function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const {
    user,
    activePublicationId,
    activeIssueId,
    setActivePublicationId,
    setActiveIssueId,
    setCommandPaletteOpen,
    createIssueModalOpen,
    setCreateIssueModalOpen,
    clearAuth,
    theme,
    toggleTheme,
    setUser,
  } = useAppStore();
  const roles = useActiveRoles();

  // Create Publication modal
  const [createPubOpen, setCreatePubOpen] = useState(false);
  const [pubName, setPubName] = useState("");
  const [pubSlug, setPubSlug] = useState("");
  const [pubDesc, setPubDesc] = useState("");
  const [pubW, setPubW] = useState("210");
  const [pubH, setPubH] = useState("297");
  const [pubBleed, setPubBleed] = useState("3");

  // Create Issue modal (globally accessible from breadcrumb header & Cmd+K)
  const [issueName, setIssueName] = useState("");
  const [issueCode, setIssueCode] = useState("");
  const [spineW, setSpineW] = useState("6.0");
  const [tocMode, setTocMode] = useState<"auto_render" | "indd_placeholder">("auto_render");

  // Change Password modal
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");

  // Global active publication issues query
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
    } else if (list.length === 0 && activeIssueId) {
      setActiveIssueId(null);
    }
  }, [issuesQuery.data, activeIssueId, setActiveIssueId]);

  const activeIssue = (issuesQuery.data ?? []).find((i) => i.id === activeIssueId) ?? null;

  // Live lightweight queries for sidebar role todo badges
  const slotsQuery = useQuery({
    queryKey: ["issue-slots", activeIssueId],
    enabled: Boolean(activePublicationId && activeIssueId),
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
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/submissions");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const pendingReviewSubs = (subsQuery.data ?? []).filter(
    (s) => s.status === "submitted" || s.status === "under_review"
  ).length;
  const myPendingLayouts = (slotsQuery.data ?? []).filter(
    (s) =>
      s.designer_id === user?.id &&
      s.status !== "approved" &&
      s.status !== "in_proofreading"
  ).length;
  const pendingProofreadSlots = (slotsQuery.data ?? []).filter(
    (s) => s.status === "in_proofreading" || s.status === "layout_revision"
  ).length;

  const createPubMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/publications", {
        body: {
          name: pubName.trim(),
          slug: pubSlug.trim().toLowerCase(),
          description: pubDesc.trim() || null,
          default_width_mm: Number(pubW) || 210,
          default_height_mm: Number(pubH) || 297,
          default_bleed_mm: Number(pubBleed) || 3,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "创建刊物失败"));
      return data;
    },
    onSuccess: async (created) => {
      toast.success(`已创建刊物工作空间「${created.name}」`);
      const meResp = await apiClient.GET("/api/v1/auth/me");
      if (meResp.data) setUser(meResp.data);
      setActivePublicationId(created.id);
      setCreatePubOpen(false);
      setPubName("");
      setPubSlug("");
      setPubDesc("");
      queryClient.invalidateQueries();
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createIssueMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/issues", {
        body: {
          name: issueName.trim(),
          issue_code: issueCode.trim(),
          spine_width_mm: Number(spineW) || 0,
          toc_mode: tocMode,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: (created) => {
      toast.success(`已创建刊期「${created.name} (${created.issue_code})」`);
      setActiveIssueId(created.id);
      setCreateIssueModalOpen(false);
      setIssueName("");
      setIssueCode("");
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      navigate("/flatplan");
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const changePwdMutation = useMutation({
    mutationFn: async () => {
      const { error } = await apiClient.POST("/api/v1/auth/change-password", {
        body: { old_password: oldPassword, new_password: newPassword },
      });
      if (error) throw new Error(extractErrorMessage(error, "修改密码失败"));
    },
    onSuccess: () => {
      toast.success("密码已更新");
      setPwdOpen(false);
      setOldPassword("");
      setNewPassword("");
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const handleLogout = async () => {
    try {
      await apiClient.POST("/api/v1/auth/logout");
    } catch {
      // ignore
    }
    clearAuth();
    queryClient.clear();
    navigate("/login");
  };

  const memberships = user?.memberships ?? [];
  const activePub = memberships.find((m) => m.publication_id === activePublicationId);

  const isSuper = Boolean(user?.is_super_admin);
  const isChief = isSuper || roles.has("chief_editor");
  const isTextEditor = isChief || roles.has("text_editor");
  const isVisual = isChief || roles.has("designer") || roles.has("proofreader");

  const navGroups: NavGroupDef[] = [
    {
      key: "overview",
      title: "总览与落版",
      icon: Compass,
      visible: true,
      items: [
        {
          to: "/flatplan",
          label: "电子落版总控台",
          icon: LayoutList,
        },
      ],
    },
    {
      key: "editorial",
      title: "采编与文字工位",
      icon: PenTool,
      visible: isTextEditor,
      items: [
        {
          to: "/submissions",
          label: "投稿池与三审台",
          icon: FileText,
          badgeText: pendingReviewSubs > 0 ? `待审 ${pendingReviewSubs}` : undefined,
          badgeVariant: "default",
        },
      ],
    },
    {
      key: "visual",
      title: "视觉与排印工位",
      icon: Paintbrush,
      visible: isVisual,
      items: [
        {
          to: "/my-layouts",
          label: "我的排版坑位",
          icon: Paintbrush,
          badgeText: myPendingLayouts > 0 ? `待交 ${myPendingLayouts}` : undefined,
          badgeVariant: "warning",
        },
        {
          to: "/proofreading",
          label: "看样与校对台",
          icon: Eye,
          badgeText: pendingProofreadSlots > 0 ? `待校 ${pendingProofreadSlots}` : undefined,
          badgeVariant: "warning",
        },
        {
          to: "/assets",
          label: "母版与字体库",
          icon: FolderArchive,
        },
      ],
    },
    {
      key: "admin",
      title: "编务与统筹管理",
      icon: Crown,
      visible: isChief,
      items: [
        {
          to: "/assembly",
          label: "拼版与成刊工坊",
          icon: Printer,
        },
        {
          to: "/preflight",
          label: "沙箱体检引擎",
          icon: FileCode2,
        },
        {
          to: "/settings",
          label: "团队与刊物设置",
          icon: Settings,
        },
      ],
    },
  ];

  const approvalPct =
    activeIssue && activeIssue.slot_count > 0
      ? Math.round((activeIssue.approved_slot_count / activeIssue.slot_count) * 100)
      : 0;

  return (
    <div className="h-screen overflow-hidden flex bg-background text-foreground">
      {/* Left 232px Role-Based Sidebar */}
      <aside className="w-[232px] shrink-0 border-r border-border bg-card flex flex-col select-none">
        {/* Merged Brand + Workspace Switcher */}
        <div className="p-2.5 border-b border-border">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className="w-full flex items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-secondary/80 transition-colors cursor-pointer text-left"
              >
                <div className="h-8 w-8 rounded-lg bg-primary text-primary-foreground flex items-center justify-center font-editorial text-base font-bold shrink-0 shadow-xs">
                  槐
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-editorial font-bold text-sm truncate leading-tight">
                    {activePub ? activePub.publication_name : "槐序 · Sophora"}
                  </div>
                  <div className="text-[10px] text-muted-foreground truncate mt-0.5">
                    {activePub
                      ? Array.from(roles)
                          .slice(0, 3)
                          .map((r) => ROLE_LABELS[r] ?? r)
                          .join(" · ") || (isSuper ? "系统超管" : "成员")
                      : "未选择刊物工作空间"}
                  </div>
                </div>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                align="start"
                sideOffset={6}
                className="z-50 w-60 rounded-xl border border-border bg-popover p-1.5 shadow-xl"
              >
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  切换刊物工作空间
                </div>
                {memberships.length > 0 ? (
                  memberships.map((m) => (
                    <DropdownMenu.Item
                      key={m.publication_id}
                      onSelect={() => {
                        setActivePublicationId(m.publication_id);
                        queryClient.invalidateQueries();
                      }}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs outline-none hover:bg-accent cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">{m.publication_name}</div>
                        <div className="text-[10px] text-muted-foreground truncate">
                          {m.roles.map((r) => ROLE_LABELS[r] ?? r).join(" · ")}
                        </div>
                      </div>
                      {m.publication_id === activePublicationId && (
                        <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                      )}
                    </DropdownMenu.Item>
                  ))
                ) : (
                  <div className="px-2 py-2 text-xs text-muted-foreground">暂无刊物</div>
                )}
                {isSuper && (
                  <>
                    <DropdownMenu.Separator className="my-1 h-px bg-border" />
                    <DropdownMenu.Item
                      onSelect={() => setCreatePubOpen(true)}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-primary outline-none hover:bg-accent cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" /> 新建刊物工作空间
                    </DropdownMenu.Item>
                  </>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {/* Role-Based Navigation Groups */}
        <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-4">
          {navGroups
            .filter((g) => g.visible)
            .map((group) => {
              const GroupIcon = group.icon;
              return (
                <div key={group.key} className="space-y-1">
                  <div className="px-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground/85">
                    <GroupIcon className="h-3 w-3" />
                    <span>{group.title}</span>
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((item) => {
                      const ItemIcon = item.icon;
                      return (
                        <NavLink
                          key={item.to}
                          to={item.to}
                          className={({ isActive }) =>
                            cn(
                              "flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-colors",
                              isActive
                                ? "bg-primary/12 text-primary font-semibold"
                                : "text-foreground/75 hover:bg-secondary hover:text-foreground"
                            )
                          }
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <ItemIcon className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{item.label}</span>
                          </span>
                          {item.badgeText && (
                            <span
                              className={cn(
                                "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-mono leading-none",
                                item.badgeVariant === "warning"
                                  ? "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300"
                                  : "bg-primary/15 text-primary"
                              )}
                            >
                              {item.badgeText}
                            </span>
                          )}
                        </NavLink>
                      );
                    })}
                  </div>
                </div>
              );
            })}
        </nav>

        {/* Bottom Compact Account Bar */}
        <div className="h-12 px-2.5 border-t border-border flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-2 min-w-0">
            <div className="h-7 w-7 rounded-full bg-primary/15 text-primary font-semibold text-xs flex items-center justify-center shrink-0">
              {getInitials(user?.display_name)}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-medium truncate leading-tight">{user?.display_name}</div>
              <div className="text-[10px] text-muted-foreground truncate">
                {isSuper ? "超级管理员" : `@${user?.username}`}
              </div>
            </div>
          </div>
          <div className="flex items-center shrink-0">
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={toggleTheme}
              title="切换暗黑 / 纸感亮色主题"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => setPwdOpen(true)}
              title="修改密码"
            >
              <KeyRound className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-destructive hover:text-destructive"
              onClick={handleLogout}
              title="退出登录"
            >
              <LogOut className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </aside>

      {/* Right Column: 48px Global Context Header + High-Density Main Canvas */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {/* Global Context Header (48px) */}
        <header className="h-12 shrink-0 border-b border-border bg-card/85 backdrop-blur-xs px-4 flex items-center justify-between gap-3">
          {/* Left Breadcrumb + Global Issue Switcher */}
          <div className="flex items-center gap-2 min-w-0 text-sm">
            <span className="font-editorial font-semibold text-muted-foreground truncate max-w-[160px]">
              {activePub ? activePub.publication_name : "未选择刊物"}
            </span>
            {activePub && <span className="text-muted-foreground/50">/</span>}

            {activePub && (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-secondary/70 transition-colors cursor-pointer max-w-[260px]"
                  >
                    <span className="truncate font-semibold">
                      {activeIssue
                        ? `${activeIssue.name} (${activeIssue.issue_code})`
                        : "暂无刊期 · 点击新建"}
                    </span>
                    {activeIssue && (
                      <span
                        className={cn(
                          "hidden sm:inline-block rounded px-1.5 py-0 text-[10px]",
                          (ISSUE_STATUS_LABELS[activeIssue.status] ?? ISSUE_STATUS_LABELS.planning)
                            .className
                        )}
                      >
                        {(ISSUE_STATUS_LABELS[activeIssue.status] ?? ISSUE_STATUS_LABELS.planning).label}
                      </span>
                    )}
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="start"
                    sideOffset={6}
                    className="z-50 w-72 rounded-xl border border-border bg-popover p-1.5 shadow-xl"
                  >
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      全局刊期上下文
                    </div>
                    {(issuesQuery.data ?? []).map((iss) => {
                      const st = ISSUE_STATUS_LABELS[iss.status] ?? ISSUE_STATUS_LABELS.planning;
                      return (
                        <DropdownMenu.Item
                          key={iss.id}
                          onSelect={() => {
                            setActiveIssueId(iss.id);
                            queryClient.invalidateQueries({ queryKey: ["issue-slots"] });
                            queryClient.invalidateQueries({ queryKey: ["issue-dashboard"] });
                          }}
                          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs outline-none hover:bg-accent cursor-pointer"
                        >
                          <div className="min-w-0">
                            <div className="font-medium truncate flex items-center gap-1.5">
                              <span>{iss.name}</span>
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {iss.issue_code}
                              </span>
                            </div>
                            <div className="text-[10px] font-mono text-muted-foreground">
                              {iss.page_width_mm}×{iss.page_height_mm}mm · {iss.total_inner_pages}P ·{" "}
                              {st.label}
                            </div>
                          </div>
                          {iss.id === activeIssueId && (
                            <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                          )}
                        </DropdownMenu.Item>
                      );
                    })}
                    {(issuesQuery.data ?? []).length === 0 && (
                      <div className="px-2 py-2.5 text-xs text-muted-foreground">
                        当前刊物尚未规划刊期
                      </div>
                    )}
                    {isChief && (
                      <>
                        <DropdownMenu.Separator className="my-1 h-px bg-border" />
                        <DropdownMenu.Item
                          onSelect={() => setCreateIssueModalOpen(true)}
                          className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-primary outline-none hover:bg-accent cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" /> 新建刊期
                        </DropdownMenu.Item>
                      </>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}
          </div>

          {/* Right: Cmd+K Trigger + Active Issue Progress */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              className="inline-flex items-center gap-2 h-8 rounded-lg border border-border bg-background/80 px-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-secondary/60 transition-colors cursor-pointer"
            >
              <Search className="h-3.5 w-3.5" />
              <span className="hidden md:inline">搜索文章 / 坑位 / 快捷指令</span>
              <kbd className="inline-flex items-center gap-0.5 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px]">
                <Command className="h-2.5 w-2.5" />K
              </kbd>
            </button>

            {activeIssue && (
              <div
                className="hidden sm:flex items-center gap-2 text-xs font-mono"
                title={`过审坑位 ${activeIssue.approved_slot_count} / ${activeIssue.slot_count}`}
              >
                <div className="w-20 h-1.5 rounded-full bg-secondary overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all"
                    style={{ width: `${approvalPct}%` }}
                  />
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {activeIssue.approved_slot_count}/{activeIssue.slot_count} ({approvalPct}%)
                </span>
              </div>
            )}
          </div>
        </header>

        {/* Main Work Canvas */}
        <main className="flex-1 min-h-0 overflow-y-auto">
          {!activePublicationId && location.pathname !== "/settings" ? (
            <div className="h-full flex items-center justify-center p-8">
              <div className="max-w-md text-center space-y-4 rounded-2xl border border-border bg-card p-8 shadow-xs">
                <div className="mx-auto h-14 w-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center">
                  <BookOpen className="h-7 w-7" />
                </div>
                <h2 className="font-editorial text-2xl font-bold">欢迎来到槐序编辑部工作台</h2>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  当前尚未创建刊物工作空间。您可以直接在此新建一本刊物（例如《槐霁暇志》），系统将自动隔离刊期、稿件池、预检方案与对象存储空间；7 套官方印前沙箱脚本已随系统就绪。
                </p>
                <div className="flex items-center justify-center gap-3 pt-2">
                  {isSuper ? (
                    <Button onClick={() => setCreatePubOpen(true)}>
                      <Plus className="h-4 w-4" /> 创建首个刊物工作空间
                    </Button>
                  ) : (
                    <Badge variant="outline">请联系系统管理员为您分配刊物工作空间</Badge>
                  )}
                  <Button variant="outline" asChild>
                    <Link to="/settings">进入管理设置</Link>
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <Outlet />
          )}
        </main>
      </div>

      {/* Global Cmd+K Command Palette */}
      <CommandPalette />

      {/* Global Create Publication Dialog */}
      <Dialog open={createPubOpen} onOpenChange={setCreatePubOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>创建新刊物工作空间</DialogTitle>
            <DialogDescription>
              每个刊物拥有独立的刊期、落版总控台、文稿池与成员兼岗角色隔离。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              createPubMutation.mutate();
            }}
          >
            <div>
              <Label>刊物全称 *</Label>
              <Input
                required
                placeholder="例如：《槐霁暇志》"
                value={pubName}
                onChange={(e) => setPubName(e.target.value)}
              />
            </div>
            <div>
              <Label>URL 路由标识（Slug）*</Label>
              <Input
                required
                placeholder="例如：huaiji-xiazhi（仅小写字母、数字与连字符）"
                value={pubSlug}
                onChange={(e) => setPubSlug(e.target.value)}
              />
            </div>
            <div>
              <Label>刊物简介</Label>
              <Input
                placeholder="例如：独立人文季刊，A4 规格，3mm 标准出血"
                value={pubDesc}
                onChange={(e) => setPubDesc(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <Label>默认净宽 (mm)</Label>
                <Input type="number" step="0.1" value={pubW} onChange={(e) => setPubW(e.target.value)} />
              </div>
              <div>
                <Label>默认净高 (mm)</Label>
                <Input type="number" step="0.1" value={pubH} onChange={(e) => setPubH(e.target.value)} />
              </div>
              <div>
                <Label>默认出血 (mm)</Label>
                <Input
                  type="number"
                  step="0.1"
                  value={pubBleed}
                  onChange={(e) => setPubBleed(e.target.value)}
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setCreatePubOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createPubMutation.isPending}>
                {createPubMutation.isPending ? "创建中..." : "确认创建"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Global Create Issue Dialog */}
      <Dialog open={createIssueModalOpen} onOpenChange={setCreateIssueModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建刊期</DialogTitle>
            <DialogDescription>
              默认继承当前刊物的净尺寸与出血规范，可独立设定本期书脊厚度与目录生成模式。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createIssueMutation.mutate();
            }}
          >
            <div>
              <Label>刊期名称 *</Label>
              <Input
                required
                placeholder="例如：2026 冬季刊"
                value={issueName}
                onChange={(e) => setIssueName(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>刊号编码 *</Label>
                <Input
                  required
                  placeholder="例如：VOL.12"
                  value={issueCode}
                  onChange={(e) => setIssueCode(e.target.value)}
                />
              </div>
              <div>
                <Label>书脊厚度 (mm)</Label>
                <Input
                  type="number"
                  step="0.1"
                  value={spineW}
                  onChange={(e) => setSpineW(e.target.value)}
                />
              </div>
            </div>
            <div>
              <Label>目录生成模式</Label>
              <select
                value={tocMode}
                onChange={(e) => setTocMode(e.target.value as "auto_render" | "indd_placeholder")}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="auto_render">模式 A：全自动模板渲染（WeasyPrint K100）</option>
                <option value="indd_placeholder">
                  模式 B：美编精排 + 占位符 {"{{P_ART_XX}}"} 自动回填
                </option>
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateIssueModalOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" disabled={createIssueMutation.isPending}>
                {createIssueMutation.isPending ? "创建中..." : "创建并切换至本期"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Change Password Dialog */}
      <Dialog open={pwdOpen} onOpenChange={setPwdOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>修改登录密码</DialogTitle>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              changePwdMutation.mutate();
            }}
          >
            <div>
              <Label>当前密码</Label>
              <Input
                type="password"
                required
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
              />
            </div>
            <div>
              <Label>新密码（至少 6 位）</Label>
              <Input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setPwdOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={changePwdMutation.isPending}>
                保存新密码
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
