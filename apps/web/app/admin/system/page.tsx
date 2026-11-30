"use client";
import { useCallback, useState } from "react";
import { Activity, HardDrive, RefreshCw, Server, Clock3 } from "lucide-react";
import { api, errorText, dateText } from "@/lib/api";
import { useVisibleRefresh } from "@/lib/use-visible-refresh";
import { RequireSession } from "@/lib/session";
import { AppShell, ErrorBanner, Status } from "@/components/ui";
const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
function System() {
  const [health, setHealth] = useState<any>(null);
  const [logs, setLogs] = useState<any[]>([]);
  const [error, setError] = useState("");
  const readStatus = useCallback(async (signal: AbortSignal) => {
    const results = await Promise.allSettled([
      api("/api/admin/system/health", { signal }),
      api("/api/admin/system/logs", { signal }),
    ]);
    if (signal.aborted) return;
    if (results[0].status === "fulfilled") setHealth(results[0].value);
    else setError(errorText(results[0].reason));
    if (results[1].status === "fulfilled")
      setLogs(results[1].value.events || results[1].value.logs || []);
    else setError(errorText(results[1].reason));
  }, []);
  const refresh = useVisibleRefresh(readStatus, 15000);
  const r = health?.resources;
  return (
    <AppShell>
      <header className="page-top">
        <div className="breadcrumb">
          Администрирование <span>/</span> Система
        </div>
        <button className="text-button" onClick={() => void refresh()}>
          <RefreshCw size={14} />
          Обновить
        </button>
      </header>
      <section className="page-content">
        <div className="page-heading">
          <div>
            <div className="eyebrow">СОСТОЯНИЕ ПЛАТФОРМЫ</div>
            <h1>
              Система<span className="heading-dot">.</span>
            </h1>
            <p className="muted">Сервисы, ресурсы и журнал событий.</p>
          </div>
        </div>
        <ErrorBanner message={error} onClose={() => setError("")} />
        <div className="stats-grid">
          <div className="stat">
            <HardDrive size={21} />
            <div>
              <strong>
                {r
                  ? `${gb(r.totalMemory - r.freeMemory)} / ${gb(r.totalMemory)}`
                  : "—"}
              </strong>
              <span>Использование памяти</span>
            </div>
          </div>
          <div className="stat">
            <Activity size={21} />
            <div>
              <strong>
                {r?.load?.map((v: number) => v.toFixed(2)).join(" / ") || "—"}
              </strong>
              <span>Нагрузка · 1 / 5 / 15 мин</span>
            </div>
          </div>
          <div className="stat">
            <Clock3 size={21} />
            <div>
              <strong>
                {r
                  ? `${Math.floor(r.uptime / 3600)} ч ${Math.floor(r.uptime / 60) % 60} мин`
                  : "—"}
              </strong>
              <span>Время работы хоста</span>
            </div>
          </div>
        </div>
        <div className="system-service-grid">
          {Object.entries(health?.services || {}).map(([name, value]: any) => {
            const s =
              typeof value === "string"
                ? value
                : value.status || (value.ok ? "ok" : "unknown");
            return (
              <div className="service-card" key={name}>
                <Server size={20} />
                <h3>
                  {(
                    {
                      database: "PostgreSQL",
                      manager: "Workspace Manager",
                      chatgpt: "ChatGPT Broker",
                    } as any
                  )[name] || name}
                </h3>
                <Status status={s === "ok" ? "running" : s} />
              </div>
            );
          })}
        </div>
        <section className="settings-card">
          <h2>Лимиты и доступ</h2>
          <div className="detail-rows">
            <div>
              <span>Одновременно работающих сред</span>
              <strong>{health?.limits?.maxRunningWorkspaces ?? "—"}</strong>
            </div>
            <div>
              <span>Автопауза при неактивности</span>
              <strong>{health?.limits?.idleMinutes ?? "—"} мин</strong>
            </div>
            <div>
              <span>Интерфейс</span>
              <code>{health?.access?.origin || "—"}</code>
            </div>
            <div>
              <span>Предпросмотр</span>
              <code>{health?.access?.previewOrigin || "—"}</code>
            </div>
          </div>
        </section>
        <section className="settings-card">
          <h2>Обновления Codex</h2>
          <p>Понедельник, 03:00–05:00 по часовому поясу владельца. Работающие задачи не прерываются.</p>
          <p>Проверенная версия: {health?.services?.manager?.codexUpdates?.candidate?.version||'ещё не проверена'}</p>
          {health?.services?.manager?.codexUpdates?.error&&<ErrorBanner message={health.services.manager.codexUpdates.error}/>}
          <div className="table-wrap"><table><thead><tr><th>Среда</th><th>Codex</th><th>Часовой пояс</th><th>Следующее окно</th><th>Результат</th></tr></thead><tbody>
          {(health?.services?.manager?.workspaces||[]).map((w:any)=><tr key={w.id}><td>{w.id.slice(0,8)}</td><td>{w.codexVersion||'—'}{w.update?.version&&w.update.version!==w.codexVersion?` → ${w.update.version}`:''}</td><td>{w.timezone||'ожидает настройки'}</td><td>{dateText(w.nextUpdateAt)}</td><td>{w.update?.state||'—'} {w.update?.reason||''}</td></tr>)}
          </tbody></table></div>
        </section>
        <h2 className="section-title">Журнал событий</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Время</th>
                <th>Событие</th>
                <th>Профиль</th>
                <th>Workspace</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((e: any) => (
                <tr key={e.id}>
                  <td className="muted">
                    {dateText(e.created_at || e.createdAt)}
                  </td>
                  <td>
                    <code>{e.event}</code>
                  </td>
                  <td>
                    {e.username || e.actor_user_id?.slice(0, 8) || "Система"}
                  </td>
                  <td className="muted">
                    {e.workspace_id?.slice(0, 8) || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {logs.length === 0 && (
            <p className="table-empty muted">Событий пока нет.</p>
          )}
        </div>
      </section>
    </AppShell>
  );
}
export default function Page() {
  return (
    <RequireSession admin>
      <System />
    </RequireSession>
  );
}
