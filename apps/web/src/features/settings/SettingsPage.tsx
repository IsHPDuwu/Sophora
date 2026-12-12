import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Shield, Trash2, UserPlus, Users } from "lucide-react";
import { toast } from "sonner";
import { apiClient, extractErrorMessage } from "@/lib/api";
import { formatDateTime, ROLE_LABELS } from "@/lib/utils";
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
  const { user, activePublicationId, setActivePublicationId, setUser } = useAppStore();
  const roles = useActiveRoles();
  const isChief = roles.has("chief_editor");

  const [newUserOpen, setNewUserOpen] = useState(false);
  const [uUsername, setUUsername] = useState("");
  const [uDisplay, setUDisplay] = useState("");
  const [uEmail, setUEmail] = useState("");
  const [uPassword, setUPassword] = useState("");
  const [uSuper, setUSuper] = useState(false);

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState("");
  const [selectedRoles, setSelectedRoles] = useState<string[]>(["text_editor"]);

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
      toast.success("已创建编辑部成员账号");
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

  const upsertMemberMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/publications/current/members", {
        body: { user_id: selectedUserId, roles: selectedRoles },
      });
      if (error || !data) throw new Error(extractErrorMessage(error));
      return data;
    },
    onSuccess: () => {
      toast.success("已更新刊物成员权限");
      setAddMemberOpen(false);
      queryClient.invalidateQueries({ queryKey: ["pub-members", activePublicationId] });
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
      toast.success("已移出刊物成员");
      queryClient.invalidateQueries({ queryKey: ["pub-members", activePublicationId] });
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
      toast.success(`已创建刊物「${created.name}」`);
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
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-editorial text-2xl font-bold">团队与多刊物工作空间</h1>
          <p className="text-xs text-muted-foreground mt-1">
            双层权限隔离：系统级超级管理员统筹全站账号与刊物空间，刊物主编管理本刊成员与兼岗角色。
          </p>
        </div>
      </div>

      <Tabs defaultValue={activePublicationId ? "members" : "publications"}>
        <TabsList>
          <TabsTrigger value="members" disabled={!activePublicationId}>
            <Users className="h-3.5 w-3.5 mr-1.5" /> 本刊成员与角色
          </TabsTrigger>
          <TabsTrigger value="publications">刊物工作空间列表</TabsTrigger>
          <TabsTrigger value="users">
            <Shield className="h-3.5 w-3.5 mr-1.5" /> 全站账号管理
          </TabsTrigger>
        </TabsList>

        <TabsContent value="members" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle>当前刊物编辑部成员</CardTitle>
                <CardDescription>支持一人兼多岗（主编 / 责编 / 美编 / 校对）</CardDescription>
              </div>
              {isChief && (
                <Button size="sm" onClick={() => setAddMemberOpen(true)}>
                  <UserPlus className="h-4 w-4" /> 添加 / 调整成员角色
                </Button>
              )}
            </CardHeader>
            <CardContent>
              <div className="divide-y divide-border">
                {(membersQuery.data ?? []).map((m) => (
                  <div key={m.id} className="py-3 flex items-center justify-between gap-4">
                    <div>
                      <div className="font-medium text-sm">
                        {m.display_name}{" "}
                        <span className="text-xs text-muted-foreground">@{m.username}</span>
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {m.email || "未填写邮箱"} · 加入于 {formatDateTime(m.joined_at)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {m.roles.map((r) => (
                        <Badge key={r} variant="secondary">
                          {ROLE_LABELS[r] ?? r}
                        </Badge>
                      ))}
                      {isChief && m.user_id !== user?.id && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive"
                          onClick={() => removeMemberMutation.mutate(m.user_id)}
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
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="publications" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle>刊物工作空间</CardTitle>
                <CardDescription>每本刊物具备独立的默认印刷尺寸、刊期、投稿池和预检方案</CardDescription>
              </div>
              {user?.is_super_admin && (
                <Button size="sm" onClick={() => setNewPubOpen(true)}>
                  <Plus className="h-4 w-4" /> 新建刊物
                </Button>
              )}
            </CardHeader>
            <CardContent>
              <div className="grid md:grid-cols-2 gap-4">
                {(pubsQuery.data ?? []).map((p) => (
                  <div
                    key={p.id}
                    className="rounded-xl border border-border p-4 flex flex-col justify-between gap-3 bg-background/50"
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <div className="font-editorial font-bold text-base">{p.name}</div>
                        <Badge variant={p.id === activePublicationId ? "default" : "outline"}>
                          {p.id === activePublicationId ? "当前工作空间" : p.slug}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        {p.description || "无简介"}
                      </p>
                      <div className="text-xs font-mono text-muted-foreground mt-2">
                        默认开本：{p.default_width_mm} × {p.default_height_mm} mm · 出血{" "}
                        {p.default_bleed_mm} mm
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        variant={p.id === activePublicationId ? "secondary" : "outline"}
                        onClick={() => {
                          setActivePublicationId(p.id);
                          queryClient.invalidateQueries();
                          toast.success(`已切换至「${p.name}」`);
                        }}
                      >
                        {p.id === activePublicationId ? "已选中" : "切换到此刊物"}
                      </Button>
                    </div>
                  </div>
                ))}
                {(pubsQuery.data ?? []).length === 0 && (
                  <div className="col-span-2 py-10 text-center text-sm text-muted-foreground">
                    暂无刊物工作空间，请点击右上角“新建刊物”。
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="users" className="mt-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle>全站内部账号</CardTitle>
                <CardDescription>内部编辑、美编与校对账号由系统超管统一开户</CardDescription>
              </div>
              {user?.is_super_admin && (
                <Button size="sm" onClick={() => setNewUserOpen(true)}>
                  <Plus className="h-4 w-4" /> 新建账号
                </Button>
              )}
            </CardHeader>
            <CardContent>
              <div className="divide-y divide-border">
                {(usersQuery.data ?? []).map((u) => (
                  <div key={u.id} className="py-3 flex items-center justify-between">
                    <div>
                      <div className="text-sm font-medium flex items-center gap-2">
                        {u.display_name}
                        <span className="text-xs text-muted-foreground">@{u.username}</span>
                        {u.is_super_admin && <Badge>超管</Badge>}
                        {!u.is_active && <Badge variant="destructive">已停用</Badge>}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {u.email || "未填邮箱"} · 创建于 {formatDateTime(u.created_at)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* New User Dialog */}
      <Dialog open={newUserOpen} onOpenChange={setNewUserOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>创建编辑部内部账号</DialogTitle>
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
            <label className="flex items-center gap-2 text-xs cursor-pointer">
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

      {/* Add/Edit Member Role Dialog */}
      <Dialog open={addMemberOpen} onOpenChange={setAddMemberOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>添加或调整本刊成员角色</DialogTitle>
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
              <Label>选择账号 *</Label>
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
              <Label>刊物角色（可多选）</Label>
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
              <Button type="button" variant="outline" onClick={() => setAddMemberOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={!selectedUserId || upsertMemberMutation.isPending}>
                保存角色配置
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Publication Dialog */}
      <Dialog open={newPubOpen} onOpenChange={setNewPubOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>创建刊物工作空间</DialogTitle>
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
