import { useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useParams, useSearchParams } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { refreshAccessToken } from "@/lib/api";
import { applyThemeToDom, useAppStore } from "@/stores/appStore";
import { AppShell } from "@/components/layout/AppShell";
import { LoginPage } from "@/features/auth/LoginPage";
import { FlatplanConsolePage } from "@/features/flatplan/FlatplanConsolePage";
import { StudioPage } from "@/features/studio/StudioPage";
import { SubmissionsPage } from "@/features/submissions/SubmissionsPage";
import { PublicMagicSubmitPage } from "@/features/submissions/PublicMagicSubmitPage";
import { PreflightStudioPage } from "@/features/preflight/PreflightStudioPage";
import { AssemblyExportPage } from "@/features/assembly/AssemblyExportPage";
import { AssetsHubPage } from "@/features/assets-hub/AssetsHubPage";
import { SettingsPage } from "@/features/settings/SettingsPage";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: 1,
    },
  },
});

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const user = useAppStore((s) => s.user);
  const accessToken = useAppStore((s) => s.accessToken);
  if (!user || !accessToken) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}

/** Compatibility redirect from legacy /viewer/:slotId deep links into unified /studio */
function LegacyViewerRedirect() {
  const { slotId } = useParams<{ slotId: string }>();
  const [searchParams] = useSearchParams();
  const next = new URLSearchParams(searchParams);
  if (slotId) next.set("slotId", slotId);
  return <Navigate to={`/studio?${next.toString()}`} replace />;
}

export function App() {
  const theme = useAppStore((s) => s.theme);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const setResolvedTheme = useAppStore((s) => s.setResolvedTheme);
  const accessToken = useAppStore((s) => s.accessToken);
  const [booting, setBooting] = useState(true);

  useEffect(() => {
    setResolvedTheme(applyThemeToDom(theme));
    if (theme !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setResolvedTheme(applyThemeToDom("system"));
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme, setResolvedTheme]);

  // Silently restore session from HttpOnly Refresh Token cookie on page load
  useEffect(() => {
    let active = true;
    if (accessToken) {
      setBooting(false);
      return;
    }
    refreshAccessToken().finally(() => {
      if (active) setBooting(false);
    });
    return () => {
      active = false;
    };
  }, []);

  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center space-y-2">
          <div className="mx-auto h-10 w-10 rounded-xl bg-primary text-primary-foreground flex items-center justify-center font-editorial text-lg font-bold animate-pulse">
            槐
          </div>
          <div className="text-sm text-muted-foreground">正在连接槐序工作台...</div>
        </div>
      </div>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/submit/:token" element={<PublicMagicSubmitPage />} />
          <Route
            path="/viewer/:slotId"
            element={
              <ProtectedRoute>
                <LegacyViewerRedirect />
              </ProtectedRoute>
            }
          />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <AppShell />
              </ProtectedRoute>
            }
          >
            <Route index element={<Navigate to="/flatplan" replace />} />
            <Route path="flatplan" element={<FlatplanConsolePage />} />
            <Route path="issues" element={<Navigate to="/flatplan" replace />} />
            <Route path="submissions" element={<SubmissionsPage />} />
            <Route path="studio" element={<StudioPage />} />
            <Route path="my-layouts" element={<Navigate to="/studio?tab=mine" replace />} />
            <Route path="proofreading" element={<Navigate to="/studio?tab=proofreading" replace />} />
            <Route path="preflight" element={<PreflightStudioPage />} />
            <Route path="assembly" element={<AssemblyExportPage />} />
            <Route path="assets" element={<AssetsHubPage />} />
            <Route path="settings" element={<SettingsPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
      <Toaster richColors theme={resolvedTheme} position="top-right" />
    </QueryClientProvider>
  );
}
