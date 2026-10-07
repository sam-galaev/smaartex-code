"use client";
import { useCallback, useEffect, useState } from "react";
import {
  Plus,
  Users,
  KeyRound,
  UserRoundCheck,
  UserRoundX,
} from "lucide-react";
import { api, post, errorText, dateText, User } from "@/lib/api";
import { RequireSession, useSession } from "@/lib/session";
import { AppShell, Modal, Busy, ErrorBanner } from "@/components/ui";
function UsersPage() {
  const { user: me } = useSession();
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<"create" | User | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("user");
  const refresh = useCallback(async () => {
    try {
      setUsers((await api("/api/admin/users")).users);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (modal === "create")
        await post("/api/admin/users", { username, password, role });
      else if (modal)
        await api(`/api/admin/users/${modal.id}`, {
          method: "PATCH",
          body: JSON.stringify({ password }),
        });
      setModal(null);
      setPassword("");
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function toggle(u: User) {
    if (
      !confirm(
        `${u.disabled ? "Включить" : "Отключить"} профиль ${u.username}?`,
      )
    )
      return;
    try {
      await api(`/api/admin/users/${u.id}`, {
        method: "PATCH",
        body: JSON.stringify({ disabled: !u.disabled }),
      });
      await refresh();
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <AppShell>
      <header className="page-top">
        <div className="breadcrumb">
          Администрирование <span>/</span> Профили
        </div>
      </header>
      <section className="page-content">
        <div className="page-heading">
          <div>
            <div className="eyebrow">УПРАВЛЕНИЕ ДОСТУПОМ</div>
            <h1>
              Внутренние профили<span className="heading-dot">.</span>
            </h1>
            <p className="muted">
              Отдельные проекты и GitHub identities одного владельца.
            </p>
          </div>
          <button
            className="button primary"
            onClick={() => {
              setModal("create");
              setUsername("");
              setPassword("");
            }}
          >
            <Plus size={17} />
            Создать профиль
          </button>
        </div>
        <ErrorBanner message={error} onClose={() => setError("")} />
        <div className="info-card">
          <Users size={20} />
          <p>
            Эта личная установка использует одну подписку ChatGPT. Все профили
            принадлежат одному владельцу и расходуют общий плановый лимит.
          </p>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Профиль</th>
                <th>Роль</th>
                <th>Статус</th>
                <th>Создан</th>
                <th>Действия</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div className="table-user">
                      <span className="avatar">
                        {u.username[0].toUpperCase()}
                      </span>
                      <b>{u.username}</b>
                      {u.id === me?.id && (
                        <span className="muted small">вы</span>
                      )}
                    </div>
                  </td>
                  <td>
                    {u.role === "admin" ? "Администратор" : "Пользователь"}
                  </td>
                  <td>
                    <span
                      className={`status ${u.disabled ? "status-stopped" : "status-running"}`}
                    >
                      <i />
                      {u.disabled ? "Отключён" : "Активен"}
                    </span>
                  </td>
                  <td className="muted">{dateText(u.created_at)}</td>
                  <td>
                    <div className="table-actions">
                      <button
                        title="Изменить пароль"
                        className="icon-button"
                        onClick={() => {
                          setModal(u);
                          setPassword("");
                        }}
                      >
                        <KeyRound size={17} />
                      </button>
                      <button
                        title={u.disabled ? "Включить" : "Отключить"}
                        className="icon-button"
                        disabled={u.id === me?.id}
                        onClick={() => void toggle(u)}
                      >
                        {u.disabled ? (
                          <UserRoundCheck size={18} />
                        ) : (
                          <UserRoundX size={18} />
                        )}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {modal && (
        <Modal
          title={
            modal === "create"
              ? "Создать внутренний профиль"
              : `Пароль: ${modal.username}`
          }
          onClose={() => !busy && setModal(null)}
        >
          <form onSubmit={submit}>
            {modal === "create" && (
              <>
                <label>
                  Логин
                  <input
                    required
                    minLength={3}
                    maxLength={32}
                    pattern="[a-zA-Z0-9_-]+"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    autoComplete="off"
                  />
                </label>
                <label>
                  Роль
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                  >
                    <option value="user">Пользователь</option>
                    <option value="admin">Администратор</option>
                  </select>
                </label>
              </>
            )}
            <label>
              Новый пароль
              <input
                type="password"
                autoComplete="new-password"
                required
                minLength={14}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <p className="small muted">
              Не менее 14 символов, включая буквы верхнего и нижнего регистра,
              цифры и специальный символ.
            </p>
            <div className="modal-actions">
              <button
                className="button"
                type="button"
                onClick={() => setModal(null)}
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
    </AppShell>
  );
}
export default function Page() {
  return (
    <RequireSession admin>
      <UsersPage />
    </RequireSession>
  );
}
