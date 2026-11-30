"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Globe, Play, RefreshCw, Square } from "lucide-react";
import { pollWhileVisible } from "@/lib/poll-while-visible";
import { api, errorText, passiveReadHeaders, post } from "@/lib/api";
import { Busy, ErrorBanner } from "./ui";

type PreviewState = { command: string; target: "shell" | "agent"; port: number; status: "stopped" | "starting" | "running" | "failed"; log: string; managed?: boolean; suggestedCommand?: string };

export default function PreviewPanel({ active, id, running }: { active: boolean; id: string; running: boolean }) {
  const base = `/api/workspaces/${id}`;
  const [state, setState] = useState<PreviewState | null>(null);
  const [command, setCommand] = useState("");
  const [target, setTarget] = useState<"shell" | "agent">("shell");
  const [suggestion, setSuggestion] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [frameLoading, setFrameLoading] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const hydrated = useRef(false);
  const requestInFlight = useRef(false);
  const previousStatus = useRef<string | undefined>(undefined);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!running) return;
    try {
      const data = await api<PreviewState>(`${base}/preview`, { signal, headers: signal ? passiveReadHeaders : undefined });
      if (signal?.aborted) return;
      setState(data);
      if (!hydrated.current) { hydrated.current = true; setCommand(data.command || ""); setTarget(data.target || "shell"); setSuggestion(data.suggestedCommand || ""); }
    } catch (e) { if (!signal?.aborted) setError(errorText(e)); }
  }, [base, running]);
  useEffect(() => {
    if (active && running) return pollWhileVisible(refresh, 4000);
  }, [active, running, refresh]);
  const openPreview = useCallback(async (separate = false, passive = false) => {
    if (requestInFlight.current) return;
    const tab = separate ? window.open("about:blank", "_blank") : null;
    if (tab) tab.opener = null;
    if (separate && !tab) { setError("Разрешите всплывающие окна, чтобы открыть превью в отдельной вкладке."); return; }
    requestInFlight.current = true;
    setBusy(true); setError("");
    try {
      const data = await api(`${base}/preview-ticket`, { method: "POST", body: "{}", headers: passive ? passiveReadHeaders : undefined });
      const next = new URL(data.url, location.href);
      if (next.hostname === location.hostname) throw new Error("Для превью требуется отдельный адрес проекта.");
      if (tab) tab.location.replace(next.href);
      else { setFrameLoading(true); setUrl(next.href); }
    } catch (e) { tab?.close(); setError(errorText(e)); } finally { requestInFlight.current = false; setBusy(false); }
  }, [base]);
  useEffect(() => {
    if (!active || !running) return;
    if (state?.status === "running" && previousStatus.current !== "running") void openPreview(false, true);
    if (state?.status === "stopped" || state?.status === "failed") setUrl("");
    previousStatus.current = state?.status;
  }, [active, running, state?.status, openPreview]);
  useEffect(() => { if (!running) { setState(null); setUrl(""); previousStatus.current = undefined; } }, [running]);
  async function configure(start: boolean) {
    setBusy(true); setError("");
    try {
      await api(`${base}/preview`, { method: "PUT", body: JSON.stringify({ command: command.trim(), target }) });
      if (start) await post(`${base}/preview/start`);
      await refresh();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function stop() {
    setBusy(true); setError("");
    try { await post(`${base}/preview/stop`); setUrl(""); await refresh(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const serving = running && state?.status === "running";
  const starting = running && state?.status === "starting";
  const unsaved = command !== (state?.command || "") || target !== state?.target;
  return <div className="workbench-preview">
    <div className="workbench-panel-toolbar"><Globe size={15} /><span className={serving ? "green-text" : "muted"}>{!running ? "Среда остановлена" : ({ stopped: "Сервер остановлен", starting: "Запускается…", running: "Сайт готов", failed: "Ошибка запуска" }[state?.status || "stopped"])}</span><div className="toolbar-spacer" /><button className="icon-button" title="Обновить превью и доступ" disabled={busy || !serving} onClick={() => void openPreview()}><RefreshCw size={14} /></button><button className="icon-button" title="Открыть в новой вкладке" disabled={busy || !serving} onClick={() => void openPreview(true)}><ExternalLink size={14} /></button></div>
    <ErrorBanner message={error} onClose={() => setError("")} />
    <div className="preview-server-controls">
      <label className="preview-command-label">Команда запуска<input aria-label="Команда запуска превью" placeholder={suggestion || "npm run dev"} value={command} onChange={(e) => setCommand(e.target.value)} disabled={busy || !!serving || !!starting} /></label>
      {!command && suggestion && <button className="text-button preview-suggestion" onClick={() => setCommand(suggestion)}>Использовать: {suggestion}</button>}
      <div className="preview-control-row">{serving || starting ? <button className="button small-button" disabled={busy || state?.managed === false} onClick={() => void stop()}><Square size={12} />Остановить сервер</button> : <button className="button primary small-button" disabled={busy || !running || !command.trim()} onClick={() => void configure(true)}>{busy ? <Busy /> : <><Play size={12} />Запустить сервер</>}</button>}<button className="text-button" disabled={busy || !running} onClick={() => setLogsOpen((old) => !old)}>{logsOpen ? "Скрыть журнал" : "Журнал запуска"}</button></div>
      {serving && state?.managed === false && <p className="small muted">Сервер запущен в терминале или агентом. Остановите его там.</p>}
      <details className="preview-settings"><summary>Настройки запуска</summary><label>Среда<select value={target} disabled={busy || !!serving || !!starting} onChange={(e) => setTarget(e.target.value as "shell" | "agent")}><option value="shell">Shell · терминал</option><option value="agent">Agent · Codex</option></select></label><p className="small muted">Приложение должно слушать 0.0.0.0:3000.</p><button className="button small-button" disabled={busy || !running || !unsaved || !!serving || !!starting} onClick={() => void configure(false)}>Сохранить настройки</button></details>
    </div>
    {logsOpen && <pre className="preview-log" aria-label="Журнал запуска">{state?.log || "Журнал пока пуст."}</pre>}
    <div className="preview-frame-area">
      {url && serving ? <><iframe title="Превью проекта" src={url} onLoad={() => setFrameLoading(false)} allow="clipboard-read; clipboard-write" />{frameLoading && <div className="preview-frame-loading"><Busy label="Открываем сайт" /></div>}</> : <div className="workbench-empty"><Globe size={32} /><p>{starting ? "Ждём готовности приложения…" : "Ваш сайт появится здесь"}</p><span className="small muted">{running ? "Укажите команду и запустите сервер." : "Сначала запустите рабочую среду."}</span></div>}
    </div>
  </div>;
}
