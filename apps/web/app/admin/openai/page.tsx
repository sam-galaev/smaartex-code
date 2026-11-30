"use client";
import { useCallback, useState } from "react";
import {
  ShieldCheck,
  ExternalLink,
  RefreshCw,
  Unplug,
  ArrowRight,
  KeyRound,
  Info,
} from "lucide-react";
import { api, post, errorText, dateText } from "@/lib/api";
import { useVisibleRefresh } from "@/lib/use-visible-refresh";
import { RequireSession } from "@/lib/session";
import { AppShell, Status, ErrorBanner, Busy } from "@/components/ui";
function OpenAIPage() {
  const [status, setStatus] = useState<any>(null);
  const [device, setDevice] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"siwc" | "device">("siwc");
  const readStatus = useCallback(async (signal: AbortSignal) => {
    try {
      const d = await api("/api/admin/openai/status", { signal });
      if (signal.aborted) return;
      setStatus(d);
      if (d.status === "connected") setDevice(null);
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    }
  }, []);
  const refresh = useVisibleRefresh(readStatus, 5000);
  async function action(what: string) {
    if (
      what === "disconnect" &&
      !confirm(
        "Отключить ChatGPT? Новые задачи Codex будут недоступны до повторного входа.",
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      const d = await post(
        `/api/admin/openai/${what}`,
        what === "connect" ? { mode } : {},
      );
      if (what === "connect") setDevice(d);
      else setDevice(null);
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
          Администрирование <span>/</span> ChatGPT
        </div>
        <button className="text-button" onClick={() => void refresh()}>
          <RefreshCw size={14} />
          Обновить
        </button>
      </header>
      <section className="page-content">
        <div className="page-heading">
          <div>
            <div className="eyebrow">ОДНО ПОДКЛЮЧЕНИЕ · ВАШИ ПРОЕКТЫ</div>
            <h1>
              ChatGPT<span className="heading-dot">.</span>
            </h1>
            <p className="muted">
              Центральная авторизация Codex через подписку владельца.
            </p>
          </div>
        </div>
        <ErrorBanner message={error} onClose={() => setError("")} />
        {status?.privacyAudit?.passed === false && (
          <ErrorBanner message="Privacy policy violation: запрос заблокирован. Проверьте версию Codex и локальную политику." />
        )}
        <div className="admin-columns">
          <div>
            <section className="settings-card">
              <header>
                <span className="connection-icon">✳</span>
                <div>
                  <h2>Подключение к ChatGPT</h2>
                  <p className="muted small">Sign in with ChatGPT</p>
                </div>
                {status && <Status status={status.status} />}
              </header>
              <div className="detail-rows">
                <div>
                  <span>Аккаунт</span>
                  <strong>{status?.email || "Не подключён"}</strong>
                </div>
                <div>
                  <span>План</span>
                  <strong>{status?.plan || "Не определён"}</strong>
                </div>
                <div>
                  <span>Последнее обновление</span>
                  <strong>{dateText(status?.lastRefresh)}</strong>
                </div>
                <div>
                  <span>Следующее обновление</span>
                  <strong>{dateText(status?.nextRefresh)}</strong>
                </div>
              </div>
              {status?.error && (
                <div className="connection-warning">
                  <Info size={17} />
                  <p>{status.error}</p>
                </div>
              )}
              {!device && (
                <>
                  <label>
                    Способ подключения
                    <select
                      value={mode}
                      onChange={(e) =>
                        setMode(e.target.value as "siwc" | "device")
                      }
                    >
                      <option value="siwc">
                        Sign in with ChatGPT · официальный OAuth
                      </option>
                      <option value="device">
                        Device Code · проверка совместимости
                      </option>
                    </select>
                  </label>
                  <div className="card-actions">
                    <button
                      className="button primary"
                      disabled={busy}
                      onClick={() => void action("connect")}
                    >
                      {busy ? (
                        <Busy />
                      ) : (
                        <>
                          <KeyRound size={16} />
                          {status?.connected
                            ? "Подключить заново"
                            : "Подключить ChatGPT"}
                          <ArrowRight size={16} />
                        </>
                      )}
                    </button>
                    {status?.connected && (
                      <button
                        className="button"
                        disabled={busy}
                        onClick={() => void action("disconnect")}
                      >
                        <Unplug size={16} />
                        Отключить
                      </button>
                    )}
                  </div>
                </>
              )}
              {device && (
                <div className="device-flow">
                  <h3>
                    {device.mode === "siwc"
                      ? "Подтвердите вход в браузере"
                      : "Подтвердите Device Code"}
                  </h3>
                  {device.authorizationUrl ? (
                    <>
                      <p>
                        Для возврата OAuth откройте дополнительный SSH-туннель:
                      </p>
                      <code className="command">
                        ssh -N -L 1455:127.0.0.1:1455 user@your-vps
                      </code>
                      <a
                        className="button primary"
                        href={device.authorizationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Войти с ChatGPT
                        <ExternalLink size={16} />
                      </a>
                      <p className="small muted">
                        Замените user@your-vps на ваше SSH-подключение. После
                        подтверждения эта страница обновит статус.
                      </p>
                    </>
                  ) : device.userCode ? (
                    <>
                      <a
                        href={device.verificationUrl}
                        className="text-button"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Открыть страницу подтверждения
                        <ExternalLink size={15} />
                      </a>
                      <div className="device-code">{device.userCode}</div>
                      <p className="small muted">
                        Одноразовый код доступен только администратору в этом
                        окне.
                      </p>
                    </>
                  ) : (
                    <p>
                      {device.message ||
                        device.error ||
                        device.status ||
                        "Авторизация запущена"}
                    </p>
                  )}
                  <Busy label="Ожидаем подтверждение…" />
                  <button
                    className="button"
                    onClick={() => void action("cancel")}
                    disabled={busy}
                  >
                    Отменить
                  </button>
                </div>
              )}
            </section>
          </div>
          <div>
            <section className="settings-card privacy-card">
              <ShieldCheck size={27} />
              <h2>Только ваш проект</h2>
              <p>
                Платформа использует ChatGPT для авторизации и доступной квоты
                Codex.
              </p>
              <ul>
                <li>Локальная история отдельно для каждого проекта</li>
                <li>Токены остаются в центральном защищённом хранилище</li>
                <li>Память, Apps, плагины и MCP запрещены политикой среды</li>
                <li>GitHub подключается отдельно через терминал</li>
              </ul>
            </section>
            <div className="subtle-card">
              <b>Общий плановый лимит</b>
              <p className="small muted">
                Все рабочие среды расходуют одну квоту подписки. Доступность
                модели определяется реальным запросом.
              </p>
            </div>
            {status?.deviceCompatibility && (
              <div className="subtle-card">
                <b>Совместимость Device Code</b>
                <p className="small muted">
                  {typeof status.deviceCompatibility === "string"
                    ? status.deviceCompatibility
                    : status.deviceCompatibility.reason ||
                      status.deviceCompatibility.status ||
                      "Требуется проверка"}
                </p>
              </div>
            )}
          </div>
        </div>
      </section>
    </AppShell>
  );
}
export default function Page() {
  return (
    <RequireSession admin>
      <OpenAIPage />
    </RequireSession>
  );
}
