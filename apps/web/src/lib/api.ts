import createClient, { type Middleware } from "openapi-fetch";
import type { components, paths } from "@/api/schema";
import { useAppStore } from "@/stores/appStore";

export type Schemas = components["schemas"];

let refreshPromise: Promise<string | null> | null = null;

export async function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const resp = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        credentials: "include",
      });
      if (!resp.ok) {
        useAppStore.getState().clearAuth();
        return null;
      }
      const data = (await resp.json()) as Schemas["TokenResponse"];
      useAppStore.getState().setAuth(data.access_token, data.user);
      return data.access_token;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

const authMiddleware: Middleware = {
  async onRequest({ request }) {
    const { accessToken, activePublicationId } = useAppStore.getState();
    if (accessToken) {
      request.headers.set("Authorization", `Bearer ${accessToken}`);
    }
    if (activePublicationId) {
      request.headers.set("X-Publication-ID", activePublicationId);
    }
    return request;
  },
  async onResponse({ request, response }) {
    if (
      response.status === 401 &&
      !request.url.includes("/api/v1/auth/login") &&
      !request.url.includes("/api/v1/auth/refresh")
    ) {
      const newToken = await refreshAccessToken();
      if (newToken) {
        const retryReq = request.clone();
        retryReq.headers.set("Authorization", `Bearer ${newToken}`);
        return fetch(retryReq);
      }
    }
    return response;
  },
};

export const apiClient = createClient<paths>({
  baseUrl: "",
  credentials: "include",
});

apiClient.use(authMiddleware);

export function extractErrorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (!error) return fallback;
  if (typeof error === "string") return error;
  if (typeof error === "object" && "detail" in error) {
    const detail = (error as { detail?: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail
        .map((d) => (typeof d === "object" && d && "msg" in d ? String(d.msg) : String(d)))
        .join("；");
    }
  }
  if (error instanceof Error) return error.message;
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
  const headers = new Headers();
  if (requireAuth) {
    const { accessToken, activePublicationId } = useAppStore.getState();
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    if (activePublicationId) headers.set("X-Publication-ID", activePublicationId);
  }
  let resp = await fetch(url, {
    method: "POST",
    headers,
    body: formData,
    credentials: "include",
  });
  if (resp.status === 401 && requireAuth) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      headers.set("Authorization", `Bearer ${newToken}`);
      resp = await fetch(url, {
        method: "POST",
        headers,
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
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
  }
}
