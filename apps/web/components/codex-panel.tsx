"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Plus,
  Square,
  MessageSquare,
  Archive,
  ShieldCheck,
  ChevronDown,
  CheckCircle2,
  LoaderCircle,
  AlertCircle,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, post, errorText, socketUrl, Thread } from "@/lib/api";
import { Modal, ErrorBanner, Busy } from "./ui";
type Message = {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  status?: string;
};
function itemText(item: any): string {
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content))
    return item.content.map((c: any) => c.text || "").join("\n");
  if (item.type === "commandExecution")
    return [item.command, item.aggregatedOutput].filter(Boolean).join("\n");
  if (item.type === "fileChange")
    return (item.changes || [])
      .map((c: any) => `${c.kind?.type || "Изменён"} ${c.path}`)
      .join("\n");
  if (item.type === "reasoning")
    return (item.summary || [])
      .map((s: any) => (typeof s === "string" ? s : s.text || ""))
      .join("\n");
  if(item.type==='webSearch')return `Веб-поиск: ${item.query||item.action?.query||item.status||'поиск'}`;
  if(item.type==='subAgentActivity')return `Субагент ${item.agentPath}: ${({started:'запущен',interacted:'сообщение',interrupted:'остановлен',completed:'завершён'} as Record<string,string>)[item.kind]||item.kind}`;
  if(item.type?.startsWith('collabAgent'))return `Субагенты: ${item.type.replace('collabAgent','')} · ${item.status||''}`;
  if(item.type==='codeMode')return item.code||item.output||'Выполнение инструментов';
  return "";
}
function history(thread: any): Message[] {
  const root = thread?.thread || thread;
  return (root?.turns || [])
    .flatMap((t: any) =>
      (t.items || []).map((item: any) => ({
        id: item.id,
        role:
          item.type === "userMessage"
            ? "user"
            : item.type === "agentMessage"
              ? "assistant"
              : "tool",
        text: itemText(item),
        status: item.status || t.status,
      })),
    )
    .filter((m: Message) => m.text);
}
export default function CodexPanel({
  id,
  running,
  onFilesChanged,
}: {
  id: string;
  running: boolean;
  onFilesChanged: () => void;
}) {
  const base = `/api/workspaces/${id}`;
  const [threads, setThreads] = useState<Thread[]>([]);
  const [selected, setSelected] = useState<Thread | null>(null);
  const selectedRef = useRef<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [model, setModel] = useState("");
  const [effort,setEffort]=useState("");
  const [catalogInfo,setCatalogInfo]=useState<any>(null);
  const catalogIdentity=useRef<string|null>(null);
  const activeModel=models.find(m=>m.model===model||m.id===model);
  const efforts=activeModel?.supportedReasoningEfforts||[];
  const unavailable=!!model&&!activeModel;

  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [turn, setTurn] = useState<string | null>(null);
  const [turnState, setTurnState] = useState("");
  const [connected, setConnected] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [policy, setPolicy] = useState<any>(null);
  const [review, setReview] = useState(false);
  const [reviewContents, setReviewContents] = useState<Record<string, string>>(
    {},
  );
  const [question, setQuestion] = useState<any>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const seq = useRef(0);
  const bottom = useRef<HTMLDivElement>(null);
  const refreshPolicy = useCallback(async () => {
    try {
      setPolicy(await api(`${base}/policy`));
    } catch (e) {
      setError(errorText(e));
    }
  }, [base]);
  const list = useCallback(async () => {
    try {
      setThreads((await api(`${base}/codex/threads`)).threads || []);
    } catch (e) {
      setError(errorText(e));
    }
  }, [base]);
  const read = useCallback(
    async (t: Thread) => {
      const d = await api(`${base}/codex/threads/${t.id}`);
      const data = d.thread || d;
      setMessages(history(data));
      const runningTurn = (data.thread?.turns || data.turns || []).find(
        (t: any) => t.status === "inProgress",
      );
      setTurn(runningTurn?.id || null);
      setTurnState(runningTurn ? "inProgress" : "");
    },
    [base],
  );
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  useEffect(() => {
    void list();
    void refreshPolicy();
  }, [list, refreshPolicy]);
  const refreshModels=useCallback(async()=>{
    try{
      const d=await api(`${base}/codex/models`);const m=d.models||[];
      if(catalogIdentity.current&&catalogIdentity.current!==d.catalogIdentity){setModel('');setEffort('');}
      catalogIdentity.current=d.catalogIdentity;setModels(m);setCatalogInfo(d);
      setModel(old=>old||(m.find((x:any)=>x.isDefault)||m[0])?.model||'');
    }catch(e){setCatalogInfo((old:any)=>({...old,stale:true}));setError(errorText(e));}
  },[base]);
  useEffect(()=>{setModels([]);setModel('');setCatalogInfo(null);setEffort('');},[base]);
  useEffect(()=>{if(!running)return;void refreshModels();const timer=setInterval(()=>void refreshModels(),15*60*1000);return()=>clearInterval(timer);},[running,refreshModels]);
  useEffect(()=>{setEffort(activeModel?.defaultReasoningEffort||'');},[model,activeModel?.defaultReasoningEffort]);
  useEffect(() => {
    if (!running) return;
    let disposed = false;
    let socket: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    function connect() {
      socket = new WebSocket(socketUrl(`/ws/workspaces/${id}/codex`));
      socket.onopen = () => {
        if (disposed) return;
        attempts = 0;
        seq.current = 0;
        setConnected(true);
        void refreshModels();
        if (selectedRef.current)
          void read(selectedRef.current).catch((e) => setError(errorText(e)));
      };
      socket.onclose = (e) => {
        setConnected(false);
        if (!disposed && e.code !== 1008)
          timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
      };
      socket.onmessage = (e) => {
        let event: any;
        try {
          event = JSON.parse(e.data);
        } catch {
          return;
        }
        const sequence = event.sequence || event.seq;
        const p = event.params || {};
        if (event.method === "runtime/connected") {
          seq.current = sequence || 0;
          return;
        }
        if (event.method === "runtime/requestUserInput") {
          setQuestion(p);
          setAnswers({});
          return;
        }
        if (sequence && sequence <= seq.current) return;
        if (sequence) seq.current = sequence;
        const current = selectedRef.current;
        if (!current) return;
        if (
          p.threadId &&
          p.threadId !== (current.codex_thread_id || current.id)
        )
          return;
        if (event.method === "item/agentMessage/delta") {
          setMessages((old) => {
            const index = old.findIndex((m) => m.id === p.itemId);
            if (index < 0)
              return [
                ...old,
                { id: p.itemId, role: "assistant", text: p.delta || "" },
              ];
            return old.map((m, i) =>
              i === index ? { ...m, text: m.text + (p.delta || "") } : m,
            );
          });
        }
        if (
          event.method === "item/started" ||
          event.method === "item/completed"
        ) {
          const item = p.item;
          if (item) {
            const text = itemText(item);
            if (text)
              setMessages((old) => {
                const found = old.some((m) => m.id === item.id);
                const m: Message = {
                  id: item.id,
                  role:
                    item.type === "agentMessage"
                      ? "assistant"
                      : item.type === "userMessage"
                        ? "user"
                        : "tool",
                  text,
                  status: item.status,
                };
                return found
                  ? old.map((x) => (x.id === item.id ? m : x))
                  : [...old, m];
              });
          }
        }
        if (event.method === "turn/started") {
          setTurn(p.turn?.id || p.turnId);
          setTurnState("inProgress");
        }
        if (event.method === "turn/completed") {
          setQuestion(null);
          setTurn(null);
          setTurnState(p.turn?.status || "completed");
          if (p.turn?.error)
            setError(p.turn.error.message || "Codex завершил запрос с ошибкой");
          void read(current).catch(() => {});
          onFilesChanged();
          void list();
        }
        if (event.method === "runtime/requestUserInput") {
          setQuestion(p);
          setAnswers({});
        }
        if (event.method === "error") {
          setError(p.error?.message || p.message || "Ошибка Codex");
        }
      };
    }
    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, [id, running, read, list, onFilesChanged]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [messages, turn]);
  async function choose(t: Thread) {
    if (turn && selected?.id !== t.id) {
      setError("Остановите текущую задачу перед сменой сессии.");
      return;
    }
    setBusy(true);
    setSelected(t);
    selectedRef.current = t;
    setSessionsOpen(false);
    setError("");
    try {
      await read(t);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    const d = await post(`${base}/codex/threads`, {
      title: prompt.trim().slice(0, 70) || "Новая сессия",
      ...(model ? { model } : {}),
    });
    const t = d.thread;
    setThreads((old) => [t, ...old]);
    setSelected(t);
    selectedRef.current = t;
    setMessages([]);
    setTurnState("");
    return t;
  }
  async function send() {
    if(unavailable||!activeModel){setError("Выберите доступную модель перед отправкой задачи.");return;}
    if (!prompt.trim() || busy || turn || !running) return;
    setBusy(true);
    setError("");
    const text = prompt.trim();
    try {
      const currentPolicy = await api(`${base}/policy`);
      setPolicy(currentPolicy);
      if (!currentPolicy.approved && currentPolicy.files?.length) {
        setReview(true);
        throw new Error("Сначала проверьте локальные инструкции проекта.");
      }
      const t = selected || (await create());
      const requestId = crypto.randomUUID();
      const d = await post(`${base}/codex/threads/${t.id}/turn`, {
        text,
        requestId,
        ...(model ? { model } : {}),
        ...(effort ? {effort} : {}),
      });
      setPrompt("");
      setMessages((old) =>
        old.slice(-2).some((m) => m.role === "user" && m.text === text)
          ? old
          : [...old, { id: requestId, role: "user", text }],
      );
      setTurn(d.turn?.id || d.turnId || null);
      setTurnState(d.turn?.status || "inProgress");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function interrupt() {
    if (!selected || !turn) return;
    try {
      await post(`${base}/codex/threads/${selected.id}/interrupt`, {
        turnId: turn,
      });
      setTurnState("interrupting");
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function archive(t: Thread) {
    if (!confirm("Архивировать эту сессию? История останется на сервере."))
      return;
    try {
      await api(`${base}/codex/threads/${t.id}`, { method: "DELETE" });
      if (selected?.id === t.id) {
        setSelected(null);
        selectedRef.current = null;
        setMessages([]);
      }
      await list();
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function openReview() {
    await refreshPolicy();
    setReview(true);
  }
  async function inspect(path: string) {
    try {
      const d = await api(
        `${base}/files?type=read&path=${encodeURIComponent(path)}`,
      );
      setReviewContents((old) => ({ ...old, [path]: d.content }));
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function answerQuestion() {
    if (!question) return;
    setBusy(true);
    try {
      const result = Object.fromEntries(
        (question.questions || []).map((q: any) => [
          q.id,
          { answers: [answers[q.id] || ""] },
        ]),
      );
      await post(`${base}/codex/respond`, {
        requestId: question.requestId,
        answers: result,
      });
      setQuestion(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function approve() {
    setBusy(true);
    try {
      await post(`${base}/policy`, { digest: policy.digest });
      await refreshPolicy();
      setReview(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const policyFiles = (policy?.files || []).map((f: any) =>
    typeof f === "string" ? f : f.path || f.name,
  );
  return (
    <div className="codex-panel">
      <div className="pane-header codex-heading">
        <div>
          <span className="codex-symbol">✳</span>
          <b>Codex</b>
          <span className={connected ? "tiny-dot green" : "tiny-dot"} />
        </div>
        <button
          className="icon-button"
          disabled={!!turn || busy}
          title="Новая сессия"
          onClick={() => {
            setSelected(null);
            selectedRef.current = null;
            setMessages([]);
            setTurnState("");
          }}
        >
          <Plus size={18} />
        </button>
      </div>
      <button
        className="thread-select"
        onClick={() => setSessionsOpen(!sessionsOpen)}
      >
        <MessageSquare size={14} />
        <span>{selected?.title || "Новая сессия"}</span>
        <ChevronDown size={14} />
      </button>
      {sessionsOpen && (
        <div className="thread-list">
          {threads.length === 0 ? (
            <p className="muted small">Пока нет сессий</p>
          ) : (
            threads.map((t) => (
              <div
                key={t.id}
                className={
                  selected?.id === t.id ? "thread-row active" : "thread-row"
                }
              >
                <button onClick={() => void choose(t)}>
                  {t.title || "Сессия Codex"}
                </button>
                <button
                  className="icon-button"
                  disabled={!!turn}
                  title="Архивировать"
                  onClick={() => void archive(t)}
                >
                  <Archive size={14} />
                </button>
              </div>
            ))
          )}
        </div>
      )}
      <div className="privacy-label">
        <ShieldCheck size={13} />
        Только контекст этого проекта
        <button
          title="Проверить инструкции проекта"
          onClick={() => void openReview()}
        >
          Настройки
        </button>
      </div>
      {policyFiles.length > 0 && !policy?.approved && (
        <button className="policy-banner" onClick={() => void openReview()}>
          <AlertCircle size={16} />
          Проверьте инструкции проекта перед запуском
        </button>
      )}
      <ErrorBanner message={error} onClose={() => setError("")} />
      <div className="chat-messages">
        {messages.length === 0 ? (
          <div className="codex-empty">
            <span className="codex-orb">✳</span>
            <h3>Что создадим?</h3>
            <p>
              Опишите задачу. Codex сможет работать с файлами, запускать команды
              и проверять результат.
            </p>
            <div className="prompt-hints">
              {[
                "Изучи проект и предложи следующий шаг",
                "Создай приложение по SPEC.md",
                "Найди и исправь ошибки",
              ].map((text) => (
                <button key={text} onClick={() => setPrompt(text)}>
                  {text}
                  <ArrowUp size={13} />
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`chat-message ${m.role}`}>
              {m.role === "tool" ? (
                <details className="tool-event">
                  <summary>
                    {m.status === "completed" ? (
                      <CheckCircle2 size={14} />
                    ) : (
                      <CodeIcon />
                    )}
                    <span>
                      {m.text.split("\n")[0]?.slice(0, 100) ||
                        "Локальный инструмент"}
                    </span>
                  </summary>
                  <pre>{m.text}</pre>
                </details>
              ) : (
                <>
                  <div className="message-role">
                    {m.role === "user" ? "Вы" : "✳ Codex"}
                  </div>
                  <div className="markdown">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {m.text}
                    </ReactMarkdown>
                  </div>
                </>
              )}
            </div>
          ))
        )}
        {turn && (
          <div className="turn-progress">
            <LoaderCircle size={14} className="spin" />
            {turnState === "interrupting"
              ? "Останавливаем…"
              : "Codex работает…"}
          </div>
        )}
        {!turn && turnState && (
          <div
            className={`turn-result ${turnState === "failed" ? "danger-text" : ""}`}
          >
            {turnState === "completed"
              ? "Задача завершена"
              : turnState === "interrupted"
                ? "Остановлено"
                : turnState === "failed"
                  ? "Задача завершилась с ошибкой"
                  : turnState}
          </div>
        )}
        <div ref={bottom} />
      </div>
      {question && (
        <div className="question-panel">
          <b>Codex уточняет</b>
          {(question.questions || []).map((q: any) => (
            <label key={q.id}>
              {q.question || q.header}
              {q.options?.length ? (
                <select
                  value={answers[q.id] || ""}
                  onChange={(e) =>
                    setAnswers((old) => ({ ...old, [q.id]: e.target.value }))
                  }
                >
                  <option value="">Выберите ответ</option>
                  {q.options.map((o: any) => (
                    <option key={o.label} value={o.label}>
                      {o.label}
                      {o.description ? " — " + o.description : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={answers[q.id] || ""}
                  onChange={(e) =>
                    setAnswers((old) => ({ ...old, [q.id]: e.target.value }))
                  }
                />
              )}
            </label>
          ))}
          <button
            className="button primary small-button"
            disabled={
              busy ||
              (question.questions || []).some((q: any) => !answers[q.id])
            }
            onClick={() => void answerQuestion()}
          >
            Отправить ответ
          </button>
        </div>
      )}
      <div className="composer">
        <textarea
          aria-label="Задача для Codex"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder={
            running ? "Опишите задачу для Codex…" : "Запустите рабочую среду"
          }
          disabled={!running}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="composer-bottom">
          <select
            title="Модель"
            aria-label="Модель Codex"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={!!turn || models.length === 0}
          >
            {unavailable&&<option value={model}>{model} — недоступна, выберите замену</option>}
            {models.length === 0 ? (
              <option value="">Модель: авто</option>
            ) : (
              models.map((m) => (
                <option key={m.id || m.model} value={m.model || m.id}>
                  {m.displayName || m.display_name || m.id || m.model}
                </option>
              ))
            )}
          </select>
          {efforts.length>0&&<select aria-label="Уровень рассуждения" value={effort} onChange={e=>setEffort(e.target.value)} disabled={!!turn}>
            {efforts.map((e:any)=><option key={e.reasoningEffort} value={e.reasoningEffort}>{e.reasoningEffort}</option>)}
          </select>}
          {turn ? (
            <button
              aria-label="Остановить Codex"
              className="send-button stop"
              onClick={() => void interrupt()}
            >
              <Square size={14} />
            </button>
          ) : (
            <button
              aria-label="Отправить задачу"
              className="send-button"
              disabled={busy || !prompt.trim() || !running || unavailable || !activeModel}
              onClick={() => void send()}
            >
              {busy ? (
                <LoaderCircle size={17} className="spin" />
              ) : (
                <ArrowUp size={18} />
              )}
            </button>
          )}
        </div>
      </div>
      <div className="composer-note">
        {catalogInfo?.codexVersion&&`Codex ${catalogInfo.codexVersion} · `}
        {catalogInfo?.stale?'Каталог временно устарел · ':''}
        Enter — отправить · Shift + Enter — новая строка
      </div>
      {review && (
        <Modal
          title="Локальные инструкции проекта"
          onClose={() => setReview(false)}
        >
          <p className="muted">
            Разрешение действует только для перечисленных файлов в этом проекте.
            Личные интеграции, MCP, hooks и память ChatGPT остаются запрещены. Локальные инструменты, субагенты и веб-поиск разрешены.
          </p>
          {policyFiles.length === 0 ? (
            <p>Файлы инструкций не обнаружены.</p>
          ) : (
            policyFiles.map((path: string) => (
              <div className="review-file" key={path}>
                <button
                  className="text-button"
                  onClick={() => void inspect(path)}
                >
                  {path}
                  <ChevronDown size={14} />
                </button>
                {reviewContents[path] !== undefined && (
                  <pre>{reviewContents[path]}</pre>
                )}
              </div>
            ))
          )}
          {policy?.forbidden && (
            <ErrorBanner message="Обнаружены запрещённые настройки, навыки или hooks. Проверьте их и перенесите за пределы проекта перед запуском Codex. Одобрить их нельзя." />
          )}
          {policy?.reason && <ErrorBanner message={policy.reason} />}
          <div className="modal-actions">
            <button className="button" onClick={() => setReview(false)}>
              Закрыть
            </button>
            {policyFiles.length > 0 &&
              !policy?.approved &&
              policy?.canApprove !== false && (
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() => void approve()}
                >
                  {busy ? (
                    <Busy />
                  ) : (
                    "Проверено. Разрешить локальные инструкции"
                  )}
                </button>
              )}
          </div>
        </Modal>
      )}
    </div>
  );
}
function CodeIcon() {
  return <span className="tool-icon">⌘</span>;
}
