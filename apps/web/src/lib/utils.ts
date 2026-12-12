import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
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
    label: "草稿",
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
