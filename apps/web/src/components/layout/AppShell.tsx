import { useState } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  FileCode2,
  FileText,
  FolderArchive,
  KeyRound,
  Layers,
  LayoutGrid,
  LogOut,
  Moon,
  Plus,
  Printer,
  Settings,
  Sun,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { cn, ROLE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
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

const NAV_ITEMS = [
  { to: "/", label: "总控与落版墙", icon: LayoutGrid, end: true },
  { to: "/issues", label: "刊期与四类坑位", icon: Layers, end: false },
  { to: "/submissions", label: "投稿与三审池", icon: FileText, end: false },
  { to: "/preflight", label: "沙箱体检引擎", icon: FileCode2, end: false },
  { to: "/assembly", label: "拼版与成刊工坊", icon: Printer, end: false },
  { to: "/assets", label: "公共视觉资产库", icon: FolderArchive, end: false },
  { to: "/settings", label: "团队与工作空间", icon: Settings, end: false },
];

export function AppShell() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    user,
    activePublicationId,
    setActivePublicationId,
    clearAuth,
    theme,
    toggleTheme,
    setUser,
  } = useAppStore();
  const roles = useActiveRoles();

  const [createPubOpen, setCreatePubOpen] = useState(false);
  const [pubName, setPubName] = useState("");
  const [pubSlug, setPubSlug] = useState("");
  const [pubDesc, setPubDesc] = useState("");
  const [pubW, setPubW] = useState("210");
  const [pubH, setPubH] = useState("297");
  const [pubBleed, setPubBleed] = useState("3");

  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");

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

  return (
    <div className="min-h-screen flex bg-background text-foreground">
      {/* Sidebar */}
      <aside className="w-64 shrink-0 border-r border-border bg-card flex flex-col">
        {/* Masthead */}
        <div className="h-16 px-4 flex items-center gap-3 border-b border-border">
          <div className="h-9 w-9 rounded-lg bg-primary text-primary-foreground flex items-center justify-center font-editorial text-lg font-bold shadow-xs">
            槐
          </div>
          <div className="min-w-0">
            <div className="font-editorial font-bold text-base tracking-wide truncate">
              槐序 · Sophora
            </div>
            <div className="text-[11px] text-muted-foreground tracking-wider">
              编辑部排印协作中枢
            </div>
          </div>
        </div>

        {/* Publication Workspace Switcher */}
        <div className="p-3 border-b border-border space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              当前刊物工作空间
            </span>
            {user?.is_super_admin && (
              <button
                type="button"
                onClick={() => setCreatePubOpen(true)}
                className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline cursor-pointer"
              >
                <Plus className="h-3 w-3" /> 新建刊物
              </button>
            )}
          </div>
          {memberships.length > 0 ? (
            <select
              value={activePublicationId ?? ""}
              onChange={(e) => {
                setActivePublicationId(e.target.value || null);
                queryClient.invalidateQueries();
              }}
              className="w-full h-9 rounded-md border border-input bg-background px-2.5 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-ring"
            >
              {memberships.map((m) => (
                <option key={m.publication_id} value={m.publication_id}>
                  {m.publication_name}
                </option>
              ))}
            </select>
          ) : (
            <div className="rounded-md border border-dashed border-border p-2.5 text-xs text-muted-foreground">
              暂无刊物工作空间
              {user?.is_super_admin && (
                <Button
                  size="sm"
                  className="w-full mt-2"
                  onClick={() => setCreatePubOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5" /> 创建首个刊物
                </Button>
              )}
            </div>
          )}
          {activePub && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {user?.is_super_admin && (
                <Badge variant="default" className="text-[10px] px-1.5 py-0">
                  系统超管
                </Badge>
              )}
              {Array.from(roles).map((r) => (
                <Badge key={r} variant="secondary" className="text-[10px] px-1.5 py-0">
                  {ROLE_LABELS[r] ?? r}
                </Badge>
              ))}
            </div>
          )}
        </div>

        {/* Navigation */}
        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                  isActive
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                )
              }
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        {/* User Footer */}
        <div className="p-3 border-t border-border space-y-2">
          <div className="flex items-center justify-between px-1">
            <div className="min-w-0">
              <div className="text-sm font-medium truncate">{user?.display_name}</div>
              <div className="text-[11px] text-muted-foreground truncate">@{user?.username}</div>
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={toggleTheme}
                title="切换明暗主题"
              >
                {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setPwdOpen(true)}
                title="修改密码"
              >
                <KeyRound className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-destructive hover:text-destructive"
                onClick={handleLogout}
                title="退出登录"
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 flex flex-col">
        {!activePublicationId && location.pathname !== "/settings" ? (
          <div className="flex-1 flex items-center justify-center p-8">
            <div className="max-w-md text-center space-y-4 rounded-2xl border border-border bg-card p-8 shadow-xs">
              <div className="mx-auto h-14 w-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center">
                <BookOpen className="h-7 w-7" />
              </div>
              <h2 className="font-editorial text-2xl font-bold">欢迎来到槐序编辑部工作台</h2>
              <p className="text-sm text-muted-foreground leading-relaxed">
                当前尚未创建刊物工作空间。您可以先新建一本刊物（例如《槐霁暇志》），系统将自动隔离刊期、稿件池、预检方案与对象存储空间；7 套官方印前沙箱脚本已随系统就绪。
              </p>
              <div className="flex items-center justify-center gap-3 pt-2">
                {user?.is_super_admin ? (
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
          <div className="flex-1 overflow-y-auto">
            <Outlet />
          </div>
        )}
      </main>

      {/* Create Publication Dialog */}
      <Dialog open={createPubOpen} onOpenChange={setCreatePubOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>创建新刊物工作空间</DialogTitle>
            <DialogDescription>
              每个刊物拥有独立的刊期、落版图、文稿池与成员角色隔离。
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
