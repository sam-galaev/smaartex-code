import type { ContextUsage } from "../../../packages/shared/context-usage";

export const passiveReadHeaders = { "X-Smaartex-Passive": "1" };

let csrf = "";
export const setCsrf = (value: string) => {
  csrf = value;
};
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}
export async function api<T = any>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("Content-Type", "application/json");
  if (options.method && !["GET", "HEAD"].includes(options.method))
    headers.set("X-CSRF-Token", csrf);
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store",
  });
  const data =
    response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    if (
      response.status === 401 &&
      path !== "/api/auth/login" &&
      typeof window !== "undefined"
    )
      window.dispatchEvent(new Event("smaartex:unauthorized"));
    const message =
      typeof data.error === "string"
        ? data.error
        : data.error?.message ||
          data.message ||
          `Ошибка запроса (${response.status})`;
    throw new ApiError(response.status, message, data.code);
  }
  return data as T;
}
export const post = <T = any>(path: string, body: unknown = {}) =>
  api<T>(path, { method: "POST", body: JSON.stringify(body) });
export function socketUrl(path: string) {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
}
export function errorText(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Не удалось выполнить действие";
}
export function dateText(value?: string | number | null) {
  return value
    ? new Date(
        typeof value === "number" && value < 1e12 ? value * 1000 : value,
      ).toLocaleString("ru-RU", { dateStyle: "medium", timeStyle: "short" })
    : "—";
}
export interface User {
  id: string;
  username: string;
  role: "admin" | "user";
  timezone?: string | null;
  disabled?: boolean;
  created_at?: string;
}
export interface Workspace {
  id: string;
  name: string;
  status: string;
  created_at?: string;
  updated_at?: string;
  last_active_at?: string;
  deleted_at?: string | null;
  deletedAt?: string | null;
  idle_sleep?: boolean;
  idleSleep?: boolean;
  preview_target?: "shell" | "agent";
  preview_port?: number;
  previewPort?: number;
}
export interface Thread {
  id: string;
  codex_thread_id?: string;
  title?: string;
  model?: string;
  created_at?: string;
  archived?: boolean;
  turns?: any[];
  status?: any;
  contextUsage?: ContextUsage | null;
}
