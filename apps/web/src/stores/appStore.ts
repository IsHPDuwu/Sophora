import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { components } from "@/api/schema";

export type MeUser = components["schemas"]["MeResponse"];

interface AppState {
  accessToken: string | null;
  user: MeUser | null;
  activePublicationId: string | null;
  activeIssueId: string | null;
  theme: "light" | "dark";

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
      theme: "light",

      commandPaletteOpen: false,
      createIssueModalOpen: false,

      viewerZoom: 1.0,
      viewerTool: "pan",
      viewerDiffOpacity: 0.45,
      viewerShowPreflightBoxes: true,
      viewerShowAnnotations: true,

      setAuth: (accessToken, user) => {
        const currentPub = get().activePublicationId;
        const validPub =
          user.memberships.find((m) => m.publication_id === currentPub)?.publication_id ??
          user.memberships[0]?.publication_id ??
          null;
        set({ accessToken, user, activePublicationId: validPub });
      },

      setUser: (user) => {
        const currentPub = get().activePublicationId;
        const validPub =
          user.memberships.find((m) => m.publication_id === currentPub)?.publication_id ??
          user.memberships[0]?.publication_id ??
          null;
        set({ user, activePublicationId: validPub });
      },

      clearAuth: () =>
        set({
          accessToken: null,
          user: null,
          activePublicationId: null,
          activeIssueId: null,
        }),

      setActivePublicationId: (id) => set({ activePublicationId: id, activeIssueId: null }),
      setActiveIssueId: (id) => set({ activeIssueId: id }),
      setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
      setCreateIssueModalOpen: (createIssueModalOpen) => set({ createIssueModalOpen }),

      toggleTheme: () => {
        const next = get().theme === "light" ? "dark" : "light";
        if (typeof document !== "undefined") {
          document.documentElement.classList.toggle("dark", next === "dark");
        }
        set({ theme: next });
      },

      setViewerZoom: (viewerZoom) => set({ viewerZoom: Math.max(0.5, Math.min(2.5, viewerZoom)) }),
      setViewerTool: (viewerTool) => set({ viewerTool }),
      setViewerDiffOpacity: (viewerDiffOpacity) => set({ viewerDiffOpacity }),
      setViewerShowPreflightBoxes: (viewerShowPreflightBoxes) => set({ viewerShowPreflightBoxes }),
      setViewerShowAnnotations: (viewerShowAnnotations) => set({ viewerShowAnnotations }),
    }),
    {
      name: "sophora-press-state",
      partialize: (state) => ({
        activePublicationId: state.activePublicationId,
        activeIssueId: state.activeIssueId,
        theme: state.theme,
      }),
    }
  )
);

export function useActiveRoles(): Set<string> {
  const user = useAppStore((s) => s.user);
  const pubId = useAppStore((s) => s.activePublicationId);
  if (!user) return new Set();
  if (user.is_super_admin) {
    return new Set(["chief_editor", "text_editor", "designer", "proofreader"]);
  }
  const m = user.memberships.find((item) => item.publication_id === pubId);
  return new Set(m?.roles ?? []);
}
