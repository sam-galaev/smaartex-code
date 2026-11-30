"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  File,
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  FilePlus,
  FolderPlus,
  RefreshCw,
  Pencil,
  Trash2,
} from "lucide-react";
import { api, post, errorText, passiveReadHeaders } from "@/lib/api";
import { Modal, ErrorBanner, Busy } from "./ui";
interface Entry {
  name: string;
  path?: string;
  type: string;
  isDirectory?: boolean;
}
export default function FileTree({
  id,
  running,
  selected,
  onOpen,
  onChange,
  refreshKey,
}: {
  id: string;
  running: boolean;
  selected: string;
  onOpen: (path: string) => void;
  onChange: () => void;
  refreshKey: number;
}) {
  const [dirs, setDirs] = useState<Record<string, Entry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{
    action: "file" | "directory" | "rename" | "delete";
    path: string;
  } | null>(null);
  const [name, setName] = useState("");
  const listingRequests = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const requests = listingRequests.current;
    return () => {
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, [id, running]);
  const load = useCallback(
    async (path = "", passive = false) => {
      const requests = listingRequests.current;
      requests.get(path)?.abort();
      const request = new AbortController();
      requests.set(path, request);
      try {
        const d = await api(
          `/api/workspaces/${id}/files?path=${encodeURIComponent(path)}`,
          { signal: request.signal, headers: passive ? passiveReadHeaders : undefined },
        );
        if (!request.signal.aborted) setDirs((old) => ({ ...old, [path]: d.entries || [] }));
      } catch (e) {
        if (!request.signal.aborted) setError(errorText(e));
      } finally {
        if (requests.get(path) === request) requests.delete(path);
      }
    },
    [id],
  );
  useEffect(() => {
    if (!running) return;
    for (const path of expanded) void load(path, true);
  }, [load, refreshKey, running]);
  async function toggle(path: string) {
    const open = new Set(expanded);
    if (open.has(path)) open.delete(path);
    else {
      open.add(path);
      void load(path);
    }
    setExpanded(open);
  }
  function show(
    action: "file" | "directory" | "rename" | "delete",
    path: string,
  ) {
    setDialog({ action, path });
    setName(action === "rename" ? path : "");
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!dialog) return;
    setBusy(true);
    setError("");
    try {
      const base = `/api/workspaces/${id}/files`;
      if (dialog.action === "delete")
        await api(`${base}?path=${encodeURIComponent(dialog.path)}`, {
          method: "DELETE",
        });
      else if (dialog.action === "rename")
        await api(base, {
          method: "PATCH",
          body: JSON.stringify({ from: dialog.path, to: name }),
        });
      else await post(base, { path: name, type: dialog.action });
      setDialog(null);
      onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const render = (path: string, depth = 0): React.ReactNode =>
    (dirs[path] || [])
      .slice()
      .sort(
        (a, b) =>
          Number(b.type === "directory" || b.isDirectory) -
            Number(a.type === "directory" || a.isDirectory) ||
          a.name.localeCompare(b.name),
      )
      .map((entry) => {
        const p = entry.path || [path, entry.name].filter(Boolean).join("/");
        const dir = entry.type === "directory" || entry.isDirectory;
        const open = expanded.has(p);
        return (
          <div key={p}>
            <div
              className={`file-row ${selected === p ? "selected" : ""}`}
              style={{ paddingLeft: 10 + depth * 14 }}
            >
              <button
                className="file-label"
                title={p}
                onClick={() => (dir ? void toggle(p) : onOpen(p))}
              >
                {dir ? (
                  open ? (
                    <ChevronDown size={13} />
                  ) : (
                    <ChevronRight size={13} />
                  )
                ) : (
                  <span className="chevron-spacer" />
                )}
                {dir ? (
                  open ? (
                    <FolderOpen className="folder-icon" size={15} />
                  ) : (
                    <Folder className="folder-icon" size={15} />
                  )
                ) : (
                  <File className="file-icon" size={15} />
                )}
                <span>{entry.name}</span>
              </button>
              <div className="file-actions">
                <button
                  className="icon-button"
                  title="Переименовать"
                  onClick={() => show("rename", p)}
                >
                  <Pencil size={12} />
                </button>
                <button
                  className="icon-button"
                  title="Удалить"
                  onClick={() => show("delete", p)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
            {dir && open && render(p, depth + 1)}
          </div>
        );
      });
  return (
    <>
      <div className="pane-header">
        <span>ФАЙЛЫ ПРОЕКТА</span>
        <div>
          <button
            title="Новый файл"
            aria-label="Новый файл"
            className="icon-button"
            onClick={() => show("file", "")}
          >
            <FilePlus size={15} />
          </button>
          <button
            title="Новая папка"
            aria-label="Новая папка"
            className="icon-button"
            onClick={() => show("directory", "")}
          >
            <FolderPlus size={15} />
          </button>
          <button
            title="Обновить"
            className="icon-button"
            onClick={() => {
              for (const p of expanded) void load(p);
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      <ErrorBanner message={error} onClose={() => setError("")} />
      <div className="file-tree">
        {render("")}
        {dirs[""]?.length === 0 && (
          <div className="tree-empty">
            Здесь пока нет файлов.
            <button className="text-button" onClick={() => show("file", "")}>
              Создать первый файл
            </button>
          </div>
        )}
      </div>
      {dialog && (
        <Modal
          title={
            dialog.action === "delete"
              ? "Удалить файл или папку"
              : dialog.action === "rename"
                ? "Переименовать"
                : dialog.action === "file"
                  ? "Создать файл"
                  : "Создать папку"
          }
          onClose={() => !busy && setDialog(null)}
        >
          <form onSubmit={submit}>
            {dialog.action === "delete" ? (
              <p>
                Удалить <b>{dialog.path}</b>? Это действие нельзя отменить.
              </p>
            ) : (
              <label>
                Путь относительно проекта
                <input
                  value={name}
                  required
                  autoFocus
                  onChange={(e) => setName(e.target.value)}
                  placeholder={
                    dialog.action === "directory"
                      ? "src/components"
                      : "src/index.ts"
                  }
                />
              </label>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                onClick={() => setDialog(null)}
              >
                Отмена
              </button>
              <button
                disabled={busy}
                className={`button ${dialog.action === "delete" ? "danger" : "primary"}`}
              >
                {busy ? (
                  <Busy />
                ) : dialog.action === "delete" ? (
                  "Удалить"
                ) : (
                  "Сохранить"
                )}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
