"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Plus, Square, MessageSquare, Archive, Pencil, Search, ShieldCheck, ChevronDown, CheckCircle2, LoaderCircle, AlertCircle, Terminal, FileCode2, Users, ListChecks, Folder, File, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, post, errorText, socketUrl, Thread } from "@/lib/api";
import { ChatMode, ChatMessage, PlanStep, itemText, messageFromItem, threadHistory, upsertMessage, mergeHistory, eventBelongsToThread, proposedPlan, mentionAt } from "@/lib/chat-state";
import { Modal, ErrorBanner, Busy } from "./ui";
import ContextUsageIndicator from "./context-usage";
import { latestContextUsage, type ContextUsage } from "../../../packages/shared/context-usage";

type ChatThread = Thread & { mode?: ChatMode; draft?: string; last_plan?: string | null; plan?: PlanStep[]; activeTurn?: string | null; pendingQuestions?: any[] };
type Snapshot = { last_plan?: string | null; plan?: PlanStep[]; plan_explanation?: string | null; activeTurn?: string | null; pendingQuestions?: any[]; contextUsage?: ContextUsage | null };
type Props = {
  id: string;
  running: boolean;
  onFilesChanged: () => void;
  sidebarTarget?: HTMLElement | null;
  stepsTarget?: HTMLElement | null;
  onBusyChange?: (busy: boolean) => void;
  onThreadChange?: (threadId: string | null) => void;
  reviewMessage?: { id: string; text: string } | null;
  onReviewMessageConsumed?: () => void;
};
const modes: { id: ChatMode; label: string; hint: string }[] = [
  { id: "discuss", label: "Обсудить", hint: "Читает проект и отвечает, без изменения файлов" },
  { id: "plan", label: "План", hint: "Изучает проект и составляет план, без изменения файлов" },
  { id: "execute", label: "Делать", hint: "Меняет файлы и запускает проверки" },
];

