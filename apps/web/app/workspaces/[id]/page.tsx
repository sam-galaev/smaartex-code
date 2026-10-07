"use client";
import { use, useCallback, useEffect, useRef, useState } from "react";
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
  Terminal,
  Globe,
  GitBranch,
  RefreshCw,
  ExternalLink,
  Check,
  ShieldCheck,
} from "lucide-react";
import { api, post, errorText, Workspace } from "@/lib/api";
import { RequireSession } from "@/lib/session";
import { BrandMark, Status, Modal, Busy, ErrorBanner } from "@/components/ui";
import FileTree from "@/components/file-tree";
import CodexPanel from "@/components/codex-panel";
const CodeEditor = dynamic(() => import("@/components/code-editor"), {
  ssr: false,
});
const TerminalPanel = dynamic(() => import("@/components/terminal"), {
  ssr: false,
});
type OpenFile = { path: string; content: string; saved: string };
function WorkspaceView({ id }: { id: string }) {
  const base = `/api/workspaces/${id}`;
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<OpenFile[]>([]);
  const [selected, setSelected] = useState("");
  const filesRef = useRef(files);
  const selectedRef = useRef(selected);
  const [fileBusy, setFileBusy] = useState(false);
  const [treeKey, setTreeKey] = useState(0);
  const [bottom, setBottom] = useState<"terminal" | "preview" | "git">(
    "terminal",
  );
  const [preview, setPreview] = useState("");
  const [settings, setSettings] = useState(false);
  const [name, setName] = useState("");
  const [sleep, setSleep] = useState(true);
  const [port, setPort] = useState(3000);
  const [previewTarget, setPreviewTarget] = useState<"shell" | "agent">(
    "shell",
  );
  const [left, setLeft] = useState(225);
  const [right, setRight] = useState(370);
  const [bottomHeight, setBottomHeight] = useState(245);
  const [git, setGit] = useState<any>(null);
  const [gitName, setGitName] = useState("");
  const [gitEmail, setGitEmail] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = useCallback(async () => {
    try {
      const d = await api(base);
      setWorkspace(d.workspace);
    } catch (e) {
      setError(errorText(e));
    }
  }, [base]);
  const changed = useCallback(() => {
    setTreeKey((n) => n + 1);
    for (const f of filesRef.current) {
      void api(`${base}/files?type=read&path=${encodeURIComponent(f.path)}`)
        .then((d) => {
          setFiles((old) =>
            old.map((current) =>
              current.path === f.path && current.content === current.saved
                ? { ...current, content: d.content, saved: d.content }
                : current,
            ),
          );
        })
        .catch(() => {});
    }
  }, [base]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    filesRef.current = files;
    selectedRef.current = selected;
  }, [files, selected]);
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
    if (files.some((f) => f.path === path)) {
      setSelected(path);
      return;
    }
    setFileBusy(true);
    try {
      const d = await api(
        `${base}/files?type=read&path=${encodeURIComponent(path)}`,
      );
      setFiles((old) => [
        ...old,
        { path, content: d.content, saved: d.content },
      ]);
      setSelected(path);
      void refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setFileBusy(false);
    }
  }
  async function reloadFile() {
    const file = filesRef.current.find((f) => f.path === selectedRef.current);
    if (!file) return;
    if (
      file.content !== file.saved &&
      !confirm(
        "Перезагрузить файл с сервера и отменить несохранённые изменения?",
      )
    )
      return;
    try {
      const d = await api(
        `${base}/files?type=read&path=${encodeURIComponent(file.path)}`,
      );
      setFiles((old) =>
        old.map((f) =>
          f.path === file.path
            ? { ...f, content: d.content, saved: d.content }
            : f,
        ),
      );
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function save() {
    const file = filesRef.current.find((f) => f.path === selectedRef.current);
    if (!file) return;
    setFileBusy(true);
    try {
      await api(`${base}/files?path=${encodeURIComponent(file.path)}`, {
        method: "PUT",
        body: JSON.stringify({ content: file.content }),
      });
      setFiles((old) =>
        old.map((f) =>
          f.path === file.path ? { ...f, saved: file.content } : f,
        ),
      );
      setNotice("Файл сохранён");
      setTimeout(() => setNotice(""), 2500);
      changed();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setFileBusy(false);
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
    setFiles(rest);
    if (selected === path) setSelected(rest.at(-1)?.path || "");
  }
  function drag(kind: "left" | "right" | "bottom", e: React.PointerEvent) {
    e.preventDefault();
    const startX = e.clientX,
      startY = e.clientY,
      initial =
        kind === "left" ? left : kind === "right" ? right : bottomHeight;
    document.body.classList.add("resizing");
    const move = (event: PointerEvent) => {
      if (kind === "left")
        setLeft(Math.max(165, Math.min(420, initial + event.clientX - startX)));
      if (kind === "right")
        setRight(
          Math.max(280, Math.min(650, initial - event.clientX + startX)),
        );
      if (kind === "bottom")
        setBottomHeight(
          Math.max(
            130,
            Math.min(innerHeight - 230, initial - event.clientY + startY),
          ),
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
  async function loadGit() {
    try {
      const d = await api(`${base}/git`);
      setGit(d);
      setGitName(d.authorName || d.name || "");
      setGitEmail(d.authorEmail || d.email || "");
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function saveGit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`${base}/git`, {
        method: "PUT",
        body: JSON.stringify({ name: gitName, email: gitEmail }),
      });
      await loadGit();
      setNotice("Git identity сохранена");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function previewStart() {
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    setBusy(true);
    try {
      const d = await post(`${base}/preview-ticket`);
      const url = new URL(d.url, location.href);
      if (url.hostname === location.hostname)
        throw new Error("Для предпросмотра нужен отдельный hostname.");
      setPreview(url.origin);
      setBottom("preview");
      if (tab) tab.location.replace(url.href);
      else
        throw new Error(
          "Разрешите всплывающие окна и повторите открытие preview.",
        );
    } catch (e) {
      tab?.close();
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function openSettings() {
    if (!workspace) return;
    setName(workspace.name);
    setSleep(workspace.idleSleep ?? workspace.idle_sleep ?? true);
    setPort(workspace.previewPort || workspace.preview_port || 3000);
    setPreviewTarget(workspace.preview_target || "shell");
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
          previewPort: port,
          previewTarget,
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
  return (
    <div className="ide">
      <header className="ide-topbar">
        <Link className="icon-button" href="/dashboard" title="Все проекты">
          <ArrowLeft size={18} />
        </Link>
        <BrandMark className="ide-project-mark" />
        <strong>{workspace?.name || "Рабочая среда"}</strong>
        {workspace && <Status status={workspace.status} />}
        <div className="ide-topbar-right">
          {notice && (
            <span className="save-notice">
              <Check size={14} />
              {notice}
            </span>
          )}
          <span className="ide-private">
            <ShieldCheck size={14} />
            Приватный проект
          </span>
          <button
            className="button small-button"
            onClick={() => void lifecycle(running ? "stop" : "start")}
            disabled={busy || !workspace}
          >
            {busy ? (
              <Busy />
            ) : running ? (
              <>
                <Square size={13} />
                Остановить
              </>
            ) : (
              <>
                <Play size={13} />
                Запустить
              </>
            )}
          </button>
          <button
            aria-label="Настройки проекта"
            className="icon-button"
            onClick={openSettings}
          >
            <Settings2 size={18} />
          </button>
        </div>
      </header>
      <ErrorBanner message={error} onClose={() => setError("")} />
      {workspace && !running && (
        <div className="workspace-sleep-banner">
          <span>Рабочая среда остановлена. Файлы и история сохранены.</span>
          <button
            className="text-button"
            disabled={busy}
            onClick={() => void lifecycle("start")}
          >
            <Play size={14} />
            Запустить
          </button>
        </div>
      )}
      <div
        className="ide-body"
        style={
          {
            "--tree-width": `${left}px`,
            "--chat-width": `${right}px`,
            "--bottom-height": `${bottomHeight}px`,
          } as React.CSSProperties
        }
      >
        <div className="ide-upper">
          <aside className="file-pane">
            <FileTree
              id={id}
              selected={selected}
              onOpen={(path) => void open(path)}
              onChange={changed}
              refreshKey={treeKey}
            />
          </aside>
          <div
            className="resize-handle vertical tree-resize"
            role="separator"
            aria-label="Размер дерева файлов"
            onPointerDown={(e) => drag("left", e)}
          />
          <section className="editor-pane">
            <div className="editor-tabs">
              {files.map((f) => (
                <div
                  key={f.path}
                  className={`editor-tab ${selected === f.path ? "active" : ""}`}
                >
                  <button onClick={() => setSelected(f.path)}>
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
                    revision={current.saved}
                    onChange={(content) => {
                      filesRef.current = filesRef.current.map((f) =>
                        f.path === current.path ? { ...f, content } : f,
                      );
                      setFiles(filesRef.current);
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
                <h2>Пространство для вашего кода</h2>
                <p>Выберите файл слева или поручите задачу Codex.</p>
                <div>
                  <kbd>Ctrl</kbd> + <kbd>S</kbd>
                  <span>Сохранить изменения</span>
                </div>
              </div>
            )}
          </section>
          <div
            className="resize-handle vertical"
            role="separator"
            aria-label="Размер Codex"
            onPointerDown={(e) => drag("right", e)}
          />
          <aside className="chat-pane">
            <CodexPanel id={id} running={!!running} onFilesChanged={changed} />
          </aside>
        </div>
        <div
          className="resize-handle horizontal"
          role="separator"
          aria-label="Высота терминала"
          onPointerDown={(e) => drag("bottom", e)}
        />
        <section className="bottom-pane">
          <div className="bottom-tabs">
            <button
              className={bottom === "terminal" ? "active" : ""}
              onClick={() => setBottom("terminal")}
            >
              <Terminal size={15} />
              Терминал
            </button>
            <button
              className={bottom === "preview" ? "active" : ""}
              onClick={() => setBottom("preview")}
            >
              <Globe size={15} />
              Предпросмотр
            </button>
            <button
              className={bottom === "git" ? "active" : ""}
              onClick={() => {
                setBottom("git");
                void loadGit();
              }}
            >
              <GitBranch size={15} />
              Git и GitHub
            </button>
            <span className="bottom-tabs-meta">/workspace</span>
          </div>
          <div className="bottom-content">
            <div
              className="terminal-slot"
              style={{ display: bottom === "terminal" ? "block" : "none" }}
            >
              <TerminalPanel id={id} running={!!running} />
            </div>
            {bottom === "preview" && (
              <div className="preview-panel">
                <div className="preview-bar">
                  <span className="muted small">
                    Приватный предпросмотр · порт{" "}
                    {workspace?.preview_port || 3000}
                  </span>
                  <button
                    className="text-button"
                    onClick={() => void previewStart()}
                    disabled={busy || !running}
                  >
                    <RefreshCw size={13} />
                    {preview ? "Обновить доступ" : "Открыть preview"}
                  </button>
                </div>
                <div className="preview-empty">
                  <Globe size={28} />
                  <p>
                    {preview ? (
                      `Предпросмотр открыт в отдельной вкладке: ${preview}`
                    ) : (
                      <>
                        Запустите приложение на <code>0.0.0.0:3000</code> в
                        терминале,
                        <br />
                        затем нажмите «Открыть preview».
                      </>
                    )}
                  </p>
                  <span className="small muted">
                    SSH-туннель: -L 8081:127.0.0.1:8081 · Chrome / Firefox ·
                    приватный origin проекта
                  </span>
                </div>
              </div>
            )}
            {bottom === "git" && (
              <div className="git-panel">
                <section>
                  <div className="git-title">
                    <GitBranch size={17} />
                    <b>{git?.branch || "Git repository"}</b>
                    <button
                      className="icon-button"
                      title="Обновить Git"
                      onClick={() => void loadGit()}
                    >
                      <RefreshCw size={14} />
                    </button>
                  </div>
                  <pre className="git-status">
                    {typeof git?.status === "string"
                      ? git.status
                      : git?.status
                        ? JSON.stringify(git.status, null, 2)
                        : "Инициализируйте репозиторий командой git init."}
                  </pre>
                </section>
                <section>
                  <b>Автор коммитов</b>
                  <form className="git-form" onSubmit={saveGit}>
                    <input
                      aria-label="Git author name"
                      placeholder="Имя автора"
                      value={gitName}
                      onChange={(e) => setGitName(e.target.value)}
                      required
                    />
                    <input
                      type="email"
                      aria-label="Git author email"
                      placeholder="Email автора"
                      value={gitEmail}
                      onChange={(e) => setGitEmail(e.target.value)}
                      required
                    />
                    <button className="button small-button" disabled={busy}>
                      Сохранить
                    </button>
                  </form>
                </section>
                <section>
                  <b>
                    GitHub{" "}
                    {git?.github?.connected ? (
                      <span className="green-text">
                        · {git.github.username || "Подключён"}
                      </span>
                    ) : (
                      <span className="muted">· Не подключён</span>
                    )}
                  </b>
                  <p className="small muted">
                    Подключите GitHub этого профиля в терминале:
                  </p>
                  <code className="command">
                    gh auth login --hostname github.com --git-protocol https
                    --web
                  </code>
                  <p className="small muted">
                    Для push и PR используется этот GitHub account. Автор
                    коммитов задаётся отдельно.
                  </p>
                </section>
              </div>
            )}
          </div>
        </section>
      </div>
      <footer className="ide-statusbar">
        <span>
          <span className={running ? "tiny-dot green" : "tiny-dot"} />
          {running ? "Среда запущена" : "Среда остановлена"}
        </span>
        <span>
          {current ? current.path : "Smaartex Code"}
          <span className="statusbar-divider">·</span>UTF-8
          <span className="statusbar-divider">·</span>
          {files.filter((f) => f.content !== f.saved).length
            ? `${files.filter((f) => f.content !== f.saved).length} несохранённых`
            : "Все изменения сохранены"}
        </span>
      </footer>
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
            <label>
              Контейнер предпросмотра
              <select
                value={previewTarget}
                onChange={(e) =>
                  setPreviewTarget(e.target.value as "shell" | "agent")
                }
              >
                <option value="shell">
                  Shell · сервер запущен в терминале
                </option>
                <option value="agent">Agent · сервер запущен Codex</option>
              </select>
            </label>
            <label>
              Порт предпросмотра
              <input type="number" value={3000} disabled />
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
    </div>
  );
}
export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <RequireSession>
      <WorkspaceView id={id} />
    </RequireSession>
  );
}
