import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  BellOff,
  KeyRound,
  Plus,
  Ruler,
  Save,
  Shield,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, type Schemas } from "@/lib/api";
import { formatDateTime, parseNumberInput, ROLE_LABELS } from "@/lib/utils";
import { useActiveRoles, useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input, Label } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const ALL_ROLES = ["chief_editor", "text_editor", "designer", "proofreader"] as const;

export function SettingsPage() {
  const queryClient = useQueryClient();
  const { user, activePublicationId, activeIssueId, setActivePublicationId, setUser } =
    useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");
  const isSuper = Boolean(user?.is_super_admin);

  const [activeTab, setActiveTab] = useState<string>(() =>
    activePublicationId ? "members" : isSuper ? "admin" : "members"
  );

  useEffect(() => {
    if (!activePublicationId && isSuper && activeTab !== "admin") {
      setActiveTab("admin");
    } else if (activePublicationId && !isSuper && activeTab === "admin") {
      setActiveTab("members");
    }
  }, [activePublicationId, isSuper, activeTab]);

  // Member add/edit modal
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState("");
  const [selectedRoles, setSelectedRoles] = useState<string[]>(["text_editor"]);

  // Current Publication Specs form
  const [specName, setSpecName] = useState("");
  const [specDesc, setSpecDesc] = useState("");
  const [specW, setSpecW] = useState("210");
  const [specH, setSpecH] = useState("297");
  const [specBleed, setSpecBleed] = useState("3");

  // Active Issue Specs form
  const [issSpine, setIssSpine] = useState("0");
  const [issTocMode, setIssTocMode] = useState<"auto_render" | "indd_placeholder">("auto_render");
  const [issStatus, setIssStatus] = useState<
    "planning" | "in_production" | "ready_to_publish" | "archived"
  >("planning");

  // Super Admin: New User modal
  const [newUserOpen, setNewUserOpen] = useState(false);
  const [uUsername, setUUsername] = useState("");
  const [uDisplay, setUDisplay] = useState("");
  const [uEmail, setUEmail] = useState("");
  const [uPassword, setUPassword] = useState("");
  const [uSuper, setUSuper] = useState(false);

  // Super Admin: Reset Password modal
  const [resetUser, setResetUser] = useState<Schemas["UserResponse"] | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState("");

  // Super Admin: New Pub modal
  const [newPubOpen, setNewPubOpen] = useState(false);
  const [pubName, setPubName] = useState("");
  const [pubSlug, setPubSlug] = useState("");
  const [pubDesc, setPubDesc] = useState("");

  const pubsQuery = useQuery({
    queryKey: ["publications"],
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const usersQuery = useQuery({
    queryKey: ["users"],
    enabled: isChief || isSuper,
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/users");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const membersQuery = useQuery({
    queryKey: ["pub-members", activePublicationId],
    enabled: Boolean(activePublicationId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/publications/current/members");
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const activeIssueQuery = useQuery({
    queryKey: ["issue-single", activeIssueId],
    enabled: Boolean(activePublicationId && activeIssueId),
    queryFn: async () => {
      const { data, error } = await apiClient.GET("/api/v1/issues/{issue_id}", {
        params: { path: { issue_id: activeIssueId! } },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
  });

  const activePub = (pubsQuery.data ?? []).find((p) => p.id === activePublicationId) ?? null;

  useEffect(() => {
    if (activePub) {
      setSpecName(activePub.name);
      setSpecDesc(activePub.description ?? "");
      setSpecW(String(activePub.default_width_mm));
      setSpecH(String(activePub.default_height_mm));
      setSpecBleed(String(activePub.default_bleed_mm));
    }
  }, [activePub?.id]);

  useEffect(() => {
    const iss = activeIssueQuery.data;
    if (iss) {
      setIssSpine(String(iss.spine_width_mm));
      setIssTocMode(iss.toc_mode === "indd_placeholder" ? "indd_placeholder" : "auto_render");
      setIssStatus(iss.status as typeof issStatus);
    }
  }, [activeIssueQuery.data?.id]);

  const upsertMemberMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/publications/current/members", {
        body: { user_id: selectedUserId, roles: selectedRoles },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async (_data, _vars) => {
      toast.success("已保存成员兼岗角色配置");
      setMemberModalOpen(false);
      queryClient.invalidateQueries({ queryKey: ["pub-members", activePublicationId] });
      if (selectedUserId === user?.id) {
        const me = await apiClient.GET("/api/v1/auth/me");
        if (me.data) setUser(me.data);
      }
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const removeMemberMutation = useMutation({
    mutationFn: async (userId: string) => {
      const { error } = await apiClient.DELETE("/api/v1/publications/current/members/{user_id}", {
        params: { path: { user_id: userId } },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("已移出刊物工作空间");
      queryClient.invalidateQueries({ queryKey: ["pub-members", activePublicationId] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const savePubSpecsMutation = useMutation({
    mutationFn: async () => {
      if (!activePublicationId) return;
      if (!specName.trim()) throw new Error("刊物名称不能为空");
      const { data, error } = await apiClient.PATCH("/api/v1/publications/{publication_id}", {
        params: { path: { publication_id: activePublicationId } },
        body: {
          name: specName.trim(),
          description: specDesc.trim() || null,
          default_width_mm: parseNumberInput(specW, 210, { min: 10 }),
          default_height_mm: parseNumberInput(specH, 297, { min: 10 }),
          default_bleed_mm: parseNumberInput(specBleed, 3, { min: 0 }),
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async () => {
      toast.success("已更新刊物默认印刷规格");
      const me = await apiClient.GET("/api/v1/auth/me");
      if (me.data) setUser(me.data);
      queryClient.invalidateQueries({ queryKey: ["publications"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const saveIssueSpecsMutation = useMutation({
    mutationFn: async () => {
      if (!activeIssueId) return;
      const { data, error } = await apiClient.PATCH("/api/v1/issues/{issue_id}", {
        params: { path: { issue_id: activeIssueId } },
        body: {
          spine_width_mm: parseNumberInput(issSpine, 0, { min: 0 }),
          toc_mode: issTocMode,
          status: issStatus,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已更新当前刊期书脊与目录规格");
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: ["issue-single", activeIssueId] });
      queryClient.invalidateQueries({ queryKey: ["issue-dashboard", activeIssueId] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createPubMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/publications", {
        body: {
          name: pubName.trim(),
          slug: pubSlug.trim().toLowerCase(),
          description: pubDesc.trim() || null,
          default_width_mm: 210,
          default_height_mm: 297,
          default_bleed_mm: 3,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: async (created) => {
      toast.success(`已创建刊物工作空间「${created.name}」`);
      const me = await apiClient.GET("/api/v1/auth/me");
      if (me.data) setUser(me.data);
      setActivePublicationId(created.id);
      setNewPubOpen(false);
      setPubName("");
      setPubSlug("");
      setPubDesc("");
      queryClient.invalidateQueries({ queryKey: ["publications"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const toggleArchivePubMutation = useMutation({
    mutationFn: async ({ pubId, archived }: { pubId: string; archived: boolean }) => {
      const { error } = await apiClient.PATCH("/api/v1/publications/{publication_id}", {
        params: { path: { publication_id: pubId } },
        body: { is_archived: archived },
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: async () => {
      toast.success("刊物归档状态已更新");
      const me = await apiClient.GET("/api/v1/auth/me");
      if (me.data) setUser(me.data);
      queryClient.invalidateQueries({ queryKey: ["publications"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const createUserMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/users", {
        body: {
          username: uUsername.trim(),
          display_name: uDisplay.trim(),
          email: uEmail.trim() || null,
          password: uPassword,
          is_super_admin: uSuper,
        },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已创建全站内部账号");
      setNewUserOpen(false);
      setUUsername("");
      setUDisplay("");
      setUEmail("");
      setUPassword("");
      setUSuper(false);
      queryClient.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const updateUserMutation = useMutation({
    mutationFn: async ({
      userId,
      body,
    }: {
      userId: string;
      body: Schemas["UserUpdateRequest"];
    }) => {
      const { error } = await apiClient.PATCH("/api/v1/users/{user_id}", {
        params: { path: { user_id: userId } },
        body,
      });
      if (error) throw new Error(extractErrorMessage(error));
    },
    onSuccess: () => {
      toast.success("账号信息已更新");
      setResetUser(null);
      setResetPasswordVal("");
      queryClient.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  const toggleRole = (role: string) => {
    setSelectedRoles((prev) =>
      prev.includes(role)
        ? prev.length > 1
          ? prev.filter((r) => r !== role)
          : prev
        : [...prev, role]
    );
  };

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-5">
      <div>
        <h1 className="font-editorial text-2xl font-bold">团队与刊物设置</h1>
        <p className="text-sm text-muted-foreground mt-0.5">
          管理当前刊物编辑部兼岗角色、印刷规格参数，以及（系统超管专属）全站多刊物空间与用户账号。
        </p>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="flex flex-wrap h-auto gap-1 w-full sm:w-auto justify-start">
          <TabsTrigger value="members" disabled={!activePublicationId}>
            <Users className="h-3.5 w-3.5 mr-1.5" /> 本刊成员与兼岗角色
          </TabsTrigger>
          <TabsTrigger value="specs" disabled={!activePublicationId}>
            <Ruler className="h-3.5 w-3.5 mr-1.5" /> 刊物规格与群通知
          </TabsTrigger>
          {isSuper && (
            <TabsTrigger value="admin">
              <Shield className="h-3.5 w-3.5 mr-1.5" /> 全站空间与账号
            </TabsTrigger>
          )}
        </TabsList>

        {/* Tab 1: Current Publication Members & Multi-Roles */}
        <TabsContent value="members" className="mt-4">
          <Card>
            <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <CardTitle className="text-lg">本刊成员与兼岗角色</CardTitle>
                <CardDescription>
                  支持一人兼任主编、责编、美编、校对多个岗位；侧边栏工位随角色动态呈现
                </CardDescription>
              </div>
              {isChief && (
                <Button
                  size="sm"
                  onClick={() => {
                    setSelectedUserId("");
                    setSelectedRoles(["text_editor"]);
                    setMemberModalOpen(true);
                  }}
                >
                  <UserPlus className="h-4 w-4" /> 添加 / 调整成员
                </Button>
              )}
            </CardHeader>
            <CardContent className="divide-y divide-border">
              {(membersQuery.data ?? []).map((m) => (
                <div key={m.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-4">
                  <div>
                    <div className="text-base font-medium">
                      {m.display_name}{" "}
                      <span className="text-xs text-muted-foreground font-mono">@{m.username}</span>
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {m.email || "未填邮箱"} · 加入于 {formatDateTime(m.joined_at)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap justify-end">
                    {m.roles.map((r) => (
                      <Badge key={r} variant="secondary">
                        {ROLE_LABELS[r] ?? r}
                      </Badge>
                    ))}
                    {isChief && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => {
                          setSelectedUserId(m.user_id);
                          setSelectedRoles(m.roles.length ? m.roles : ["text_editor"]);
                          setMemberModalOpen(true);
                        }}
                      >
                        调整角色
                      </Button>
                    )}
                    {isChief && m.user_id !== user?.id && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-destructive"
                        title="移出本刊"
                        aria-label={`移出成员 ${m.display_name}`}
                        onClick={() => {
                          if (window.confirm(`确定将「${m.display_name}」移出当前刊物工作空间吗？`)) {
                            removeMemberMutation.mutate(m.user_id);
                          }
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
              {(membersQuery.data ?? []).length === 0 && (
                <div className="py-8 text-center text-sm text-muted-foreground">暂无成员</div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 2: Publication Specs & Reserved Webhook Notice */}
        <TabsContent value="specs" className="mt-4 space-y-4">
          <div className="grid lg:grid-cols-2 gap-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">本刊默认印刷开本与出血规范</CardTitle>
                <CardDescription>新建刊期时将默认继承此开本净尺寸与出血参数</CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    savePubSpecsMutation.mutate();
                  }}
                >
                  <div>
                    <Label>刊物名称 *</Label>
                    <Input
                      required
                      disabled={!isChief}
                      value={specName}
                      onChange={(e) => setSpecName(e.target.value)}
                    />
                  </div>
                  <div>
                    <Label>刊物说明</Label>
                    <Input
                      disabled={!isChief}
                      value={specDesc}
                      onChange={(e) => setSpecDesc(e.target.value)}
                    />
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <Label>净宽 (mm)</Label>
                      <Input
                        type="number"
                        step="0.1"
                        disabled={!isChief}
                        value={specW}
                        onChange={(e) => setSpecW(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label>净高 (mm)</Label>
                      <Input
                        type="number"
                        step="0.1"
                        disabled={!isChief}
                        value={specH}
                        onChange={(e) => setSpecH(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label>标准出血 (mm)</Label>
                      <Input
                        type="number"
                        step="0.1"
                        disabled={!isChief}
                        value={specBleed}
                        onChange={(e) => setSpecBleed(e.target.value)}
                      />
                    </div>
                  </div>
                  {isChief && (
                    <div className="flex justify-end pt-2">
                      <Button type="submit" size="sm" disabled={savePubSpecsMutation.isPending}>
                        <Save className="h-3.5 w-3.5" /> 保存刊物规格
                      </Button>
                    </div>
                  )}
                </form>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">当前刊期书脊与目录参数</CardTitle>
                <CardDescription>
                  {activeIssueQuery.data
                    ? `正在配置：${activeIssueQuery.data.name} (${activeIssueQuery.data.issue_code})`
                    : "请先在顶部选择或创建一个刊期"}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {activeIssueQuery.data ? (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      saveIssueSpecsMutation.mutate();
                    }}
                  >
                    <div>
                      <Label>本期书脊厚度 (mm，用于跨页外封总宽自动校验)</Label>
                      <Input
                        type="number"
                        step="0.1"
                        disabled={!isChief}
                        value={issSpine}
                        onChange={(e) => setIssSpine(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label>目录生成模式</Label>
                      <select
                        disabled={!isChief}
                        value={issTocMode}
                        onChange={(e) =>
                          setIssTocMode(e.target.value as "auto_render" | "indd_placeholder")
                        }
                        className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                      >
                        <option value="auto_render">模式 A：WeasyPrint 全自动渲染 K100 目录</option>
                        <option value="indd_placeholder">
                          模式 B：美编精排 + {"{{P_ART_XX}}"} 占位符回填
                        </option>
                      </select>
                    </div>
                    <div>
                      <Label>刊期状态</Label>
                      <select
                        disabled={!isChief}
                        value={issStatus}
                        onChange={(e) => setIssStatus(e.target.value as typeof issStatus)}
                        className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
                      >
                        <option value="planning">筹划排期 (planning)</option>
                        <option value="in_production">排版审校中 (in_production)</option>
                        <option value="ready_to_publish">待合刊签发 (ready_to_publish)</option>
                        <option value="archived">已成刊归档 (archived)</option>
                      </select>
                    </div>
                    {isChief && (
                      <div className="flex justify-end pt-2">
                        <Button type="submit" size="sm" disabled={saveIssueSpecsMutation.isPending}>
                          <Save className="h-3.5 w-3.5" /> 保存刊期参数
                        </Button>
                      </div>
                    )}
                  </form>
                ) : (
                  <div className="py-8 text-center text-sm text-muted-foreground">
                    暂无选中刊期
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          <Card className="border-dashed">
            <CardContent className="p-4 flex items-center gap-3 text-sm text-muted-foreground">
              <BellOff className="h-4 w-4 shrink-0" />
              <span>
                群机器人通知（飞书 / 钉钉 / 企业微信 Webhook）：当前版本按配置暂未启用，后续如需接入可在此一键开启。
              </span>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: Super Admin Only — Global Publications & Users */}
        {isSuper && (
          <TabsContent value="admin" className="mt-4 space-y-5">
            <Card>
              <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <CardTitle className="text-lg">全站刊物工作空间</CardTitle>
                  <CardDescription>仅系统超级管理员可新建、切换或归档刊物空间</CardDescription>
                </div>
                <Button size="sm" onClick={() => setNewPubOpen(true)}>
                  <Plus className="h-4 w-4" /> 新建刊物空间
                </Button>
              </CardHeader>
              <CardContent>
                <div className="grid md:grid-cols-2 gap-3">
                  {(pubsQuery.data ?? []).map((p) => (
                    <div
                      key={p.id}
                      className="rounded-xl border border-border p-3.5 bg-background/50 flex flex-col justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-editorial font-bold text-base">{p.name}</span>
                          <div className="flex items-center gap-1.5">
                            {p.is_archived && <Badge variant="destructive">已归档</Badge>}
                            <Badge variant={p.id === activePublicationId ? "default" : "outline"}>
                              {p.slug}
                            </Badge>
                          </div>
                        </div>
                        <div className="text-xs tabular-nums text-muted-foreground mt-1">
                          {p.default_width_mm}×{p.default_height_mm}mm · 出血 {p.default_bleed_mm}mm
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 text-xs"
                          onClick={() => {
                            if (
                              !p.is_archived &&
                              !window.confirm(`确定归档刊物「${p.name}」吗？归档后可随时启封。`)
                            ) {
                              return;
                            }
                            toggleArchivePubMutation.mutate({
                              pubId: p.id,
                              archived: !p.is_archived,
                            });
                          }}
                        >
                          <Archive className="h-3.5 w-3.5" /> {p.is_archived ? "启封" : "归档"}
                        </Button>
                        <Button
                          size="sm"
                          variant={p.id === activePublicationId ? "secondary" : "default"}
                          className="h-8 text-xs"
                          disabled={p.id === activePublicationId}
                          onClick={() => {
                            if (p.id === activePublicationId) return;
                            setActivePublicationId(p.id);
                            queryClient.invalidateQueries();
                            toast.success(`已切换至「${p.name}」`);
                          }}
                        >
                          {p.id === activePublicationId ? "当前工作空间" : "切换进入"}
                        </Button>
                      </div>
                    </div>
                  ))}
                  {(pubsQuery.data ?? []).length === 0 && (
                    <div className="col-span-2 py-8 text-center text-sm text-muted-foreground">
                      暂无刊物工作空间
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <CardTitle className="text-lg">全站内部账号管理</CardTitle>
                  <CardDescription>创建账号、重置忘记的密码或停用离职编辑账号</CardDescription>
                </div>
                <Button size="sm" onClick={() => setNewUserOpen(true)}>
                  <Plus className="h-4 w-4" /> 新建内部账号
                </Button>
              </CardHeader>
              <CardContent className="divide-y divide-border">
                {(usersQuery.data ?? []).map((u) => (
                  <div key={u.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3">
                    <div>
                      <div className="text-base font-medium flex items-center gap-2 flex-wrap">
                        {u.display_name}
                        <span className="text-xs font-mono text-muted-foreground">@{u.username}</span>
                        {u.is_super_admin && <Badge>系统超管</Badge>}
                        {!u.is_active && <Badge variant="destructive">已停用</Badge>}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {u.email || "未填邮箱"} · 创建于 {formatDateTime(u.created_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => {
                          setResetUser(u);
                          setResetPasswordVal("");
                        }}
                      >
                        <KeyRound className="h-3.5 w-3.5" /> 重置密码
                      </Button>
                      {u.id !== user?.id && (
                        <Button
                          size="sm"
                          variant={u.is_active ? "ghost" : "secondary"}
                          className="h-8 text-xs"
                          onClick={() => {
                            if (
                              u.is_active &&
                              !window.confirm(`确定停用账号「${u.display_name} (@${u.username})」吗？`)
                            ) {
                              return;
                            }
                            updateUserMutation.mutate({
                              userId: u.id,
                              body: { is_active: !u.is_active },
                            });
                          }}
                        >
                          {u.is_active ? (
                            <>
                              <UserX className="h-3 w-3 text-destructive" /> 停用
                            </>
                          ) : (
                            <>
                              <UserCheck className="h-3 w-3 text-emerald-600" /> 启用
                            </>
                          )}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>

      {/* Member Add / Adjust Roles Dialog */}
      <Dialog open={memberModalOpen} onOpenChange={setMemberModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>添加或调整本刊成员兼岗角色</DialogTitle>
            <DialogDescription>勾选该成员在当前刊物工作空间担任的一个或多个岗位</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              upsertMemberMutation.mutate();
            }}
          >
            <div>
              <Label>选择内部账号 *</Label>
              <select
                required
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                className="w-full h-9 rounded-md border border-input bg-card px-3 text-sm"
              >
                <option value="">请选择成员...</option>
                {(usersQuery.data ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name} (@{u.username})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label>刊物角色（支持兼多岗）</Label>
              <div className="grid grid-cols-2 gap-2">
                {ALL_ROLES.map((r) => (
                  <label
                    key={r}
                    className="flex items-center gap-2 rounded-lg border border-border p-2.5 text-sm cursor-pointer hover:bg-accent/50"
                  >
                    <input
                      type="checkbox"
                      checked={selectedRoles.includes(r)}
                      onChange={() => toggleRole(r)}
                    />
                    {ROLE_LABELS[r]}
                  </label>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setMemberModalOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={!selectedUserId || upsertMemberMutation.isPending}>
                保存配置
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Super Admin: Create User Dialog */}
      <Dialog open={newUserOpen} onOpenChange={setNewUserOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建编辑部内部账号</DialogTitle>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createUserMutation.mutate();
            }}
          >
            <div>
              <Label>登录用户名 *</Label>
              <Input required value={uUsername} onChange={(e) => setUUsername(e.target.value)} />
            </div>
            <div>
              <Label>署名 / 显示名 *</Label>
              <Input required value={uDisplay} onChange={(e) => setUDisplay(e.target.value)} />
            </div>
            <div>
              <Label>邮箱（可选）</Label>
              <Input type="email" value={uEmail} onChange={(e) => setUEmail(e.target.value)} />
            </div>
            <div>
              <Label>初始密码 *</Label>
              <Input
                type="password"
                required
                minLength={6}
                value={uPassword}
                onChange={(e) => setUPassword(e.target.value)}
              />
            </div>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={uSuper}
                onChange={(e) => setUSuper(e.target.checked)}
              />
              授予系统级超级管理员权限
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setNewUserOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createUserMutation.isPending}>
                创建账号
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Super Admin: Reset Password Dialog */}
      <Dialog open={Boolean(resetUser)} onOpenChange={(o) => !o && setResetUser(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重置密码 · {resetUser?.display_name}</DialogTitle>
            <DialogDescription>为 @{resetUser?.username} 设置新的登录密码</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!resetUser) return;
              updateUserMutation.mutate({
                userId: resetUser.id,
                body: { password: resetPasswordVal },
              });
            }}
          >
            <div>
              <Label>新密码（至少 6 位）*</Label>
              <Input
                type="password"
                required
                minLength={6}
                value={resetPasswordVal}
                onChange={(e) => setResetPasswordVal(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setResetUser(null)}>
                取消
              </Button>
              <Button type="submit" disabled={updateUserMutation.isPending}>
                确认重置
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Super Admin: Create Publication Dialog */}
      <Dialog open={newPubOpen} onOpenChange={setNewPubOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建刊物工作空间</DialogTitle>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              createPubMutation.mutate();
            }}
          >
            <div>
              <Label>刊物名称 *</Label>
              <Input required value={pubName} onChange={(e) => setPubName(e.target.value)} />
            </div>
            <div>
              <Label>Slug 路由标识 *</Label>
              <Input
                required
                placeholder="例如：huaiji-xiazhi"
                value={pubSlug}
                onChange={(e) => setPubSlug(e.target.value)}
              />
            </div>
            <div>
              <Label>简介</Label>
              <Input value={pubDesc} onChange={(e) => setPubDesc(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={() => setNewPubOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={createPubMutation.isPending}>
                创建
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
