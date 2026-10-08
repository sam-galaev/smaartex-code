"use client";
import Link from "next/link";
import { useState } from "react";
import { api, errorText } from "@/lib/api";
import { usePathname } from "next/navigation";
import {
  X,
  Layers3,
  Users,
  ShieldCheck,
  Activity,
  LogOut,
  LoaderCircle,
  AlertCircle,
  KeyRound,
} from "lucide-react";
import { useSession } from "@/lib/session";
export function BrandMark({ className = "" }: { className?: string }) {
  return (
    <span className={`brand-icon ${className}`} aria-hidden="true">
      <span className="brand-logo-mark" />
    </span>
  );
}
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <Link
      className="brand"
      href="/dashboard"
      aria-label="Smaartex Code — проекты"
    >
      <BrandMark />
      {!compact && (
        <span className="brand-wordmark">
          SMAARTEX<small>CODE WORKSPACE</small>
        </span>
      )}
    </Link>
  );
}
export function Status({ status }: { status: string }) {
  const names: Record<string, string> = {
    running: "Работает",
    stopped: "Остановлен",
    starting: "Запускается",
    creating: "Создаётся",
    stopping: "Останавливается",
    failed: "Ошибка",
    connected: "Подключено",
    disconnected: "Не подключено",
    refreshing: "Обновление",
    reconnect_required: "Нужен вход",
    rate_limited: "Лимит запросов",
    usage_limit: "Лимит плана",
    blocked: "Заблокировано",
    unsupported: "Недоступно",
  };
  return (
    <span className={`status status-${status}`}>
      <i />
      {names[status] || status}
    </span>
  );
}
export function ErrorBanner({
  message,
  onClose,
}: {
  message: string;
  onClose?: () => void;
}) {
  return message ? (
    <div className="error-banner" role="alert">
      <AlertCircle size={17} />
      <span>{message}</span>
      {onClose && (
        <button
          className="icon-button"
          onClick={onClose}
          aria-label="Закрыть ошибку"
        >
          <X size={16} />
        </button>
      )}
    </div>
  ) : null;
}
export function Busy({ label = "Загрузка…" }: { label?: string }) {
  return (
    <span className="busy">
      <LoaderCircle size={16} className="spin" />
      {label}
    </span>
  );
}
export function Modal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
}) {
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>
          <h2>{title}</h2>
          <button
            className="icon-button"
            onClick={onClose}
            aria-label="Закрыть"
          >
            <X size={20} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
export function AppShell({ children }: { children: React.ReactNode }) {
  const { user, logout, refresh } = useSession();
  const [timezoneOpen,setTimezoneOpen]=useState(false);
  const [timezone,setTimezone]=useState("");
  const [timezoneError,setTimezoneError]=useState("");
  const pathname = usePathname();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  async function changePassword(e: React.FormEvent) {
    e.preventDefault();
    setPasswordBusy(true);
    setPasswordError("");
    try {
      await api("/api/me/password", {
        method: "PUT",
        body: JSON.stringify({ currentPassword, password }),
      });
      setPasswordOpen(false);
      setPassword("");
      setCurrentPassword("");
    } catch (e) {
      setPasswordError(errorText(e));
    } finally {
      setPasswordBusy(false);
    }
  }
  const links = [
    ["/dashboard", "Проекты", Layers3],
    ...(user?.role === "admin"
      ? [
          ["/admin/users", "Профили", Users],
          ["/admin/openai", "ChatGPT", ShieldCheck],
          ["/admin/system", "Система", Activity],
        ]
      : []),
  ];
  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <Brand />
        <div className="sidebar-label">РАБОЧЕЕ ПРОСТРАНСТВО</div>
        <nav>
          {links.map(([href, label, Icon]: any) => (
            <Link
              key={href}
              className={pathname === href ? "nav-item active" : "nav-item"}
              href={href}
            >
              <Icon size={18} />
              {label}
            </Link>
          ))}
        </nav>
        <div className="mobile-session">
          <button
            title="Изменить пароль"
            aria-label="Изменить пароль"
            className="icon-button"
            onClick={() => setPasswordOpen(true)}
          >
            <KeyRound size={16} />
          </button>
          <button
            title="Выйти"
            aria-label="Выйти"
            className="icon-button"
            onClick={() => void logout()}
          >
            <LogOut size={16} />
          </button>
        </div>
        <div className="sidebar-bottom">
          <div className="private-note">
            <ShieldCheck size={17} />
            <div>
              Личная платформа<small>Изолированные проекты</small>
            </div>
          </div>
          <button className="text-button" onClick={()=>{setTimezone(user?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone);setTimezoneError('');setTimezoneOpen(true);}}>{user?.timezone||'Настроить часовой пояс'}</button>
          <div className="profile-row">
            <span className="avatar">{user?.username[0]?.toUpperCase()}</span>
            <span>
              {user?.username}
              <small>
                {user?.role === "admin"
                  ? "Администратор"
                  : "Внутренний профиль"}
              </small>
            </span>
            <button
              title="Изменить пароль"
              aria-label="Изменить пароль"
              className="icon-button"
              onClick={() => setPasswordOpen(true)}
            >
              <KeyRound size={16} />
            </button>
            <button
              title="Выйти"
              aria-label="Выйти"
              className="icon-button"
              onClick={() => void logout()}
            >
              <LogOut size={17} />
            </button>
          </div>
        </div>
      </aside>
      <main className="app-main">{children}</main>
      {timezoneOpen && <Modal title="Часовой пояс" onClose={()=>setTimezoneOpen(false)}>
        <ErrorBanner message={timezoneError}/>
        <p>Codex обновляется по понедельникам с 03:00 до 05:00 вашего времени. Занятые среды остаются работать.</p>
        <label>Часовой пояс IANA<input aria-label="Часовой пояс" value={timezone} onChange={e=>setTimezone(e.target.value)} list="timezones"/></label>
        <datalist id="timezones">{Intl.supportedValuesOf('timeZone').map(z=><option key={z} value={z}/>)}</datalist>
        <button className="button primary" onClick={()=>void api('/api/me',{method:'PATCH',body:JSON.stringify({timezone})}).then(async()=>{await refresh();setTimezoneOpen(false);}).catch(e=>setTimezoneError(errorText(e)))}>Сохранить</button>
      </Modal>}
      {passwordOpen && (
        <Modal title="Изменить пароль" onClose={() => setPasswordOpen(false)}>
          <form onSubmit={changePassword}>
            <ErrorBanner message={passwordError} />
            <label>
              Текущий пароль
              <input
                type="password"
                required
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </label>
            <label>
              Новый пароль
              <input
                type="password"
                minLength={14}
                required
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <p className="small muted">
              Не менее 14 символов. Остальные сеансы этого профиля будут
              завершены.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="button"
                onClick={() => setPasswordOpen(false)}
              >
                Отмена
              </button>
              <button className="button primary" disabled={passwordBusy}>
                {passwordBusy ? <Busy /> : "Изменить пароль"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