export default function CodexPanel({ id, running, onFilesChanged, sidebarTarget, stepsTarget, onBusyChange, onThreadChange, reviewMessage, onReviewMessageConsumed }: Props) {
  const base = `/api/workspaces/${id}`;
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [selected, setSelected] = useState<ChatThread | null>(null);
  const selectedRef = useRef<ChatThread | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [catalogInfo, setCatalogInfo] = useState<any>(null);
  const catalogIdentity = useRef<string | null>(null);
  const activeModel = models.find((m) => m.model === model || m.id === model);
  const efforts = activeModel?.supportedReasoningEfforts || [];
  const unavailable = !!model && !activeModel;
  const [mode, setMode] = useState<ChatMode>("discuss");
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const answering = useRef(false);
  const [loading, setLoading] = useState(false);
  const [turn, setTurn] = useState<string | null>(null);
  const [turnState, setTurnState] = useState("");
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const workspaceBusyRef = useRef(false);
  const [activeThreads, setActiveThreads] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const contextCache = useRef<Record<string, ContextUsage | null>>({});
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [renaming, setRenaming] = useState<ChatThread | null>(null);
  const [title, setTitle] = useState("");
  const [policy, setPolicy] = useState<any>(null);
  const [review, setReview] = useState(false);
  const [reviewContents, setReviewContents] = useState<Record<string, string>>({});
  const [question, setQuestion] = useState<any>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, boolean>>({});
  const answerCache = useRef<Record<string, Record<string, string>>>({});
  const [steps, setSteps] = useState<PlanStep[]>([]);
  const [planExplanation, setPlanExplanation] = useState("");
  const [lastPlan, setLastPlan] = useState("");
  const seq = useRef(0);
  const epoch = useRef<string | null>(null);
  const revision = useRef(0);
  const readGeneration = useRef(0);
  const drafts = useRef<Record<string, string>>({});
  const modeCache = useRef<Record<string, ChatMode>>({});
  const draftTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const patchQueues = useRef<Record<string, Promise<any>>>({});
  const snapshots = useRef<Record<string, Snapshot>>({});
  const retryRequest = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const completedTurns = useRef(new Set<string>());
  const consumedReviews = useRef(new Set<string>());
  const bottom = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionEntries, setMentionEntries] = useState<any[]>([]);
  const [mentionError, setMentionError] = useState("");
  const callbacks = useRef({ onFilesChanged, onBusyChange, onThreadChange, onReviewMessageConsumed });
  callbacks.current = { onFilesChanged, onBusyChange, onThreadChange, onReviewMessageConsumed };

  const markBusy = useCallback((value: boolean) => {
    workspaceBusyRef.current = value;
    setWorkspaceBusy(value);
    callbacks.current.onBusyChange?.(value);
  }, []);
  const patch = useCallback((threadId: string, values: Record<string, unknown>) => {
    // Serialize per session so a slower draft save cannot replace a newer edit.
    const previous = patchQueues.current[threadId] || Promise.resolve();
    const next = previous.catch(() => {}).then(() => api(`${base}/codex/threads/${threadId}`, { method: "PATCH", body: JSON.stringify(values) }));
    patchQueues.current[threadId] = next;
    void next.catch((e) => setError(errorText(e)));
    return next;
  }, [base]);
  const saveDraft = useCallback((threadId: string) => {
    clearTimeout(draftTimers.current[threadId]);
    delete draftTimers.current[threadId];
    return patch(threadId, { draft: drafts.current[threadId] || "" });
  }, [patch]);
  const updatePrompt = useCallback((text: string) => {
    const key = selectedRef.current?.id || "new";
    drafts.current[key] = text;
    setPrompt(text);
    if (key === "new") {
      try { sessionStorage.setItem(`smaartex:new-draft:${id}`, text); } catch {}
    } else {
      clearTimeout(draftTimers.current[key]);
      draftTimers.current[key] = setTimeout(() => void saveDraft(key), 450);
    }
  }, [id, saveDraft]);
  const refreshPolicy = useCallback(async () => {
    try { setPolicy(await api(`${base}/policy`)); } catch (e) { setError(errorText(e)); }
  }, [base]);
  const list = useCallback(async () => {
    try {
      const result = await api(`${base}/codex/threads`);
      setThreads(result.threads || []);
      return (result.threads || []) as ChatThread[];
    } catch (e) { setError(errorText(e)); return []; }
  }, [base]);
  const updateContextUsage = useCallback((threadId: string, incoming: unknown) => {
    const usage = latestContextUsage(contextCache.current[threadId], incoming);
    contextCache.current[threadId] = usage;
    const current = selectedRef.current;
    if (current && (current.codex_thread_id || current.id) === threadId) setContextUsage(usage);
    return usage;
  }, []);
  const hydrateSnapshot = useCallback((data: Snapshot) => {
    const current = selectedRef.current;
    if (current) updateContextUsage(current.codex_thread_id || current.id, data.contextUsage);
    else setContextUsage(null);
    setSteps(data.plan || []);
    setPlanExplanation(data.plan_explanation || "");
    setLastPlan(data.last_plan || "");
    setTurn(data.activeTurn || null);
    setTurnState(data.activeTurn ? "inProgress" : "");
    const pending = data.pendingQuestions?.[0] || null;
    setQuestion(pending);
    setAnswers(pending ? answerCache.current[pending.requestId] || {} : {});
    setCustomAnswers({});
  }, [updateContextUsage]);
  const read = useCallback(async (thread: ChatThread) => {
    const generation = ++readGeneration.current;
    const currentRevision = revision.current;
    const response = await api(`${base}/codex/threads/${thread.id}`);
    if (generation !== readGeneration.current || selectedRef.current?.id !== thread.id) return;
    const data = response.thread || response;
    if (data.codex_thread_id && data.codex_thread_id !== selectedRef.current.codex_thread_id) {
      selectedRef.current = { ...selectedRef.current, codex_thread_id: data.codex_thread_id };
      setSelected(selectedRef.current);
      setThreads((old) => old.map((item) => item.id === thread.id ? { ...item, codex_thread_id: data.codex_thread_id } : item));
    }
    const nativeId = selectedRef.current.codex_thread_id || thread.id;
    const usage = updateContextUsage(nativeId, data.contextUsage);
    const history = threadHistory(data.thread || data);
    if (revision.current === currentRevision) {
      setMessages(history);
      const active = (data.turns || []).find((t: any) => t.status === "inProgress");
      const snapshot = { ...data, contextUsage: usage, activeTurn: data.activeTurn || active?.id || null };
      snapshots.current[nativeId] = snapshot;
      hydrateSnapshot(snapshot);
      if (!data.last_plan) {
        const planMessage = [...history].reverse().find((m) => m.role === "assistant" && proposedPlan(m.text));
        if (planMessage) setLastPlan(proposedPlan(planMessage.text) || "");
      }
      const last = data.turns?.at(-1);
      if (!snapshot.activeTurn && last) setTurnState(last.status || "");
    } else setMessages((live) => mergeHistory(history, live));
    if (!(thread.id in drafts.current)) {
      drafts.current[thread.id] = data.draft || "";
      setPrompt(data.draft || "");
    }
    if (!(thread.id in modeCache.current)) {
      modeCache.current[thread.id] = data.mode || "execute";
      setMode(data.mode || "execute");
    }
  }, [base, hydrateSnapshot, updateContextUsage]);

  async function choose(thread: ChatThread) {
    const oldId = selectedRef.current?.id;
    if (oldId && draftTimers.current[oldId]) void saveDraft(oldId);
    selectedRef.current = thread;
    setSelected(thread);
    callbacks.current.onThreadChange?.(thread.id);
    try { localStorage.setItem(`smaartex:session:${id}`, thread.id); } catch {}
    setMessages([]);
    setPrompt(drafts.current[thread.id] ?? thread.draft ?? "");
    setMode(modeCache.current[thread.id] || thread.mode || "execute");
    hydrateSnapshot(snapshots.current[thread.codex_thread_id || thread.id] || {});
    setSessionsOpen(false);
    setMention(null);
    setError("");
    setLoading(true);
    try { await read(thread); } catch (e) { if (selectedRef.current?.id === thread.id) setError(errorText(e)); }
    finally { if (selectedRef.current?.id === thread.id) setLoading(false); }
  }
  function newSession() {
    const oldId = selectedRef.current?.id;
    if (oldId && draftTimers.current[oldId]) void saveDraft(oldId);
    ++readGeneration.current;
    selectedRef.current = null;
    setSelected(null);
    callbacks.current.onThreadChange?.(null);
    try { localStorage.removeItem(`smaartex:session:${id}`); } catch {}
    setMessages([]);
    setPrompt(drafts.current.new || "");
    setMode("discuss");
    setLoading(false);
    setMention(null);
    hydrateSnapshot({});
  }
  useEffect(() => {
    let disposed = false;
    try { drafts.current.new = sessionStorage.getItem(`smaartex:new-draft:${id}`) || ""; setPrompt(drafts.current.new); } catch {}
    void list().then((items) => {
      if (disposed || selectedRef.current) return;
      let saved: string | null = null;
      try { saved = localStorage.getItem(`smaartex:session:${id}`); } catch {}
      const previous = items.find((t) => t.id === saved);
      if (previous) void choose(previous);
    });
    void refreshPolicy();
    return () => { disposed = true; for (const threadId of Object.keys(draftTimers.current)) void saveDraft(threadId); };
  }, [base]);
  const refreshModels = useCallback(async () => {
    try {
      const data = await api(`${base}/codex/models`);
      const catalog = data.models || [];
      if (catalogIdentity.current && catalogIdentity.current !== data.catalogIdentity) { setModel(""); setEffort(""); }
      catalogIdentity.current = data.catalogIdentity;
      setModels(catalog); setCatalogInfo(data);
      setModel((old) => old || (catalog.find((x: any) => x.isDefault) || catalog[0])?.model || "");
    } catch (e) { setCatalogInfo((old: any) => ({ ...old, stale: true })); setError(errorText(e)); }
  }, [base]);
  useEffect(() => { setModels([]); setModel(""); setCatalogInfo(null); setEffort(""); }, [base]);
  useEffect(() => {
    if (!running) { markBusy(false); return; }
    void refreshModels();
    const timer = setInterval(() => void refreshModels(), 15 * 60 * 1000);
    return () => clearInterval(timer);
  }, [running, refreshModels, markBusy]);
  useEffect(() => { setEffort(activeModel?.defaultReasoningEffort || ""); }, [model, activeModel?.defaultReasoningEffort]);

  useEffect(() => {
    if (!running) { setConnected(false); return; }
    let disposed = false;
    let socket: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    function connect() {
      socket = new WebSocket(socketUrl(`/ws/workspaces/${id}/codex`));
      socket.onopen = () => {
        if (disposed) return;
        attempts = 0;
        setConnected(true);
        void refreshModels();
      };
      socket.onclose = (event) => {
        if (disposed) return;
        setConnected(false);
        if (event.code !== 1008) timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
      };
      socket.onmessage = (message) => {
        if (disposed) return;
        let event: any;
        try { event = JSON.parse(message.data); } catch { return; }
        const sequence = event.sequence || event.seq;
        const p = event.params || {};
        if (event.method === "runtime/connected") {
          if (p.epoch !== epoch.current) { epoch.current = p.epoch; seq.current = 0; }
          seq.current = sequence || 0;
          markBusy(!!p.busy);
          snapshots.current = p.threads || {};
          for (const [threadId, snapshot] of Object.entries(snapshots.current)) snapshot.contextUsage = updateContextUsage(threadId, snapshot.contextUsage);
          setActiveThreads(Object.entries(snapshots.current).filter(([, state]) => state.activeTurn).map(([key]) => key));
          const current = selectedRef.current;
          if (current) {
            const snapshot = snapshots.current[current.codex_thread_id || current.id];
            if (snapshot) hydrateSnapshot(snapshot);
            void read(current).catch((e) => setError(errorText(e)));
          }
          return;
        }
        if (sequence && sequence <= seq.current) return;
        if (sequence) seq.current = sequence;
        if (event.method === "runtime/contextUsageUpdated") {
          if (typeof p.threadId === "string") {
            const usage = updateContextUsage(p.threadId, p.contextUsage);
            snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], contextUsage: usage };
          }
          return;
        }
        if (event.method === "runtime/activity") { markBusy(!!p.busy); return; }
        if (event.method === "turn/started") {
          markBusy(true);
          setActiveThreads((old) => Array.from(new Set([...old, p.threadId])));
          snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], activeTurn: p.turn?.id || p.turnId };
        }
        if (event.method === "turn/completed") {
          setActiveThreads((old) => old.filter((key) => key !== p.threadId));
          snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], activeTurn: null, pendingQuestions: [] };
          if (typeof p.busy === "boolean") markBusy(p.busy);
          callbacks.current.onFilesChanged();
          void list();
        }
        if (event.method === "turn/plan/updated") snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], plan: p.plan || [], plan_explanation: p.explanation || "" };
        if (event.method === "runtime/requestUserInput") snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], pendingQuestions: [p] };
        const current = selectedRef.current;
        if (!eventBelongsToThread(p, current)) return;
        const childEvent = !!p.rootThreadId && p.rootThreadId !== p.threadId;
        // Child activity is represented by the native subagent card; its turns
        // must never replace the parent's active turn, plan, or final answer.
        if (childEvent && event.method !== "runtime/requestUserInput") return;
        ++revision.current;
        if (event.method === "runtime/requestUserInput") {
          setQuestion(p); setAnswers(answerCache.current[p.requestId] || {}); setCustomAnswers({});
        }
        if (event.method === "item/agentMessage/delta") {
          setMessages((old) => {
            const existing = old.find((m) => m.id === p.itemId);
            return upsertMessage(old, { id: p.itemId, role: "assistant", kind: "agentMessage", ...existing, text: (existing?.text || "") + (p.delta || "") });
          });
        }
        if (event.method === "item/commandExecution/outputDelta") {
          setMessages((old) => old.map((m) => m.id === p.itemId ? { ...m, text: m.text + (p.delta || "") } : m));
        }
        if (event.method === "item/started" || event.method === "item/completed") {
          if (p.item && itemText(p.item)) setMessages((old) => upsertMessage(old, messageFromItem(p.item)));
          const plan = p.item?.type === "agentMessage" ? proposedPlan(itemText(p.item)) : p.item?.type === "plan" ? itemText(p.item) : null;
          if (plan) { setLastPlan(plan); snapshots.current[p.threadId] = { ...snapshots.current[p.threadId], last_plan: plan }; }
        }
        if (event.method === "turn/plan/updated") { setSteps(p.plan || []); setPlanExplanation(p.explanation || ""); }
        if (event.method === "turn/started") { setTurn(p.turn?.id || p.turnId); setTurnState("inProgress"); setSteps([]); setPlanExplanation(""); }
        if (event.method === "turn/completed") {
          if (p.turn?.id) completedTurns.current.add(p.turn.id);
          setQuestion(null); setTurn(null); setTurnState(p.turn?.status || "completed");
          if (p.turn?.error) setError(p.turn.error.message || "Codex завершил запрос с ошибкой");
          if (current) void read(current).catch(() => {});
        }
        if (event.method === "error") setError(p.error?.message || p.message || "Ошибка Codex");
      };
    }
    connect();
    return () => { disposed = true; clearTimeout(timer); socket?.close(); setConnected(false); };
  }, [id, running, read, list, refreshModels, hydrateSnapshot, markBusy, updateContextUsage]);
  useEffect(() => { bottom.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [messages, turn]);
  useEffect(() => {
    if (!reviewMessage || consumedReviews.current.has(reviewMessage.id)) return;
    consumedReviews.current.add(reviewMessage.id);
    updatePrompt([drafts.current[selectedRef.current?.id || "new"] || prompt, reviewMessage.text].filter(Boolean).join("\n\n"));
    callbacks.current.onReviewMessageConsumed?.();
    textarea.current?.focus();
  }, [reviewMessage, updatePrompt]);
  useEffect(() => {
    if (!mention || !running) { setMentionEntries([]); return; }
    let disposed = false;
    const slash = mention.query.lastIndexOf("/");
    const directory = slash < 0 ? "" : mention.query.slice(0, slash);
    const prefix = mention.query.slice(slash + 1).toLocaleLowerCase();
    setMentionError("");
    void api(`${base}/files?path=${encodeURIComponent(directory)}`).then((data) => {
      if (disposed) return;
      setMentionEntries((data.entries || []).filter((entry: any) => entry.name.toLocaleLowerCase().includes(prefix)).map((entry: any) => ({ ...entry, path: entry.path || [directory, entry.name].filter(Boolean).join("/") })).slice(0, 40));
    }).catch((e) => { if (!disposed) { setMentionEntries([]); setMentionError(errorText(e)); } });
    return () => { disposed = true; };
  }, [mention?.query, running, base]);

  async function create(nextMode: ChatMode, text: string) {
    const response = await post(`${base}/codex/threads`, { title: text.trim().slice(0, 70) || "Новая сессия", mode: nextMode, ...(model ? { model } : {}) });
    const thread: ChatThread = { ...response.thread, mode: nextMode };
    setThreads((old) => [thread, ...old]);
    selectedRef.current = thread; setSelected(thread);
    setContextUsage(contextCache.current[thread.codex_thread_id || thread.id] || null);
    callbacks.current.onThreadChange?.(thread.id);
    drafts.current[thread.id] = text;
    modeCache.current[thread.id] = nextMode;
    try { localStorage.setItem(`smaartex:session:${id}`, thread.id); } catch {}
    return thread;
  }
  async function send(explicitText?: string, explicitMode?: ChatMode) {
    const text = (explicitText ?? prompt).trim();
    const originalDraft = prompt;
    const nextMode = explicitMode || mode;
    if (!text || sending.current || loading || turn || workspaceBusyRef.current || !running || !connected) return;
    if (unavailable || !activeModel) { setError("Выберите доступную модель перед отправкой задачи."); return; }
    sending.current = true; setBusy(true); setError("");
    let threadId = selectedRef.current?.id;
    let optimisticId: string | undefined;
    try {
      const currentPolicy = await api(`${base}/policy`);
      setPolicy(currentPolicy);
      if (!currentPolicy.approved && currentPolicy.files?.length) { setReview(true); throw new Error("Сначала проверьте локальные инструкции проекта."); }
      const thread = selectedRef.current || await create(nextMode, prompt);
      threadId = thread.id;
      clearTimeout(draftTimers.current[thread.id]);
      delete draftTimers.current[thread.id];
      await (patchQueues.current[thread.id] || Promise.resolve()).catch(() => {});
      const fingerprint = JSON.stringify([thread.id, text, nextMode, model, effort]);
      if (retryRequest.current?.fingerprint !== fingerprint) retryRequest.current = { fingerprint, requestId: crypto.randomUUID() };
      const requestId = retryRequest.current.requestId;
      optimisticId = requestId;
      setMessages((old) => upsertMessage(old, { id: requestId, role: "user", text, optimistic: true }));
      const response = await post(`${base}/codex/threads/${thread.id}/turn`, { text, mode: nextMode, requestId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      if (response.codex_thread_id && response.codex_thread_id !== thread.codex_thread_id) {
        thread.codex_thread_id = response.codex_thread_id;
        setThreads((old) => old.map((item) => item.id === thread.id ? { ...item, codex_thread_id: response.codex_thread_id } : item));
        if (selectedRef.current?.id === thread.id) {
          selectedRef.current = { ...selectedRef.current, codex_thread_id: response.codex_thread_id };
          setSelected(selectedRef.current);
          setContextUsage(contextCache.current[response.codex_thread_id] || null);
          void read(selectedRef.current).catch(() => {});
        }
      }
      retryRequest.current = null;
      const latestDraft = drafts.current[thread.id] ?? originalDraft;
      drafts.current[thread.id] = !explicitText && latestDraft === originalDraft ? "" : latestDraft;
      drafts.current.new = "";
      try { sessionStorage.removeItem(`smaartex:new-draft:${id}`); } catch {}
      modeCache.current[thread.id] = nextMode;
      void patch(thread.id, { draft: drafts.current[thread.id], mode: nextMode });
      const responseTurn = response.turn?.id || response.turnId || null;
      if (responseTurn && !completedTurns.current.has(responseTurn)) markBusy(true);
      if (selectedRef.current?.id !== thread.id) return;
      setMode(nextMode); setPrompt(drafts.current[thread.id]); setMention(null);
      if (!responseTurn || !completedTurns.current.has(responseTurn)) {
        setTurn(responseTurn);
        setTurnState(response.turn?.status || "inProgress");
      }
    } catch (e) {
      if (!threadId || selectedRef.current?.id === threadId) {
        setError(errorText(e));
        if (optimisticId) setMessages((old) => old.filter((m) => !(m.optimistic && m.id === optimisticId)));
      }
    }
    finally { sending.current = false; setBusy(false); }
  }
  async function changeMode(nextMode: ChatMode) {
    setMode(nextMode);
    const thread = selectedRef.current;
    if (thread) { modeCache.current[thread.id] = nextMode; void patch(thread.id, { mode: nextMode }); }
  }
  async function interrupt() {
    const thread = selectedRef.current;
    if (!thread || !turn) return;
    try {
      await post(`${base}/codex/threads/${thread.id}/interrupt`, { turnId: turn });
      if (selectedRef.current?.id === thread.id) setTurnState("interrupting");
    } catch (e) { setError(errorText(e)); }
  }
  async function archive(thread: ChatThread) {
    if (!confirm("Архивировать эту сессию? История останется на сервере.")) return;
    try {
      if (draftTimers.current[thread.id]) await saveDraft(thread.id);
      await api(`${base}/codex/threads/${thread.id}`, { method: "DELETE" });
      delete contextCache.current[thread.codex_thread_id || thread.id];
      delete snapshots.current[thread.codex_thread_id || thread.id];
      if (selectedRef.current?.id === thread.id) newSession();
      await list();
    } catch (e) { setError(errorText(e)); }
  }
  async function rename(event: React.FormEvent) {
    event.preventDefault();
    if (!renaming || !title.trim()) return;
    try {
      await patch(renaming.id, { title: title.trim() });
      if (selectedRef.current?.id === renaming.id) { selectedRef.current = { ...selectedRef.current, title: title.trim() }; setSelected(selectedRef.current); }
      setRenaming(null); await list();
    } catch {}
  }
  async function inspect(path: string) {
    try { const data = await api(`${base}/files?type=read&path=${encodeURIComponent(path)}`); setReviewContents((old) => ({ ...old, [path]: data.content })); }
    catch (e) { setError(errorText(e)); }
  }
  function answer(questionId: string, value: string) {
    setAnswers((old) => {
      const next = { ...old, [questionId]: value };
      if (question) answerCache.current[question.requestId] = next;
      return next;
    });
  }
  async function answerQuestion() {
    const thread = selectedRef.current;
    const pending = question;
    if (!pending || !thread || busy || answering.current) return;
    answering.current = true;
    setBusy(true);
    try {
      const result = Object.fromEntries((pending.questions || []).map((q: any) => [q.id, { answers: [answers[q.id] || ""] }]));
      await post(`${base}/codex/respond`, { threadId: thread.id, requestId: pending.requestId, answers: result });
      delete answerCache.current[pending.requestId];
      const snapshotKey = thread.codex_thread_id || thread.id;
      snapshots.current[snapshotKey] = { ...snapshots.current[snapshotKey], pendingQuestions: snapshots.current[snapshotKey]?.pendingQuestions?.filter((item) => item.requestId !== pending.requestId) || [] };
      if (selectedRef.current?.id === thread.id) {
        setQuestion((old: any) => old?.requestId === pending.requestId ? null : old);
        void read(thread).catch(() => {});
      }
    } catch (e) { setError(errorText(e)); }
    finally { answering.current = false; setBusy(false); }
  }
  async function approve() {
    setBusy(true);
    try { await post(`${base}/policy`, { digest: policy.digest }); await refreshPolicy(); setReview(false); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  function pickMention(entry: any) {
    if (!mention) return;
    const directory = entry.type === "directory" || entry.isDirectory;
    const ref = directory ? entry.path + "/" : /\s/.test(entry.path) ? JSON.stringify(entry.path) : entry.path;
    const cursor = textarea.current?.selectionStart || prompt.length;
    const value = prompt.slice(0, mention.start) + "@" + ref + (directory ? "" : " ") + prompt.slice(cursor);
    const nextCursor = mention.start + ref.length + (directory ? 1 : 2);
    updatePrompt(value);
    setMention(directory ? { start: mention.start, query: ref } : null);
    requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(nextCursor, nextCursor); });
  }
  const policyFiles = (policy?.files || []).map((file: any) => typeof file === "string" ? file : file.path || file.name);
  const disabledSend = busy || loading || !prompt.trim() || !running || !connected || unavailable || !activeModel || workspaceBusy;
  const sessionList = <div className="session-navigation">
    <div className="pane-header"><span>СЕССИИ</span><button className="icon-button" title="Новая сессия" disabled={busy} onClick={newSession}><Plus size={17} /></button></div>
    <label className="session-search"><Search size={14} /><input aria-label="Поиск сессий" placeholder="Найти сессию" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
    <div className="thread-list">
      {threads.filter((t) => (t.title || "Сессия Codex").toLocaleLowerCase().includes(search.toLocaleLowerCase())).map((thread) => <div key={thread.id} className={`thread-row ${selected?.id === thread.id ? "active" : ""}`}>
        <button title={thread.title} onClick={() => void choose(thread)} disabled={busy}>
          {activeThreads.includes(thread.codex_thread_id || thread.id) ? <LoaderCircle size={13} className="spin" /> : <MessageSquare size={13} />}<span>{thread.title || "Сессия Codex"}</span>
        </button>
        <button className="icon-button" title="Переименовать сессию" onClick={() => { setRenaming(thread); setTitle(thread.title || ""); }}><Pencil size={13} /></button>
        <button className="icon-button" title="Архивировать сессию" disabled={activeThreads.includes(thread.codex_thread_id || thread.id) || busy} onClick={() => void archive(thread)}><Archive size={13} /></button>
      </div>)}
      {!threads.length && <p className="muted small session-empty">Начните разговор, чтобы создать сессию.</p>}
    </div>
  </div>;
  const stepsList = <div className="agent-steps">
    {planExplanation && <p className="muted small">{planExplanation}</p>}
    {steps.length ? <ol>{steps.map((step, index) => <li className={`agent-step ${step.status}`} key={`${index}-${step.step}`}>
      {step.status === "completed" ? <CheckCircle2 size={16} /> : step.status === "inProgress" ? <LoaderCircle size={16} className="spin" /> : <span className="step-number">{index + 1}</span>}
      <span>{step.step}</span><span className="sr-only">{step.status === "completed" ? "Завершён" : step.status === "inProgress" ? "Выполняется" : "Ожидает"}</span>
    </li>)}</ol> : <div className="panel-empty"><ListChecks size={24} /><p>Здесь появятся шаги, когда агент составит план работы.</p></div>}
  </div>;

  return <div className="codex-panel">
    <div className="pane-header codex-heading"><div><span className="codex-symbol">✳</span><b>{selected?.title || "Новая сессия"}</b><span title={connected ? "Подключено" : "Нет соединения"} className={connected ? "tiny-dot green" : "tiny-dot"} /></div>
      {!sidebarTarget && <button className="icon-button" title="Сессии" onClick={() => setSessionsOpen(!sessionsOpen)}><MessageSquare size={17} /></button>}
    </div>
    {sidebarTarget ? createPortal(sessionList, sidebarTarget) : sessionsOpen ? sessionList : null}
    {stepsTarget && createPortal(stepsList, stepsTarget)}
    <div className="privacy-label"><ShieldCheck size={13} />Только контекст этого проекта<button title="Проверить инструкции проекта" onClick={() => { void refreshPolicy(); setReview(true); }}>Настройки</button></div>
    {policyFiles.length > 0 && !policy?.approved && <button className="policy-banner" onClick={() => setReview(true)}><AlertCircle size={16} />Проверьте инструкции проекта перед запуском</button>}
    <ErrorBanner message={error} onClose={() => setError("")} />
    <div className="chat-messages" aria-live="polite">
      {loading ? <div className="panel-empty"><Busy /><p>Загружаем историю…</p></div> : !messages.length ? <div className="codex-empty"><span className="codex-orb">✳</span><h3>Что создадим?</h3><p>Обсудите идею, составьте план и поручите Codex работу над проектом.</p><div className="prompt-hints">{["Изучи проект и предложи следующий шаг", "Помоги спланировать новую функцию", "Найди причину ошибки"].map((text) => <button key={text} onClick={() => updatePrompt(text)}>{text}<ArrowUp size={13} /></button>)}</div></div> : messages.map((message) => <div key={message.id} className={`chat-message ${message.role}`}>
        {message.role === "tool" ? <ToolCard message={message} /> : <><div className="message-role">{message.role === "user" ? "Вы" : "✳ Codex"}</div><div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text.replace(/<\/?proposed_plan>/g, "")}</ReactMarkdown></div></>}
      </div>)}
      {turn && <div className="turn-progress"><LoaderCircle size={14} className="spin" />{turnState === "interrupting" ? "Останавливаем…" : "Codex работает…"}</div>}
      {!turn && turnState && <div className={`turn-result ${turnState === "failed" ? "danger-text" : ""}`}>{turnState === "completed" ? "Ответ завершён" : turnState === "interrupted" ? "Остановлено" : turnState === "failed" ? "Запрос завершился с ошибкой" : turnState}</div>}
      {!loading && lastPlan && <section className="proposed-plan-card"><div className="proposed-plan-heading"><ListChecks size={18} /><b>План реализации</b></div><details><summary>Открыть план</summary><div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{lastPlan}</ReactMarkdown></div></details><button className="button primary small-button" disabled={!!turn || workspaceBusy || busy || loading || !connected || !running || unavailable || !activeModel} onClick={() => void send(`Выполни следующий согласованный план:\n\n${lastPlan}`, "execute")}>Выполнить план</button></section>}
      {!stepsTarget && steps.length > 0 && <details className="inline-steps"><summary>Шаги работы</summary>{stepsList}</details>}
      <div ref={bottom} />
    </div>
    {question && <div className="question-panel"><b>Codex уточняет</b>{(question.questions || []).map((q: any) => <label key={q.id}>{q.question || q.header}
      {q.options?.length ? <><select value={customAnswers[q.id] ? "__custom" : answers[q.id] || ""} onChange={(e) => { const custom = e.target.value === "__custom"; setCustomAnswers((old) => ({ ...old, [q.id]: custom })); answer(q.id, custom ? "" : e.target.value); }}><option value="">Выберите ответ</option>{q.options.map((option: any) => <option key={option.label} value={option.label}>{option.label}{option.description ? " — " + option.description : ""}</option>)}<option value="__custom">Свой ответ</option></select>{customAnswers[q.id] && <input aria-label="Свой ответ" value={answers[q.id] || ""} onChange={(e) => answer(q.id, e.target.value)} />}</> : <input value={answers[q.id] || ""} onChange={(e) => answer(q.id, e.target.value)} />}
    </label>)}<button className="button primary small-button" disabled={busy || (question.questions || []).some((q: any) => !answers[q.id]?.trim())} onClick={() => void answerQuestion()}>Отправить ответ</button></div>}
    {workspaceBusy && !turn && <div className="workspace-busy-note"><LoaderCircle size={13} className="spin" />В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.</div>}
    <div className="composer">
      <div className="chat-mode-picker" aria-label="Режим работы">{modes.map((choice) => <button key={choice.id} title={choice.hint} aria-pressed={mode === choice.id} disabled={busy} className={mode === choice.id ? "active" : ""} onClick={() => void changeMode(choice.id)}>{choice.label}</button>)}</div>
      <div className="mode-hint">{modes.find((choice) => choice.id === mode)?.hint}{turn ? " · Для следующего сообщения" : ""}</div>
      {mention && <div className="mention-picker" role="listbox" aria-label="Файлы проекта"><div className="mention-heading"><span>Файлы проекта · @{mention.query}</span><button className="icon-button" aria-label="Закрыть выбор файла" onClick={() => setMention(null)}><X size={12} /></button></div>{mentionError ? <p className="danger-text small">{mentionError}</p> : !mentionEntries.length ? <p className="muted small">Нет подходящих файлов</p> : mentionEntries.map((entry) => <button role="option" aria-selected={false} key={entry.path} onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(entry)}>{entry.type === "directory" || entry.isDirectory ? <Folder size={14} /> : <File size={14} />}<span>{entry.path}</span></button>)}</div>}
      <textarea ref={textarea} aria-label="Задача для Codex" value={prompt} onChange={(e) => { updatePrompt(e.target.value); setMention(mentionAt(e.target.value, e.target.selectionStart)); }} onClick={(e) => setMention(mentionAt(e.currentTarget.value, e.currentTarget.selectionStart))} placeholder={running ? "Опишите задачу, @ — добавить файл…" : "Запустите рабочую среду"} disabled={!running || loading || busy} onKeyDown={(e) => { if (e.key === "Escape") setMention(null); if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (mention && mentionEntries.length) pickMention(mentionEntries[0]); else void send(); } }} />
      <div className="composer-bottom"><select title="Модель" aria-label="Модель Codex" value={model} onChange={(e) => setModel(e.target.value)} disabled={busy || models.length === 0}>{unavailable && <option value={model}>{model} — недоступна, выберите замену</option>}{models.length === 0 ? <option value="">Модель: авто</option> : models.map((m) => <option key={m.id || m.model} value={m.model || m.id}>{m.displayName || m.display_name || m.id || m.model}</option>)}</select>
        {efforts.length > 0 && <select aria-label="Уровень рассуждения" value={effort} onChange={(e) => setEffort(e.target.value)} disabled={busy}>{efforts.map((e: any) => <option key={e.reasoningEffort} value={e.reasoningEffort}>{e.reasoningEffort}</option>)}</select>}
        {selected && <ContextUsageIndicator key={selected.codex_thread_id || selected.id} usage={contextUsage} connected={connected} />}
        {turn ? <button aria-label="Остановить Codex" className="send-button stop" onClick={() => void interrupt()}><Square size={14} /></button> : <button aria-label="Отправить задачу" className="send-button" disabled={disabledSend} onClick={() => void send()}>{busy ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={18} />}</button>}
      </div>
    </div>
    <div className="composer-note">{catalogInfo?.codexVersion && `Codex ${catalogInfo.codexVersion} · `}{catalogInfo?.stale ? "Каталог временно устарел · " : ""}Enter — отправить · Shift + Enter — новая строка</div>
    {renaming && <Modal title="Переименовать сессию" onClose={() => setRenaming(null)}><form onSubmit={(e) => void rename(e)}><label>Название<input autoFocus maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} /></label><div className="modal-actions"><button className="button" type="button" onClick={() => setRenaming(null)}>Отмена</button><button className="button primary" disabled={!title.trim()}>Сохранить</button></div></form></Modal>}
    {review && <Modal title="Локальные инструкции проекта" onClose={() => setReview(false)}><p className="muted">Разрешение действует только для перечисленных файлов в этом проекте. Личные интеграции, MCP, hooks и память ChatGPT остаются запрещены. Локальные инструменты, субагенты и веб-поиск разрешены.</p>{policyFiles.length === 0 ? <p>Файлы инструкций не обнаружены.</p> : policyFiles.map((path: string) => <div className="review-file" key={path}><button className="text-button" onClick={() => void inspect(path)}>{path}<ChevronDown size={14} /></button>{reviewContents[path] !== undefined && <pre>{reviewContents[path]}</pre>}</div>)}{policy?.forbidden && <ErrorBanner message="Обнаружены запрещённые настройки, навыки или hooks. Проверьте их и перенесите за пределы проекта перед запуском Codex. Одобрить их нельзя." />}{policy?.reason && <ErrorBanner message={policy.reason} />}<div className="modal-actions"><button className="button" onClick={() => setReview(false)}>Закрыть</button>{policyFiles.length > 0 && !policy?.approved && policy?.canApprove !== false && <button className="button primary" disabled={busy} onClick={() => void approve()}>{busy ? <Busy /> : "Проверено. Разрешить локальные инструкции"}</button>}</div></Modal>}
  </div>;
}

