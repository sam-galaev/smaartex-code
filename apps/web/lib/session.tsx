"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { api, post, setCsrf, User } from "./api";
const Context = createContext<{
  user: User | null;
  loading: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  accept: (data: any) => void;
}>({
  user: null,
  loading: true,
  refresh: async () => {},
  logout: async () => {},
  accept: () => {},
});
export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const accept = useCallback((data: any) => {
    setUser(data.user);
    setCsrf(data.csrfToken || "");
    setLoading(false);
  }, []);
  const refresh = useCallback(async () => {
    try {
      accept(await api("/api/me"));
    } catch {
      setUser(null);
      setCsrf("");
    } finally {
      setLoading(false);
    }
  }, [accept]);
  useEffect(() => {
    void refresh();
    const expired = () => {
      setUser(null);
      setCsrf("");
    };
    window.addEventListener("smaartex:unauthorized", expired);
    return () => window.removeEventListener("smaartex:unauthorized", expired);
  }, [refresh]);
  useEffect(() => {
    if (!user || user.timezone) return;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timezone) void api("/api/me", {method:"PATCH", body:JSON.stringify({timezone,onlyIfUnset:true})})
      .then(d=>setUser(d.user)).catch(()=>{});
  }, [user]);
  async function logout() {
    await post("/api/auth/logout");
    setUser(null);
    setCsrf("");
    router.push("/login");
  }
  return (
    <Context.Provider value={{ user, loading, refresh, logout, accept }}>
      {children}
    </Context.Provider>
  );
}
export const useSession = () => useContext(Context);
export function RequireSession({
  children,
  admin = false,
}: {
  children: React.ReactNode;
  admin?: boolean;
}) {
  const { user, loading } = useSession();
  const router = useRouter();
  const path = usePathname();
  useEffect(() => {
    if (!loading && !user)
      router.replace(`/login?next=${encodeURIComponent(path)}`);
  }, [loading, user, router, path]);
  if (loading || !user)
    return (
      <div className="loading-screen">
        <span className="spinner" />
        Загружаем рабочую среду…
      </div>
    );
  if (admin && user.role !== "admin")
    return (
      <main className="center-state">
        <h1>Нет доступа</h1>
        <p>Этот раздел доступен администратору.</p>
        <a href="/dashboard">К проектам</a>
      </main>
    );
  return <>{children}</>;
}
