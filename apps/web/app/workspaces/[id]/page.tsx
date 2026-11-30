"use client";
import { use, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import {
  ArrowLeft,
  Play,
  Square,
  Settings2,
  Save,
  X,
  FileCode2,
  Globe,
  GitBranch,
  RefreshCw,
  Maximize2,
  Minimize2,
  FolderCode,
  MessageSquare,
  ListChecks,
  Search,
  Plus,
  Check,
  ShieldCheck,
} from "lucide-react";
import { api, post, errorText, passiveReadHeaders, Workspace } from "@/lib/api";
import { useVisibleRefresh } from "@/lib/use-visible-refresh";
import { RequireSession } from "@/lib/session";
import { BrandMark, Status, Modal, Busy, ErrorBanner } from "@/components/ui";
import FileTree from "@/components/file-tree";
import CodexPanel from "@/components/codex-panel";
import ChangesPanel from "@/components/changes-panel";
import PreviewPanel from "@/components/preview-panel";
const CodeEditor = dynamic(() => import("@/components/code-editor"), {
  ssr: false,
});
type OpenFile = { path: string; content: string; saved: string; revision: number; instance: symbol };
const mobileQuery = "(max-width: 900px)";
function subscribeViewport(change: () => void) {
  const media = window.matchMedia(mobileQuery);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}
function WorkspaceView({ id }: { id: string }) {
  const base = `/api/workspaces/${id}`;
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [runtime, setRuntime] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<OpenFile[]>([]);
  const [selected, setSelected] = useState("");
  const filesRef = useRef(files);
  const wantedFile = useRef("");
  const opening = useRef(new Set<string>());
  const saving = useRef(new Map<string, OpenFile>());
  const fileScope = useRef<AbortController | null>(null);
  useEffect(() => {
    const scope = new AbortController();
    fileScope.current = scope;
    return () => { scope.abort(); fileScope.current = null; };
  }, [base]);
  const refreshGeneration = useRef(0);
  const [pendingFiles, setPendingFiles] = useState(0);
  const fileBusy = pendingFiles > 0;
  const updateFiles = useCallback((update: (current: OpenFile[]) => OpenFile[]) => {
    filesRef.current = update(filesRef.current);
    setFiles(filesRef.current);
  }, []);
  function selectFile(path: string) {
    wantedFile.current = path;
    setSelected(path);
  }
  const [treeKey, setTreeKey] = useState(0);
  const [settings, setSettings] = useState(false);
  const [name, setName] = useState("");
  const [sleep, setSleep] = useState(true);
  const [left, setLeft] = useState(225);
  const [right, setRight] = useState(460);
  const [notice, setNotice] = useState("");
  const [projects, setProjects] = useState<Workspace[]>([]);
  const [projectQuery, setProjectQuery] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [tab, setTab] = useState<"changes" | "preview" | "files" | "steps">("changes");
  const [mobilePane, setMobilePane] = useState<"projects" | "chat" | "tools">("chat");
  const mobile = useSyncExternalStore(subscribeViewport, () => window.matchMedia(mobileQuery).matches, () => true);
  const inspectorVisible = !mobile || mobilePane === "tools";
  const [expandedEditor, setExpandedEditor] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [sidebarTarget, setSidebarTarget] = useState<HTMLDivElement | null>(null);
  const [stepsTarget, setStepsTarget] = useState<HTMLDivElement | null>(null);
  const [reviewMessage, setReviewMessage] = useState<{ id: string; text: string } | undefined>();
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const selectThread = useCallback((selectedThread: string | null) => { setThreadId(selectedThread); setMobilePane("chat"); }, []);
  const consumeReview = useCallback(() => setReviewMessage(undefined), []);
  const review = useCallback((text: string) => { setReviewMessage({ id: crypto.randomUUID(), text }); setMobilePane("chat"); }, []);
  useEffect(() => {
    void api("/api/workspaces").then((d) => setProjects(d.workspaces || [])).catch((e) => setError(errorText(e)));
    try {
      const saved = JSON.parse(localStorage.getItem(`smaartex:layout:${id}`) || "null");
      if (saved) {
        if (typeof saved.left === "number") setLeft(Math.max(180, Math.min(360, saved.left)));
        if (typeof saved.right === "number") setRight(Math.max(320, Math.min(850, saved.right)));
        if (["changes", "preview", "files", "steps"].includes(saved.tab)) setTab(saved.tab);
      }
    } catch { /* Storage may be disabled. */ }
    setLayoutLoaded(true);
  }, [id]);
  useEffect(() => {
    if (!layoutLoaded) return;
    try { localStorage.setItem(`smaartex:layout:${id}`, JSON.stringify({ left, right, tab })); } catch { /* Keep the workspace usable without storage. */ }
  }, [id, left, right, tab, layoutLoaded]);
  const canLeave = () => !filesRef.current.some((f) => f.content !== f.saved) || confirm("В редакторе есть несохранённые изменения. Покинуть проект?");
  async function createProject(e: React.FormEvent) {
    e.preventDefault(); if (!canLeave()) return;
    setBusy(true);
    try { const d = await post("/api/workspaces", { name: projectName.trim() }); location.assign(`/workspaces/${d.workspace.id}`); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  }

  const readStatus = useCallback(async (signal: AbortSignal) => {
    try {
      const d = await api(base, { signal });
      if (signal.aborted) return;
      setWorkspace(d.workspace);
      setRuntime(d.runtime ?? null);
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    }
  }, [base]);
  const changed = useCallback(() => {
    const signal = fileScope.current?.signal;
    if (!signal) return;
    setTreeKey((n) => n + 1);
    const generation = ++refreshGeneration.current;
    for (const f of filesRef.current) {
      if (f.content !== f.saved || saving.current.has(f.path)) continue;
      void api(`${base}/files?type=read&path=${encodeURIComponent(f.path)}`, { signal, headers: passiveReadHeaders })
        .then((d) => {
          if (signal.aborted || generation !== refreshGeneration.current || saving.current.has(f.path)) return;
          updateFiles((old) =>
            old.map((current) =>
              current === f && current.saved !== d.content
                ? { ...current, content: d.content, saved: d.content, revision: current.revision + 1 }
                : current,
            ),
          );
        })
        .catch(() => {});
    }
  }, [base, updateFiles]);
  const refresh = useVisibleRefresh(readStatus, 5000);
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (filesRef.current.some((f) => f.content !== f.saved)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);
  async function lifecycle(action: string) {
    setBusy(true);
    setError("");
    try {
      await post(`${base}/${action}`);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function open(path: string) {
    setTab("files"); setMobilePane("tools");
    const signal = fileScope.current?.signal;
    if (!signal) return;
    wantedFile.current = path;
    if (filesRef.current.some(f => f.path === path)) { selectFile(path); return; }
    if (opening.current.has(path)) return;
    opening.current.add(path);
    setPendingFiles(n => n + 1);
    try {
      const d = await api(`${base}/files?type=read&path=${encodeURIComponent(path)}`, { signal });
      if (signal.aborted) return;
      updateFiles(old => [...old, { path, content: d.content, saved: d.content, revision: 0, instance: Symbol() }]);
      if (wantedFile.current === path) setSelected(path);
      void refresh();
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    } finally {
      opening.current.delete(path);
      setPendingFiles(n => n - 1);
    }
  }
  async function reloadFile() {
    const file = filesRef.current.find(f => f.path === selected);
    const signal = fileScope.current?.signal;
    if (!signal || !file || saving.current.has(file.path)) return;
    if (file.content !== file.saved && !confirm("Перезагрузить файл с сервера и отменить несохранённые изменения?")) return;
    try {
      const d = await api(`${base}/files?type=read&path=${encodeURIComponent(file.path)}`, { signal });
      if (signal.aborted || saving.current.has(file.path)) return;
      updateFiles(old => old.map(current => current === file
        ? { ...current, content: d.content, saved: d.content, revision: current.revision + 1 }
        : current));
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    }
  }
  async function save() {
    const file = filesRef.current.find(f => f.path === selected);
    if (!file) return;
    if (saving.current.has(file.path)) {
      saving.current.set(file.path, file);
      return;
    }
    if (file.content === file.saved) return;
    saving.current.set(file.path, file);
    setPendingFiles(n => n + 1);
    try {
      for (;;) {
        const snapshot = saving.current.get(file.path)!;
        try {
          await api(`${base}/files?path=${encodeURIComponent(file.path)}`, {
            method: "PUT",
            body: JSON.stringify({ content: snapshot.content }),
          });
          updateFiles(old => old.map(f => f.instance === snapshot.instance ? { ...f, saved: snapshot.content } : f));
        } catch (e) {
          setError(errorText(e));
          if (saving.current.get(file.path) === snapshot) return;
          continue;
        }
        const latest = saving.current.get(file.path)!;
        if (latest.instance === snapshot.instance && latest.content === snapshot.content) break;
      }
      setNotice("Файл сохранён");
      setTimeout(() => setNotice(""), 2500);
    } finally {
      saving.current.delete(file.path);
      setPendingFiles(n => n - 1);
      changed();
    }
  }
  function close(path: string) {
    const f = files.find((f) => f.path === path);
    if (
      f &&
      f.content !== f.saved &&
      !confirm("Закрыть файл без сохранения изменений?")
    )
      return;
    const rest = files.filter((f) => f.path !== path);
    updateFiles(() => rest);
    if (selected === path) selectFile(rest.at(-1)?.path || "");
  }
  function drag(kind: "left" | "right", e: React.PointerEvent) {
    e.preventDefault();
    const startX = e.clientX,
      initial =
        kind === "left" ? left : right;
    document.body.classList.add("resizing");
    const move = (event: PointerEvent) => {
      if (kind === "left")
        setLeft(Math.max(180, Math.min(360, initial + event.clientX - startX)));
      if (kind === "right")
        setRight(
          Math.max(320, Math.min(850, innerWidth - left - 350, initial - event.clientX + startX)),
        );
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  function openSettings() {
    if (!workspace) return;
    setName(workspace.name);
    setSleep(workspace.idleSleep ?? workspace.idle_sleep ?? true);
    setSettings(true);
  }
  async function saveSettings(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api(base, {
        method: "PATCH",
        body: JSON.stringify({
          name,
          idleSleep: sleep,
        }),
      });
      await refresh();
      setSettings(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const current = files.find((f) => f.path === selected);
  const running = workspace?.status === "running";
  useEffect(() => {
    if (!running) return;
    let nextActivity = 0;
    const recordInput = (event: Event) => {
      const now = performance.now();
      if (document.hidden || !event.isTrusted || now < nextActivity) return;
      nextActivity = now + 30_000;
      void post(`${base}/activity`).catch(() => {});
    };
    const events = ["pointerdown", "keydown", "input", "wheel"];
    for (const event of events) document.addEventListener(event, recordInput, { capture: true, passive: true });
    return () => { for (const event of events) document.removeEventListener(event, recordInput, true); };
  }, [base, running]);
  const packageJob = runtime?.packages?.job;
  const packageState = packageJob?.state;
  return (
    <div className="ide workbench">
      <header className="ide-topbar">
        <Link className="icon-button" href="/dashboard" title="Все проекты" onClick={(e) => { if (!canLeave()) e.preventDefault(); }}><ArrowLeft size={18} /></Link>
        <BrandMark className="ide-project-mark" /><strong>{workspace?.name || "Рабочая среда"}</strong>
        {workspace && <Status status={workspace.status} />}
        <div className="ide-topbar-right">
          {notice && <span className="save-notice"><Check size={14} />{notice}</span>}
          {agentBusy && <span className="agent-working"><span className="tiny-dot green" />Агент работает</span>}
          <span className="ide-private"><ShieldCheck size={14} />Приватный проект</span>
          <button className="button small-button" onClick={() => void lifecycle(running ? "stop" : "start")} disabled={busy || !workspace}>{busy ? <Busy /> : running ? <><Square size={13} />Остановить</> : <><Play size={13} />Запустить</>}</button>
          <button aria-label="Настройки проекта" className="icon-button" onClick={openSettings}><Settings2 size={18} /></button>
        </div>
      </header>
      <ErrorBanner message={error} onClose={() => setError("")} />
      {workspace && !running && <div className="workspace-sleep-banner"><span>Среда остановлена. Файлы и история сохранены.</span><button className="text-button" disabled={busy} onClick={() => void lifecycle("start")}><Play size={14} />Запустить</button></div>}
      {packageState === "queued" && <div className="workspace-sleep-banner" role="status"><span>Установка пакетов ожидает очереди.</span></div>}
      {packageState === "building" && <div className="workspace-sleep-banner" role="status"><span>Собираются образы среды с новыми пакетами. Текущая среда продолжает работать.</span></div>}
      {packageState === "pending_restart" && <div className="workspace-sleep-banner" role="status"><span>Пакеты готовы к применению. Завершите текущие задачи, нажмите «Остановить», затем «Запустить».</span></div>}
      {packageState === "failed" && <div className="workspace-sleep-banner" role="alert"><span>{packageJob?.error || "Не удалось установить пакеты. Работающая среда сохранена."}</span></div>}
      {runtime?.runtimeEnvironmentPending && <div className="workspace-sleep-banner" role="status"><span>Обновление среды ожидает перезапуска. Завершите текущие задачи, нажмите «Остановить», затем «Запустить».</span></div>}
      <nav className="workbench-mobile-nav" aria-label="Рабочее пространство">
        <button className={mobilePane === "projects" ? "active" : ""} onClick={() => setMobilePane("projects")}><FolderCode size={15} />Проекты</button>
        <button className={mobilePane === "chat" ? "active" : ""} onClick={() => setMobilePane("chat")}><MessageSquare size={15} />Чат{agentBusy && <span className="tiny-dot green" />}</button>
        <button className={mobilePane === "tools" ? "active" : ""} onClick={() => setMobilePane("tools")}><FileCode2 size={15} />Проект</button>
      </nav>
      <div className={`workbench-body mobile-${mobilePane} ${expandedEditor && tab === "files" ? "editor-expanded" : ""}`} style={{ "--sidebar-width": `${left}px`, "--inspector-width": `${right}px` } as React.CSSProperties}>
        <div className="workbench-upper">
          <aside className="workbench-sidebar">
            <div className="workbench-panel-toolbar"><span className="eyebrow">ПРОЕКТЫ</span><button className="icon-button" title="Новый проект" onClick={() => { setProjectName(""); setCreatingProject(true); }}><Plus size={15} /></button></div>
            <label className="workbench-search"><Search size={14} /><input aria-label="Поиск проектов" placeholder="Найти проект" value={projectQuery} onChange={(e) => setProjectQuery(e.target.value)} /></label>
            <nav className="workbench-projects" aria-label="Проекты">{projects.filter((p) => !p.deleted_at && !p.deletedAt && p.name.toLowerCase().includes(projectQuery.toLowerCase())).map((p) => <Link key={p.id} href={`/workspaces/${p.id}`} className={`workbench-project ${p.id === id ? "active" : ""}`} aria-current={p.id === id ? "page" : undefined} onClick={(e) => { if (p.id !== id && !canLeave()) e.preventDefault(); }}><FolderCode size={15} /><span>{p.name}</span>{p.status === "running" && <span className="tiny-dot green" />}</Link>)}</nav>
            <div className="workbench-sessions" ref={setSidebarTarget} />
          </aside>
          <div className="resize-handle vertical sidebar-resize" role="separator" aria-label="Размер списка проектов" aria-orientation="vertical" tabIndex={0} onKeyDown={(e) => { if (["ArrowLeft", "ArrowRight"].includes(e.key)) { e.preventDefault(); setLeft((v) => Math.max(180, Math.min(360, v + (e.key === "ArrowRight" ? 20 : -20)))); } }} onPointerDown={(e) => drag("left", e)} />
          <main className="workbench-chat"><CodexPanel id={id} running={!!running} onFilesChanged={changed} sidebarTarget={sidebarTarget} stepsTarget={stepsTarget} onBusyChange={setAgentBusy} onThreadChange={selectThread} reviewMessage={reviewMessage} onReviewMessageConsumed={consumeReview} /></main>
          <div className="resize-handle vertical inspector-resize" role="separator" aria-label="Размер панели проекта" aria-orientation="vertical" tabIndex={0} onKeyDown={(e) => { if (["ArrowLeft", "ArrowRight"].includes(e.key)) { e.preventDefault(); setRight((v) => Math.max(320, Math.min(850, v + (e.key === "ArrowLeft" ? 20 : -20)))); } }} onPointerDown={(e) => drag("right", e)} />
          <aside className="workbench-inspector">
            <div className="workbench-inspector-tabs" role="tablist" aria-label="Инструменты проекта">
              {([{ key: "changes", label: "Изменения", icon: GitBranch }, { key: "preview", label: "Превью", icon: Globe }, { key: "files", label: "Файлы", icon: FileCode2 }, { key: "steps", label: "Шаги", icon: ListChecks }] as const).map(({ key, label, icon: Icon }) => <button key={key} role="tab" id={`tab-${key}`} aria-selected={tab === key} aria-controls={`panel-${key}`} className={tab === key ? "active" : ""} onClick={() => setTab(key)}><Icon size={14} /><span>{label}</span></button>)}
              {tab === "files" && <button className="icon-button" title={expandedEditor ? "Свернуть редактор" : "Развернуть редактор"} aria-label={expandedEditor ? "Свернуть редактор" : "Развернуть редактор"} onClick={() => setExpandedEditor((v) => !v)}>{expandedEditor ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>}
            </div>
            <div id="panel-changes" role="tabpanel" aria-labelledby="tab-changes" className="workbench-tab-content" hidden={tab !== "changes"}><ChangesPanel active={inspectorVisible && tab === "changes"} id={id} running={!!running} agentBusy={agentBusy} refreshKey={treeKey} threadId={threadId} onChanged={changed} onReview={review} onOpenFile={(path) => void open(path)} /></div>
            <div id="panel-preview" role="tabpanel" aria-labelledby="tab-preview" className="workbench-tab-content" hidden={tab !== "preview"}><PreviewPanel active={inspectorVisible && tab === "preview"} id={id} running={!!running} /></div>
            <div id="panel-files" role="tabpanel" aria-labelledby="tab-files" className="workbench-tab-content workbench-files" hidden={tab !== "files"}>
              <div className="workbench-file-tree"><FileTree id={id} running={running} selected={selected} onOpen={(path) => void open(path)} onChange={changed} refreshKey={treeKey} /></div>
              <section className="editor-pane">
            <div className="editor-tabs">
              {files.map((f) => (
                <div
                  key={f.path}
                  className={`editor-tab ${selected === f.path ? "active" : ""}`}
                >
                  <button onClick={() => selectFile(f.path)}>
                    <FileCode2 size={14} />
                    <span>{f.path.split("/").at(-1)}</span>
                    {f.content !== f.saved && <i className="dirty-dot" />}
                  </button>
                  <button
                    title="Закрыть файл"
                    className="icon-button"
                    onClick={() => close(f.path)}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
              {current && (
                <button
                  className="editor-save icon-button"
                  title="Сохранить (Ctrl+S)"
                  disabled={fileBusy || current.content === current.saved}
                  onClick={() => void save()}
                >
                  <Save size={16} />
                </button>
              )}
            </div>
            {current ? (
              <>
                <div className="file-breadcrumb">
                  {current.path.split("/").join("  /  ")}
                  <div className="breadcrumb-actions">
                    {fileBusy && <Busy label="" />}
                    <button
                      className="icon-button"
                      title="Перезагрузить файл"
                      disabled={saving.current.has(current.path)}
                      onClick={() => void reloadFile()}
                    >
                      <RefreshCw size={12} />
                    </button>
                  </div>
                </div>
                <div className="editor-area">
                  <CodeEditor
                    key={id + current.path}
                    path={id + "/" + current.path}
                    value={current.content}
                    revision={current.revision}
                    onChange={(content) => {
                      updateFiles(old => old.map(f =>
                        f.instance === current.instance && f.content !== content ? { ...f, content } : f,
                      ));
                    }}
                    onSave={() => void save()}
                  />
                </div>
              </>
            ) : (
              <div className="editor-empty">
                <div className="editor-empty-symbol">
                  <FileCode2 size={42} />
                </div>
                <h2>Файлы проекта</h2>
                <p>Выберите файл в дереве проекта.</p>
                <div>
                  <kbd>Ctrl</kbd> + <kbd>S</kbd>
                  <span>Сохранить изменения</span>
                </div>
              </div>
            )}

              </section>
            </div>
            <div id="panel-steps" role="tabpanel" aria-labelledby="tab-steps" className="workbench-tab-content workbench-steps" hidden={tab !== "steps"} ref={setStepsTarget} />
          </aside>
        </div>
      </div>
      <footer className="ide-statusbar"><span><span className={running ? "tiny-dot green" : "tiny-dot"} />{running ? "Среда запущена" : "Среда остановлена"}</span><span>{files.filter((f) => f.content !== f.saved).length ? `${files.filter((f) => f.content !== f.saved).length} несохранённых файлов` : "Все изменения сохранены"}</span></footer>
      {settings && (
        <Modal title="Настройки проекта" onClose={() => setSettings(false)}>
          <form onSubmit={saveSettings}>
            <label>
              Название
              <input
                required
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={sleep}
                onChange={(e) => setSleep(e.target.checked)}
              />
              Останавливать среду при неактивности
            </label>
            <p className="small muted">
              Остановка сохраняет файлы, зависимости и сессии Codex.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                onClick={() => setSettings(false)}
              >
                Отмена
              </button>
              <button className="button primary" disabled={busy}>
                {busy ? <Busy /> : "Сохранить"}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {creatingProject && <Modal title="Новый проект" onClose={() => !busy && setCreatingProject(false)}><form onSubmit={createProject}><label>Название<input autoFocus required maxLength={80} value={projectName} onChange={(e) => setProjectName(e.target.value)} /></label><div className="modal-actions"><button type="button" className="button" onClick={() => setCreatingProject(false)}>Отмена</button><button className="button primary" disabled={busy || !projectName.trim()}>{busy ? <Busy /> : "Создать проект"}</button></div></form></Modal>}
    </div>
  );
}
export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <RequireSession><WorkspaceView key={id} id={id} /></RequireSession>;
}