function ToolCard({ message }: { message: ChatMessage }) {
  const isCommand = message.kind === "commandExecution" || message.kind === "codeMode";
  const isFile = message.kind === "fileChange";
  const isAgent = message.kind === "subAgentActivity" || message.kind?.startsWith("collabAgent");
  const label = isCommand ? "Команда" : isFile ? "Изменения файлов" : isAgent ? "Субагент" : message.kind === "reasoning" ? "Рассуждение" : "Инструмент";
  const completed = message.status === "completed";
  const failed = message.status === "failed" || (typeof message.detail?.exitCode === "number" && message.detail.exitCode !== 0);
  return <details className={`tool-event tool-card ${failed ? "failed" : ""}`}><summary>
    {completed && !failed ? <CheckCircle2 size={14} /> : failed ? <AlertCircle size={14} /> : isCommand ? <Terminal size={14} /> : isFile ? <FileCode2 size={14} /> : isAgent ? <Users size={14} /> : <span className="tool-icon">⌘</span>}
    <span><b>{label}</b> · {message.text.split("\n")[0]?.slice(0, 120)}</span>{typeof message.detail?.exitCode === "number" && <small>Код {message.detail.exitCode}</small>}
  </summary><pre>{message.text}</pre>{isFile && message.detail?.changes?.map((change: any) => change.diff ? <div key={change.path}><b>{change.path}</b><pre>{change.diff}</pre></div> : null)}</details>;
}
