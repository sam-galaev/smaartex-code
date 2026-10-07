"use client";
import { useState, FormEvent, useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Terminal,
  ShieldCheck,
  GitBranch,
  Code2,
} from "lucide-react";
import { post, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { Brand, Busy, ErrorBanner } from "@/components/ui";
export default function Login() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { user, accept } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (user) router.replace("/dashboard");
  }, [user, router]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      accept(await post("/api/auth/login", { username, password }));
      const next = new URLSearchParams(location.search).get("next");
      router.replace(
        next?.startsWith("/") && !next.startsWith("//") ? next : "/dashboard",
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setPassword("");
    }
  }
  return (
    <div className="login-page">
      <section className="login-story">
        <Brand />
        <div className="login-headline">
          <div className="login-brand-art">
            <img
              src="/smaartex-logo.png"
              alt="Smaartex"
              width={824}
              height={824}
            />
          </div>
          <div className="eyebrow">ВАША ИДЕЯ. ВАШ КОД.</div>
          <h1>
            Создавайте то,
            <br />
            что имеет
            <span> значение.</span>
          </h1>
          <p>
            Код, терминал и Codex в одной
            <br />
            личной рабочей среде.
          </p>
          <div className="login-features">
            <span>
              <Code2 size={17} />
              Редактор кода
            </span>
            <span>
              <Terminal size={17} />
              Терминал
            </span>
            <span>
              <GitBranch size={17} />
              GitHub
            </span>
          </div>
        </div>
        <div className="login-foot">
          <ShieldCheck size={17} />
          Каждый проект — в своей изолированной среде.
        </div>
      </section>
      <section className="login-form-side">
        <form onSubmit={submit} className="login-form">
          <div className="eyebrow">С ВОЗВРАЩЕНИЕМ</div>
          <h2>Войти в Smaartex Code</h2>
          <p className="muted">Продолжите работу над своими проектами.</p>
          <ErrorBanner message={error} />
          <label>
            Логин
            <input
              autoComplete="username"
              required
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Ваш внутренний профиль"
            />
          </label>
          <label>
            Пароль
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Введите пароль"
            />
          </label>
          <button className="button primary full" disabled={busy}>
            {busy ? (
              <Busy label="Входим…" />
            ) : (
              <>
                Войти в рабочую среду
                <ArrowRight size={17} />
              </>
            )}
          </button>
          <p className="login-help">
            Профили создаёт администратор платформы.
            <br />
            Вход в ChatGPT настраивается отдельно после входа.
          </p>
        </form>
        <div className="login-copyright">
          Smaartex Code · Личная среда разработки
        </div>
      </section>
    </div>
  );
}
