"use client";
import { useCallback, useState, FormEvent } from "react";
import Link from "next/link";
import {
  Plus,
  Search,
  ArrowUpRight,
  FolderCode,
  MoreHorizontal,
  Play,
  Square,
  Trash2,
  Pencil,
  RotateCcw,
  Clock3,
  Layers3,
} from "lucide-react";
import { api, post, errorText, dateText, Workspace } from "@/lib/api";
import { useVisibleRefresh } from "@/lib/use-visible-refresh";
import { RequireSession, useSession } from "@/lib/session";
import { AppShell, Status, Modal, Busy, ErrorBanner } from "@/components/ui";
function Dashboard() {
  const { user } = useSession();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [showDeleted, setShowDeleted] = useState(false);
  const [dialog, setDialog] = useState<{
    kind: "create" | "rename" | "delete";
    workspace?: Workspace;
  } | null>(null);
  const [name, setName] = useState("");
  const [dialogError, setDialogError] = useState("");
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState("");
  const readStatus = useCallback(async (signal: AbortSignal) => {
    try {
      const data = await api("/api/workspaces?includeDeleted=1", { signal });
      if (!signal.aborted) setWorkspaces(data.workspaces);
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);
  const refresh = useVisibleRefresh(readStatus, 15000);
  const deleted = (w: Workspace) => !!(w.deleted_at || w.deletedAt);
  const active = workspaces.filter((w) => !deleted(w));
  const list = workspaces.filter(
    (w) =>
      (showDeleted ? deleted(w) : !deleted(w)) &&
      w.name.toLowerCase().includes(query.toLowerCase()),
  );
  function open(kind: "create" | "rename" | "delete", workspace?: Workspace) {
    setDialogError("");
    setName(kind === "rename" ? workspace?.name || "" : "");
    setDialog({ kind, workspace });
    setMenu("");
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!dialog || busy) return;
    setBusy(true);
    setDialogError("");
    try {
      if (dialog.kind === "create") {
        const d = await post("/api/workspaces", { name });
        location.assign(`/workspaces/${d.workspace.id}`);
      } else if (dialog.kind === "rename")
        await api(`/api/workspaces/${dialog.workspace!.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name }),
        });
      else
        await api(`/api/workspaces/${dialog.workspace!.id}`, {
          method: "DELETE",
          body: JSON.stringify({ confirm: name }),
        });
      setDialog(null);
      await refresh();
    } catch (e) {
      setDialogError(
        e instanceof TypeError
          ? "Сервис недоступен. Проверьте подключение и повторите сохранение."
          : errorText(e),
      );
    } finally {
      setBusy(false);
    }
  }
  async function action(w: Workspace, what: string) {
    setMenu("");
    setBusy(true);
    try {
      await post(`/api/workspaces/${w.id}/${what}`);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AppShell>
      <header className="page-top">
        <div className="breadcrumb">
          Рабочее пространство <span>/</span> Проекты
        </div>
        <span className="small muted">
          {new Date().toLocaleDateString("ru-RU", {
            day: "numeric",
            month: "long",
            year: "numeric",
          })}
        </span>
      </header>
      <section className="page-content">
        <div className="page-heading">
          <div>
            <div className="eyebrow">СОЗДАВАЙТЕ В СВОЁМ ТЕМПЕ</div>
            <h1>
              Ваши проекты<span className="heading-dot">.</span>
            </h1>
            <p className="muted">
              Всё готово для следующей идеи, {user?.username}.
            </p>
          </div>
          <button className="button primary" onClick={() => open("create")}>
            <Plus size={18} />
            Новый проект
          </button>
        </div>
        <ErrorBanner message={error} onClose={() => setError("")} />
        <div className="stats-grid">
          <div className="stat">
            <Layers3 size={20} />
            <div>
              <strong>{active.length}</strong>
              <span>Всего проектов</span>
            </div>
          </div>
          <div className="stat">
            <span className="live-dot" />
            <div>
              <strong>
                {active.filter((w) => w.status === "running").length}
              </strong>
              <span>Сейчас работают</span>
            </div>
          </div>
          <div className="stat">
            <Clock3 size={20} />
            <div>
              <strong>Автопауза</strong>
              <span>Данные сохраняются</span>
            </div>
          </div>
        </div>
        <div className="list-toolbar">
          <div className="segmented">
            <button
              className={!showDeleted ? "selected" : ""}
              onClick={() => setShowDeleted(false)}
            >
              Все проекты
            </button>
            <button
              className={showDeleted ? "selected" : ""}
              onClick={() => setShowDeleted(true)}
            >
              Корзина
            </button>
          </div>
          <div className="search">
            <Search size={16} />
            <input
              aria-label="Поиск проектов"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Найти проект…"
            />
          </div>
        </div>
        {loading ? (
          <Busy />
        ) : list.length === 0 ? (
          <div className="empty-state">
            <FolderCode size={40} />
            <h2>
              {query
                ? "Ничего не найдено"
                : showDeleted
                  ? "Корзина пуста"
                  : "Место для вашей следующей идеи"}
            </h2>
            <p>
              {query
                ? "Попробуйте другое название."
                : showDeleted
                  ? "Удалённые проекты можно восстановить здесь."
                  : "Создайте проект, откройте терминал и начните с первого запроса Codex."}
            </p>
            {!showDeleted && !query && (
              <button className="button primary" onClick={() => open("create")}>
                <Plus size={16} />
                Создать проект
              </button>
            )}
          </div>
        ) : (
          <div className="project-grid">
            {list.map((w) => (
              <article key={w.id} className="project-card">
                <div className="project-card-top">
                  <span className="project-icon">
                    <FolderCode size={24} />
                  </span>
                  <Status status={w.status} />
                  <div className="dropdown-wrap">
                    <button
                      aria-label={`Действия с ${w.name}`}
                      className="icon-button"
                      onClick={() => setMenu(menu === w.id ? "" : w.id)}
                    >
                      <MoreHorizontal size={20} />
                    </button>
                    {menu === w.id && (
                      <div className="dropdown">
                        {deleted(w) ? (
                          <button onClick={() => void action(w, "restore")}>
                            <RotateCcw size={15} />
                            Восстановить
                          </button>
                        ) : (
                          <>
                            <button onClick={() => open("rename", w)}>
                              <Pencil size={15} />
                              Переименовать
                            </button>
                            <button
                              onClick={() =>
                                void action(
                                  w,
                                  w.status === "running" ? "stop" : "start",
                                )
                              }
                            >
                              {w.status === "running" ? (
                                <Square size={15} />
                              ) : (
                                <Play size={15} />
                              )}{" "}
                              {w.status === "running"
                                ? "Остановить"
                                : "Запустить"}
                            </button>
                            <button
                              className="danger-text"
                              onClick={() => open("delete", w)}
                            >
                              <Trash2 size={15} />В корзину
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                <h2>{w.name}</h2>
                <p className="small muted">
                  Изолированный проект · Codex
                </p>
                <div className="project-card-foot">
                  <span className="small muted">
                    {dateText(w.last_active_at || w.updated_at || w.created_at)}
                  </span>
                  {deleted(w) ? (
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void action(w, "restore")}
                    >
                      Восстановить
                      <RotateCcw size={14} />
                    </button>
                  ) : (
                    <Link href={`/workspaces/${w.id}`} className="text-button">
                      Открыть
                      <ArrowUpRight size={17} />
                    </Link>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
        <div className="dashboard-note">
          <span className="note-dot" />
          Проекты, файлы и история Codex сохраняются после остановки рабочей
          среды.
        </div>
      </section>
      {dialog && (
        <Modal
          title={
            dialog.kind === "create"
              ? "Новый проект"
              : dialog.kind === "rename"
                ? "Переименовать проект"
                : "Переместить в корзину"
          }
          onClose={() => !busy && setDialog(null)}
        >
          <form onSubmit={submit}>
            <ErrorBanner message={dialogError} />
            {dialog.kind === "delete" && (
              <p className="muted">
                Контейнеры будут остановлены. Проект можно восстановить из
                корзины. Введите <b>{dialog.workspace?.name}</b> для
                подтверждения.
              </p>
            )}
            <label>
              {dialog.kind === "delete"
                ? "Название для подтверждения"
                : "Название проекта"}
              <input
                required
                maxLength={80}
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Например, Personal website"
              />
            </label>
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => setDialog(null)}
              >
                Отмена
              </button>
              <button
                className={`button ${dialog.kind === "delete" ? "danger" : "primary"}`}
                disabled={
                  busy ||
                  !name.trim() ||
                  (dialog.kind === "delete" && name !== dialog.workspace?.name)
                }
              >
                {busy ? (
                  <Busy />
                ) : dialog.kind === "create" ? (
                  "Создать проект"
                ) : dialog.kind === "delete" ? (
                  "В корзину"
                ) : (
                  "Сохранить"
                )}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </AppShell>
  );
}
export default function Page() {
  return (
    <RequireSession>
      <Dashboard />
    </RequireSession>
  );
}
