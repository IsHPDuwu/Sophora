import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Validate URL protocol (http/https only) before opening in a new tab. */
export function openSafeUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof window === "undefined") return false;
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    window.open(parsed.href, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

/** Copy text to clipboard with safe fallback for restricted/non-HTTPS contexts. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

/** Parse numeric form inputs without silently discarding valid `0` values. */
export function parseNumberInput(
  raw: string,
  fallback: number,
  options?: { min?: number; max?: number; integer?: boolean }
): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  let value = options?.integer ? Math.round(parsed) : parsed;
  if (options?.min !== undefined) value = Math.max(options.min, value);
  if (options?.max !== undefined) value = Math.min(options.max, value);
  return value;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** idx;
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export const SLOT_TYPE_LABELS: Record<string, string> = {
  cover: "外封",
  front_matter: "前置页",
  toc: "目录",
  article: "正文栏目",
};

export const DELIVERY_STRUCTURE_LABELS: Record<string, string> = {
  standard: "标准直排",
  p1_blank_p2_cond_cover: "含 P1 留空与 P2 条件封面跨页",
};

export function getSpreadModeBadge(slot: {
  delivery_structure_mode?: string | null;
  includes_p2_cover?: boolean | null;
}): { label: string; title: string; className: string } | null {
  if (slot.delivery_structure_mode !== "p1_blank_p2_cond_cover") return null;
  if (slot.includes_p2_cover) {
    return {
      label: "跨",
      title:
        "跨页特化 · 含 P2 过渡封面 (+1P)：当前起始于偶数左页，合刊时将剥离 P1 并保留 P2 封面使 P3 对齐右页",
      className:
        "bg-indigo-50 text-indigo-700 border border-indigo-200/90 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800",
    };
  }
  return {
    label: "跨",
    title:
      "跨页特化 · 跳过 P2 直入正文：当前起始于奇数右页，奇偶已天然对齐，合刊时自动剥离 P1 与 P2 从 P3 起排",
    className:
      "bg-slate-100 text-slate-600 border border-slate-200/90 dark:bg-slate-800/70 dark:text-slate-300 dark:border-slate-700",
  };
}

export const SLOT_STATUS_META: Record<
  string,
  { label: string; dotClass: string; badgeClass: string }
> = {
  empty: {
    label: "未交稿",
    dotClass: "bg-zinc-400",
    badgeClass: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  },
  assigned: {
    label: "已派单",
    dotClass: "bg-slate-400",
    badgeClass: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  },
  preflight_running: {
    label: "沙箱体检中",
    dotClass: "bg-sky-500 animate-pulse",
    badgeClass: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300",
  },
  preflight_failed: {
    label: "体检拦截",
    dotClass: "bg-red-600",
    badgeClass: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300",
  },
  in_proofreading: {
    label: "校对中",
    dotClass: "bg-amber-500",
    badgeClass: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  },
  layout_revision: {
    label: "改稿中",
    dotClass: "bg-orange-500",
    badgeClass: "bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300",
  },
  approved: {
    label: "可合刊",
    dotClass: "bg-emerald-600",
    badgeClass: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
};

export const SUBMISSION_STATUS_META: Record<string, { label: string; className: string }> = {
  draft: {
    label: "待交稿",
    className: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  },
  submitted: {
    label: "待初审",
    className: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300",
  },
  revision_needed: {
    label: "退修中",
    className: "bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300",
  },
  under_review: {
    label: "审校中",
    className: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  },
  text_locked: {
    label: "终审定稿",
    className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
  rejected: {
    label: "已退稿",
    className: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300",
  },
};

export const ROLE_LABELS: Record<string, string> = {
  chief_editor: "主编",
  text_editor: "责编",
  designer: "美编",
  proofreader: "校对",
};

export const ASSET_CATEGORY_LABELS: Record<string, string> = {
  indesign_template: "InDesign 母版",
  font_pack: "授权字体包",
  graphic_element: "视觉装饰元素",
};

export const ISSUE_STATUS_LABELS: Record<string, { label: string; className: string }> = {
  planning: {
    label: "筹划排期",
    className: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  },
  in_production: {
    label: "排版审校中",
    className: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  },
  ready_to_publish: {
    label: "待合刊签发",
    className: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300",
  },
  archived: {
    label: "已成刊归档",
    className: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
};

export function getInitials(name: string | null | undefined): string {
  if (!name) return "?";
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return trimmed.slice(0, 1).toUpperCase();
}

export function formatSlotPageRange(slot: {
  slot_type: string;
  cover_position?: string | null;
  computed_start_page?: number | null;
  expected_pages: number;
  effective_pages?: number | null;
}): string {
  if (slot.slot_type === "cover") {
    return slot.cover_position === "FULL_SPREAD"
      ? "C1~C4 跨页"
      : slot.cover_position || "外封";
  }
  if (!slot.computed_start_page) return "不计码";
  const pages = slot.effective_pages ?? slot.expected_pages;
  if (pages <= 1) return `P${slot.computed_start_page}`;
  return `P${slot.computed_start_page}–P${slot.computed_start_page + pages - 1}`;
}

export function getSlotPipelineStage(slot: {
  slot_type: string;
  status: string;
  submission_id?: string | null;
  submission_status?: string | null;
  submission_has_bundle?: boolean;
  preflight_error_count?: number;
  open_annotations_count?: number;
  fixed_annotations_count?: number;
  latest_delivery?: unknown;
}): { label: string; dotClass: string; badgeClass: string } {
  if (slot.status === "approved") {
    return {
      label: "双审过关 · 可合刊",
      dotClass: "bg-emerald-600",
      badgeClass:
        "bg-emerald-50 text-emerald-800 border border-emerald-200/80 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900",
    };
  }
  if (slot.status === "preflight_running") {
    return {
      label: "沙箱体检中...",
      dotClass: "bg-sky-500 animate-pulse",
      badgeClass:
        "bg-sky-50 text-sky-800 border border-sky-200/80 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900",
    };
  }
  if (slot.status === "preflight_failed") {
    const errs = slot.preflight_error_count ?? 0;
    return {
      label: errs > 0 ? `沙箱体检拦截 (${errs}条报错)` : "沙箱体检拦截",
      dotClass: "bg-red-600",
      badgeClass:
        "bg-red-50 text-red-800 border border-red-200/80 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900",
    };
  }
  if (slot.status === "in_proofreading" || slot.status === "layout_revision") {
    const open = slot.open_annotations_count ?? 0;
    const fixed = slot.fixed_annotations_count ?? 0;
    const suffix =
      open > 0
        ? ` (${open}条待销批注)`
        : fixed > 0
          ? ` (${fixed}条待核验)`
          : "";
    return {
      label: `二校审读中${suffix}`,
      dotClass: "bg-amber-500",
      badgeClass:
        "bg-amber-50 text-amber-800 border border-amber-200/80 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900",
    };
  }
  if (slot.slot_type === "article") {
    if (!slot.submission_id) {
      return {
        label: "待配稿",
        dotClass: "bg-zinc-400",
        badgeClass:
          "bg-zinc-100 text-zinc-700 border border-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
      };
    }
    if (slot.submission_status === "draft") {
      return {
        label: "约稿待交稿",
        dotClass: "bg-zinc-400",
        badgeClass:
          "bg-zinc-100 text-zinc-700 border border-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
      };
    }
    if (slot.submission_status !== "text_locked") {
      return {
        label: "文稿审校中",
        dotClass: "bg-blue-500",
        badgeClass:
          "bg-blue-50 text-blue-800 border border-blue-200/80 dark:bg-blue-950/40 dark:text-blue-300 dark:border-blue-900",
      };
    }
    return {
      label: slot.submission_has_bundle ? "排版中（已出素材包）" : "排版中（文稿已定稿）",
      dotClass: "bg-teal-600",
      badgeClass:
        "bg-teal-50 text-teal-800 border border-teal-200/80 dark:bg-teal-950/40 dark:text-teal-300 dark:border-teal-900",
    };
  }
  return {
    label: slot.status === "assigned" ? "排版中" : "待交稿",
    dotClass: slot.status === "assigned" ? "bg-teal-600" : "bg-zinc-400",
    badgeClass:
      slot.status === "assigned"
        ? "bg-teal-50 text-teal-800 border border-teal-200/80 dark:bg-teal-950/40 dark:text-teal-300 dark:border-teal-900"
        : "bg-zinc-100 text-zinc-700 border border-zinc-200/80 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
  };
}
