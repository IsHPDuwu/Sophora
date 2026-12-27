import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { components } from "@/api/schema";

export type MeUser = components["schemas"]["MeResponse"];
export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function applyThemeToDom(pref: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(pref);
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", resolved === "dark");
    document.documentElement.style.colorScheme = resolved;
  }
  return resolved;
}

interface AppState {
  accessToken: string | null;
  user: MeUser | null;
  activePublicationId: string | null;
  activeIssueId: string | null;
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;

  // Global Shell UI state
  commandPaletteOpen: boolean;
  createIssueModalOpen: boolean;

  // Viewer local state
  viewerZoom: number;
  viewerTool: "pan" | "annotate";
  viewerDiffOpacity: number;
  viewerShowPreflightBoxes: boolean;
  viewerShowAnnotations: boolean;

  setAuth: (accessToken: string, user: MeUser) => void;
  setUser: (user: MeUser) => void;
  clearAuth: () => void;
  setActivePublicationId: (id: string | null) => void;
  setActiveIssueId: (id: string | null) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setCreateIssueModalOpen: (open: boolean) => void;
  setTheme: (theme: ThemePreference) => void;
  setResolvedTheme: (resolved: ResolvedTheme) => void;
  toggleTheme: () => void;
  setViewerZoom: (zoom: number) => void;
  setViewerTool: (tool: "pan" | "annotate") => void;
  setViewerDiffOpacity: (opacity: number) => void;
  setViewerShowPreflightBoxes: (v: boolean) => void;
  setViewerShowAnnotations: (v: boolean) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      accessToken: null,
      user: null,
      activePublicationId: null,
      activeIssueId: null,
      theme: "system",
      resolvedTheme: resolveTheme("system"),

      commandPaletteOpen: false,
      createIssueModalOpen: false,

      viewerZoom: 1.0,
      viewerTool: "pan",
      viewerDiffOpacity: 0.45,
      viewerShowPreflightBoxes: true,
      viewerShowAnnotations: true,

      setAuth: (accessToken, user) => {
        const prevUser = get().user;
        const currentPub = get().activePublicationId;
        const validPub =
          user.memberships.find((m) => m.publication_id === currentPub)?.publication_id ??
          user.memberships[0]?.publication_id ??
          null;
        const userChanged = Boolean(prevUser && prevUser.id !== user.id);
        const pubChanged = validPub !== currentPub;
        set({
          accessToken,
          user,
          activePublicationId: validPub,
          ...(userChanged || pubChanged ? { activeIssueId: null } : {}),
        });
      },

      setUser: (user) => {
        const currentPub = get().activePublicationId;
        const validPub =
          user.memberships.find((m) => m.publication_id === currentPub)?.publication_id ??
          user.memberships[0]?.publication_id ??
          null;
        set({
          user,
          activePublicationId: validPub,
          ...(validPub !== currentPub ? { activeIssueId: null } : {}),
        });
      },

      clearAuth: () =>
        set({
          accessToken: null,
          user: null,
          activePublicationId: null,
          activeIssueId: null,
          commandPaletteOpen: false,
          createIssueModalOpen: false,
          viewerZoom: 1.0,
          viewerTool: "pan",
          viewerDiffOpacity: 0.45,
          viewerShowPreflightBoxes: true,
          viewerShowAnnotations: true,
        }),

      setActivePublicationId: (id) => {
        if (id === get().activePublicationId) return;
        set({
          activePublicationId: id,
          activeIssueId: null,
          createIssueModalOpen: false,
          viewerTool: "pan",
        });
      },
      setActiveIssueId: (id) => set({ activeIssueId: id }),
      setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
      setCreateIssueModalOpen: (createIssueModalOpen) => set({ createIssueModalOpen }),

      setTheme: (theme) => {
        const resolvedTheme = applyThemeToDom(theme);
        set({ theme, resolvedTheme });
      },

      setResolvedTheme: (resolvedTheme) => set({ resolvedTheme }),

      toggleTheme: () => {
        const order: ThemePreference[] = ["system", "light", "dark"];
        const idx = order.indexOf(get().theme);
        const next = order[(idx + 1) % order.length];
        const resolvedTheme = applyThemeToDom(next);
        set({ theme: next, resolvedTheme });
      },

      setViewerZoom: (viewerZoom) => set({ viewerZoom: Math.max(0.5, Math.min(2.5, viewerZoom)) }),
      setViewerTool: (viewerTool) => set({ viewerTool }),
      setViewerDiffOpacity: (viewerDiffOpacity) => set({ viewerDiffOpacity }),
      setViewerShowPreflightBoxes: (viewerShowPreflightBoxes) => set({ viewerShowPreflightBoxes }),
      setViewerShowAnnotations: (viewerShowAnnotations) => set({ viewerShowAnnotations }),
    }),
    {
      name: "sophora-press-state",
      version: 1,
      migrate: (persistedState: unknown, version: number) => {
        const state = (persistedState ?? {}) as Record<string, unknown>;
        const validTheme =
          state.theme === "system" || state.theme === "light" || state.theme === "dark"
            ? state.theme
            : "system";
        if (version < 1) {
          // Upgrade legacy light/dark-only storage to follow system by default
          return { ...state, theme: "system" };
        }
        return { ...state, theme: validTheme };
      },
      partialize: (state) => ({
        activePublicationId: state.activePublicationId,
        activeIssueId: state.activeIssueId,
        theme: state.theme,
      }),
    }
  )
);

const SUPER_ADMIN_ROLES: ReadonlySet<string> = new Set([
  "chief_editor",
  "text_editor",
  "designer",
  "proofreader",
]);
const EMPTY_ROLES: ReadonlySet<string> = new Set();

export function useActiveRoles(): ReadonlySet<string> {
  const user = useAppStore((s) => s.user);
  const pubId = useAppStore((s) => s.activePublicationId);
  return useMemo(() => {
    if (!user) return EMPTY_ROLES;
    if (user.is_super_admin) return SUPER_ADMIN_ROLES;
    const m = user.memberships.find((item) => item.publication_id === pubId);
    return new Set(m?.roles ?? []);
  }, [user, pubId]);
}
