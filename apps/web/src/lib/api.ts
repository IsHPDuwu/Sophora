import createClient, { type Middleware } from "openapi-fetch";
import type { components, paths } from "@/api/schema";
import { useAppStore } from "@/stores/appStore";

export type Schemas = components["schemas"];

let refreshPromise: Promise<string | null> | null = null;
let authSessionEpoch = 0;
const requestClones = new WeakMap<Request, Request>();

/** Bump session epoch so any in-flight token refresh from a prior session is ignored. */
export function invalidateAuthSession(): void {
  authSessionEpoch += 1;
  refreshPromise = null;
}

function shouldSkipAuthRefresh(url: string): boolean {
  return (
    url.includes("/api/v1/auth/login") ||
    url.includes("/api/v1/auth/refresh") ||
    url.includes("/api/v1/auth/logout") ||
    url.includes("/api/v1/public/")
  );
}

export function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  const epochAtStart = authSessionEpoch;
  const currentPromise = (async (): Promise<string | null> => {
    try {
      const resp = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        credentials: "include",
      });
      if (epochAtStart !== authSessionEpoch) {
        return null;
      }
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) {
          useAppStore.getState().clearAuth();
        }
        return null;
      }
      const data = (await resp.json()) as Schemas["TokenResponse"];
      if (epochAtStart !== authSessionEpoch) {
        return null;
      }
      useAppStore.getState().setAuth(data.access_token, data.user);
      return data.access_token;
    } catch {
      return null;
    }
  })().finally(() => {
    if (refreshPromise === currentPromise) {
      refreshPromise = null;
    }
  });
  refreshPromise = currentPromise;
  return currentPromise;
}

const authMiddleware: Middleware = {
  async onRequest({ request }) {
    const { accessToken, activePublicationId } = useAppStore.getState();
    if (!request.url.includes("/api/v1/public/")) {
      if (accessToken) {
        request.headers.set("Authorization", `Bearer ${accessToken}`);
      }
      if (activePublicationId) {
        request.headers.set("X-Publication-ID", activePublicationId);
      }
    }
    if (!shouldSkipAuthRefresh(request.url)) {
      try {
        requestClones.set(request, request.clone());
      } catch {
        // Non-cloneable stream bodies cannot be replayed after 401
      }
    }
    return request;
  },
  async onResponse({ request, response }) {
    const retryClone = requestClones.get(request);
    requestClones.delete(request);

    if (response.status === 401 && !shouldSkipAuthRefresh(request.url)) {
      const newToken = await refreshAccessToken();
      if (newToken && retryClone) {
        retryClone.headers.set("Authorization", `Bearer ${newToken}`);
        const { activePublicationId } = useAppStore.getState();
        if (activePublicationId && !retryClone.headers.has("X-Publication-ID")) {
          retryClone.headers.set("X-Publication-ID", activePublicationId);
        }
        return fetch(retryClone);
      }
    }
    return response;
  },
  async onError({ request }) {
    requestClones.delete(request);
  },
};

export const apiClient = createClient<paths>({
  baseUrl: "",
  credentials: "include",
});

apiClient.use(authMiddleware);

export function extractErrorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (!error) return fallback;
  if (typeof error === "string") return error.trim() || fallback;
  if (typeof error === "object" && "detail" in error) {
    const detail = (error as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      return detail
        .map((d) => (typeof d === "object" && d && "msg" in d ? String(d.msg) : String(d)))
        .join("；");
    }
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg;
  }
  return fallback;
}

/** Upload raw file directly to MinIO HTTPS Presigned PUT URL */
export async function uploadToPresignedUrl(
  uploadUrl: string,
  file: File,
  contentType?: string
): Promise<void> {
  const resp = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": contentType || file.type || "application/octet-stream",
    },
    body: file,
  });
  if (!resp.ok) {
    throw new Error(`直传对象存储失败（HTTP ${resp.status}）`);
  }
}

/** Helper for multipart FormData requests to FastAPI endpoints */
export async function apiUploadForm<T>(
  url: string,
  formData: FormData,
  requireAuth = true
): Promise<T> {
  const buildHeaders = () => {
    const h = new Headers();
    if (requireAuth) {
      const { accessToken, activePublicationId } = useAppStore.getState();
      if (accessToken) h.set("Authorization", `Bearer ${accessToken}`);
      if (activePublicationId) h.set("X-Publication-ID", activePublicationId);
    }
    return h;
  };
  let resp = await fetch(url, {
    method: "POST",
    headers: buildHeaders(),
    body: formData,
    credentials: "include",
  });
  if (resp.status === 401 && requireAuth) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      resp = await fetch(url, {
        method: "POST",
        headers: buildHeaders(),
        body: formData,
        credentials: "include",
      });
    }
  }
  if (!resp.ok) {
    let errBody: unknown = null;
    try {
      errBody = await resp.json();
    } catch {
      errBody = null;
    }
    throw new Error(extractErrorMessage(errBody, `上传失败（HTTP ${resp.status}）`));
  }
  return (await resp.json()) as T;
}

/** Helper for authenticated binary file downloads (parses RFC 5987 UTF-8 filename*) */
export async function apiDownloadFile(url: string, fallbackFilename: string): Promise<void> {
  const buildHeaders = () => {
    const h = new Headers();
    const { accessToken, activePublicationId } = useAppStore.getState();
    if (accessToken) h.set("Authorization", `Bearer ${accessToken}`);
    if (activePublicationId) h.set("X-Publication-ID", activePublicationId);
    return h;
  };

  let resp = await fetch(url, {
    method: "GET",
    headers: buildHeaders(),
    credentials: "include",
  });
  if (resp.status === 401) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      resp = await fetch(url, {
        method: "GET",
        headers: buildHeaders(),
        credentials: "include",
      });
    }
  }
  if (!resp.ok) {
    let errBody: unknown = null;
    try {
      errBody = await resp.json();
    } catch {
      errBody = null;
    }
    throw new Error(extractErrorMessage(errBody, `下载失败（HTTP ${resp.status}）`));
  }

  let filename = fallbackFilename;
  const cd = resp.headers.get("Content-Disposition") ?? "";
  const utf8Match = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1].trim());
    } catch {
      // keep fallback
    }
  } else {
    const plainMatch = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plainMatch?.[1]) {
      filename = plainMatch[1].trim();
    }
  }
  filename = filename.replace(/[/\\:*?"<>|\x00-\x1f]/g, "_").trim() || fallbackFilename;

  const blob = await resp.blob();
  const objUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
  }
}
