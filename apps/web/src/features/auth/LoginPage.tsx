import { useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiClient, extractErrorMessage, invalidateAuthSession } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";

function getSafeRedirectTarget(state: unknown): string {
  if (state && typeof state === "object" && "from" in state) {
    const raw = (state as { from?: unknown }).from;
    if (
      typeof raw === "string" &&
      raw.startsWith("/") &&
      !raw.startsWith("//") &&
      !raw.startsWith("/login")
    ) {
      return raw;
    }
  }
  return "/";
}

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAppStore((s) => s.user);
  const accessToken = useAppStore((s) => s.accessToken);
  const setAuth = useAppStore((s) => s.setAuth);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const redirectTarget = getSafeRedirectTarget(location.state);

  const loginMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await apiClient.POST("/api/v1/auth/login", {
        body: { username: username.trim(), password },
      });
      if (error || !data) throw new Error(extractErrorMessage(error, "登录失败"));
      return data;
    },
    onSuccess: (data) => {
      invalidateAuthSession();
      setAuth(data.access_token, data.user);
      toast.success(`欢迎回来，${data.user.display_name}`);
      navigate(redirectTarget, { replace: true });
    },
    onError: (err) => toast.error(extractErrorMessage(err)),
  });

  if (user && accessToken) {
    return <Navigate to={redirectTarget} replace />;
  }

  return (
    <div className="min-h-screen grid lg:grid-cols-2 bg-background">
      {/* Left Editorial Masthead Panel */}
      <div className="hidden lg:flex flex-col justify-between p-12 bg-[#163d31] text-[#f6f1e7] relative overflow-hidden">
        <div
          className="absolute inset-0 opacity-10"
          style={{
            backgroundImage:
              "radial-gradient(circle at 2px 2px, #ffffff 1px, transparent 0)",
            backgroundSize: "28px 28px",
          }}
        />
        <div className="relative z-10 flex items-center gap-3">
          <div className="h-11 w-11 rounded-xl bg-[#f6f1e7] text-[#163d31] flex items-center justify-center font-editorial text-2xl font-bold">
            槐
          </div>
          <div>
            <div className="font-editorial text-2xl font-bold tracking-wider">槐序 · Sophora Press</div>
            <div className="text-xs text-[#b8d4c8] tracking-widest uppercase">
              Editorial Production Workbench
            </div>
          </div>
        </div>

        <div className="relative z-10 max-w-lg space-y-5">
          <div className="text-sm tracking-[0.25em] uppercase text-[#a3cbb9]">
            槐花初开 · 四时有序
          </div>
          <h1 className="font-editorial text-4xl font-bold leading-snug">
            从落版墙到印厂清样，
            <br />
            让每一期纸本出版井然有序。
          </h1>
          <p className="text-base text-[#d4e5dd] leading-relaxed">
            打通电子落版图、公共视觉母版库、上游文稿三审与定稿打包、全沙箱可编程印前体检（含出血、CMYK/DPI、字体与防跨图跳读）、坐标批注销项闭环与无损双轨成刊输出。
          </p>
        </div>

        <div className="relative z-10 flex items-center gap-6 text-sm text-[#a3cbb9]">
          <span>四类专业印刷坑位</span>
          <span>•</span>
          <span>无网 Python 规则沙箱</span>
          <span>•</span>
          <span>CMYK K100 无损合刊</span>
        </div>
      </div>

      {/* Right Form Panel */}
      <div className="flex items-center justify-center p-8">
        <div className="w-full max-w-sm space-y-6">
          <div className="space-y-2">
            <div className="lg:hidden flex items-center gap-2.5 mb-4">
              <div className="h-9 w-9 rounded-lg bg-primary text-primary-foreground flex items-center justify-center font-editorial text-lg font-bold">
                槐
              </div>
              <span className="font-editorial text-lg font-bold">槐序 · Sophora Press</span>
            </div>
            <h2 className="font-editorial text-2xl font-bold tracking-tight">编辑部成员登录</h2>
            <p className="text-sm text-muted-foreground">
              内部成员请使用分配的编辑部账号登录；外部约稿作者请直接打开责编发送的免登约稿链接。
            </p>
          </div>

          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              loginMutation.mutate();
            }}
          >
            <div>
              <Label htmlFor="username">账号</Label>
              <Input
                id="username"
                autoComplete="username"
                required
                placeholder="请输入用户名"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="password">密码</Label>
              <Input
                id="password"
                type="password"
                autoComplete="current-password"
                required
                placeholder="请输入密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <Button type="submit" className="w-full h-10" disabled={loginMutation.isPending}>
              {loginMutation.isPending ? "正在验证..." : "进入工作台"}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
