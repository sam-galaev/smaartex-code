"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Plus, Square, MessageSquare, Archive, Pencil, Search, ShieldCheck, ChevronDown, CheckCircle2, LoaderCircle, AlertCircle, Terminal, FileCode2, Users, ListChecks, Folder, File, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, post, errorText, passiveReadHeaders, socketUrl, Thread } from "@/lib/api";
import { ChatMessage, PlanStep, itemText, messageFromItem, threadHistory, upsertMessage, mergeHistory, eventBelongsToThread, proposedPlan, mentionAt } from "@/lib/chat-state";
import { Modal, ErrorBanner, Busy } from "./ui";
import ContextUsageIndicator from "./context-usage";
import { latestContextUsage, type ContextUsage } from "../../../packages/shared/context-usage";

type ChatThread = Thread & { planning?: boolean; archived?: boolean; draft?: string; last_plan?: string | null; plan?: PlanStep[]; activeTurn?: string | null; pendingQuestions?: any[] };
type ChatArchive = { id: string; title: string; transfer_request_id?: string; transfer_status?: string; new_thread_id?: string; policy_version: number };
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
export default function CodexPanel({ id, running, onFilesChanged, sidebarTarget, stepsTarget, onBusyChange, onThreadChange, reviewMessage, onReviewMessageConsumed }: Props) {
  const base = `/api/workspaces/${id}`;
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [archives, setArchives] = useState<ChatArchive[]>([]);
  const [archiveTransfers, setArchiveTransfers] = useState<Record<string, {requestId:string;status:string;error?:string}>>({});
  const transferScope = useRef<AbortController | null>(null);
  const watchedTransfers = useRef(new Set<string>());
  const [selected, setSelected] = useState<ChatThread | null>(null);
  const selectedRef = useRef<ChatThread | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [planning, setPlanning] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const answering = useRef(false);
  const [loading, setLoading] = useState(false);
  const [turn, setDisplayedTurn] = useState<string | null>(null);
  const activeTurnRef = useRef<string | null>(null);
  const setTurn = useCallback((id: string | null) => {
    activeTurnRef.current = id;
    setDisplayedTurn(id);
  }, []);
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
  const activityScope = useRef<{ id: string; running: boolean }>({ id, running });
  const activityGeneration = useRef(0);
  const appliedActivityScope = useRef<{ id: string; running: boolean } | null>(null);
  useLayoutEffect(() => {
    if (activityScope.current.id !== id || activityScope.current.running !== running) {
      activityScope.current = { id, running };
      ++activityGeneration.current;
      ++readGeneration.current;
    }
  }, [id, running]);
  const revision = useRef(0);
  const readGeneration = useRef(0);
  const historyReads = useRef(new Map<string, { promise: Promise<void>; refreshAfter: boolean }>());
  const drafts = useRef<Record<string, string>>({});
  const planningPending = useRef<Record<string, boolean>>({});
  const planningSaved = useRef<Record<string, boolean>>({});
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
  const persistPlanning = useCallback((threadId:string,next:boolean,extra:Record<string,unknown>={})=>{
    const previous=planningSaved.current[threadId]??false;
    planningPending.current[threadId]=next;
    void patch(threadId,{...extra,planning:next}).then(()=>{planningSaved.current[threadId]=next;if(planningPending.current[threadId]===next)delete planningPending.current[threadId];}).catch(()=>{if(planningPending.current[threadId]===next){delete planningPending.current[threadId];const saved=planningSaved.current[threadId]??previous;if(selectedRef.current?.id===threadId){selectedRef.current.planning=saved;setSelected(selectedRef.current);setPlanning(saved);}}});
  },[patch]);
  const saveDraft = useCallback((threadId: string) => {
    clearTimeout(draftTimers.current[threadId]);
    delete draftTimers.current[threadId];
    return patch(threadId, { draft: drafts.current[threadId] || "" });
  }, [patch]);
  const updatePrompt = useCallback((text: string) => {
    if (selectedRef.current?.archived) return;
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
  const refreshPolicy = useCallback(async (passive = false) => {
    const generation = activityGeneration.current;
    try {
      const result = await api(`${base}/policy`, { headers: passive ? passiveReadHeaders : undefined });
      if (generation === activityGeneration.current && activityScope.current?.id === id) setPolicy(result);
    } catch (e) { if (generation === activityGeneration.current && activityScope.current?.id === id) setError(errorText(e)); }
  }, [base, id]);
  const list = useCallback(async () => {
    try {
      const [result, archived] = await Promise.all([api(`${base}/codex/threads`), api(`${base}/codex/archives`)]);
      if (activityScope.current?.id !== id) return [];
      setThreads(result.threads || []);
      setArchives(archived.archives || []);
      return (result.threads || []) as ChatThread[];
    } catch (e) { if (activityScope.current?.id === id) setError(errorText(e)); return []; }
  }, [base, id]);
  useEffect(() => {
    const scope = new AbortController();
    transferScope.current = scope;
    watchedTransfers.current = new Set();
    return () => { scope.abort(); transferScope.current = null; };
  }, [base]);
  const watchArchiveTransfer = useCallback(async (sourceId: string, requestId: string) => {
    const signal = transferScope.current?.signal;
    const watchKey = `${sourceId}:${requestId}`;
    if (!signal || watchedTransfers.current.has(watchKey)) return;
    const watching = watchedTransfers.current;
    watching.add(watchKey);
    try {
      for (let attempt = 0; attempt < 500 && !signal.aborted; attempt++) {
        const { transfer } = await api(`${base}/codex/archive-transfers/${requestId}`, { signal });
        if (signal.aborted) return;
        setArchiveTransfers(old => ({ ...old, [sourceId]: { requestId, status: transfer.status, error: transfer.error || undefined } }));
        if (transfer.status === "completed") {
          try { localStorage.removeItem(`smaartex:archive-transfer:${id}:${sourceId}`); } catch {}
          const refreshed = await api(`${base}/codex/threads`, { signal });
          if (signal.aborted) return;
          setThreads(refreshed.threads || []);
          const created = (refreshed.threads || []).find((item: ChatThread) => item.id === transfer.new_thread_id);
          if (created) void choose(created, true);
          const archiveList = await api(`${base}/codex/archives`, { signal });
          if (!signal.aborted) setArchives(archiveList.archives || []);
          return;
        }
        if (transfer.status === "failed") return;
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, 1500);
          signal.addEventListener("abort", finish, { once: true });
        });
      }
      if (!signal.aborted) setError("Подготовка архива ещё выполняется. Её статус сохранён в списке архивов.");
    } catch (e) { if (!signal.aborted) setError(errorText(e)); }
    finally { watching.delete(watchKey); }
  }, [base, id]);
  useEffect(() => {
    for (const archive of archives)
      if (["queued", "preparing"].includes(archive.transfer_status || "") && archive.transfer_request_id)
        void watchArchiveTransfer(archive.id, archive.transfer_request_id);
  }, [archives, watchArchiveTransfer]);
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
    setTurn(current?.archived ? null : data.activeTurn || null);
    setTurnState(current?.archived ? "" : data.activeTurn ? "inProgress" : "");
    const pending = current?.archived ? null : data.pendingQuestions?.[0] || null;
    setQuestion(pending);
    setAnswers(pending ? answerCache.current[pending.requestId] || {} : {});
    setCustomAnswers({});
  }, [updateContextUsage]);
  const read = useCallback((thread: ChatThread, forceRefresh = false, passive = true): Promise<void> => {
    const generation = readGeneration.current;
    const key = `${generation}:${thread.id}`;
    const existing = historyReads.current.get(key);
    if (existing) {
      if (forceRefresh) existing.refreshAfter = true;
      return existing.promise;
    }

    const state = { promise: Promise.resolve(), refreshAfter: false };
    const readOnce = async () => {
      const currentRevision = revision.current;
      const response = await api(`${base}/codex/threads/${thread.id}`, { headers: passive ? passiveReadHeaders : undefined });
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
      const savedPlanning=!!data.planning;
      planningSaved.current[thread.id]=savedPlanning;
      if(selectedRef.current&&!Object.hasOwn(planningPending.current,thread.id))selectedRef.current.planning=savedPlanning;
      setPlanning(planningPending.current[thread.id] ?? savedPlanning);
    };

    state.promise = (async () => {
      do {
        state.refreshAfter = false;
        try { await readOnce(); }
        catch (error) {
          if (!state.refreshAfter) throw error;
        }
      } while (state.refreshAfter && generation === readGeneration.current && selectedRef.current?.id === thread.id);
    })().finally(() => {
      if (historyReads.current.get(key) === state) historyReads.current.delete(key);
    });
    historyReads.current.set(key, state);
    return state.promise;
  }, [base, hydrateSnapshot, updateContextUsage]);

  async function choose(thread: ChatThread, passive = false) {
    const generation = ++readGeneration.current;
    const oldId = selectedRef.current?.id;
    if (oldId && draftTimers.current[oldId]) void saveDraft(oldId);
    selectedRef.current = thread;
    setSelected(thread);
    callbacks.current.onThreadChange?.(thread.id);
    try { localStorage.setItem(`smaartex:session:${id}`, thread.id); } catch {}
    setMessages([]);
    setPrompt(drafts.current[thread.id] ?? thread.draft ?? "");
    setPlanning(!!thread.planning);
    planningSaved.current[thread.id]=!!thread.planning;
    hydrateSnapshot(snapshots.current[thread.codex_thread_id || thread.id] || {});
    setSessionsOpen(false);
    setMention(null);
    setError("");
    setLoading(true);
    try { if (!passive || activityScope.current.running) await read(thread, false, passive); } catch (e) { if (generation === readGeneration.current && selectedRef.current?.id === thread.id) setError(errorText(e)); }
    finally { if (generation === readGeneration.current && selectedRef.current?.id === thread.id) setLoading(false); }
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
    setPlanning(false);
    setLoading(false);
    setMention(null);
    hydrateSnapshot({});
  }
  useEffect(() => {
    return () => { ++readGeneration.current; };
  }, []);
  useEffect(() => {
    let disposed = false;
    try { drafts.current.new = sessionStorage.getItem(`smaartex:new-draft:${id}`) || ""; setPrompt(drafts.current.new); } catch {}
    void list().then((items) => {
      if (disposed || selectedRef.current) return;
      let saved: string | null = null;
      try { saved = localStorage.getItem(`smaartex:session:${id}`); } catch {}
      const previous = items.find((t) => t.id === saved);
      if (previous) void choose(previous, true);
    });
    return () => { disposed = true; for (const threadId of Object.keys(draftTimers.current)) void saveDraft(threadId); };
  }, [base]);
  useEffect(() => {
    if (running) void refreshPolicy(true);
  }, [running, refreshPolicy]);

  useEffect(() => {
    const scopeChanged = appliedActivityScope.current?.id !== id || appliedActivityScope.current?.running !== running;
    if (scopeChanged) {
      appliedActivityScope.current = { id, running };
      markBusy(false);
      setLoading(false);
      setTurn(null);
      setTurnState("");
      setActiveThreads([]);
      setQuestion(null);
      setAnswers({});
      setCustomAnswers({});
      snapshots.current = {};
    }
    setConnected(false);
    if (!running) return;
    let disposed = false;
    const generation = activityGeneration.current;
    let socket: WebSocket;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    let reconnectOnReveal = false;
    const onVisibilityChange = () => {
      if (!document.hidden && reconnectOnReveal) connect();
    };
    function connect() {
      if (disposed) return;
      reconnectOnReveal = document.hidden;
      if (reconnectOnReveal) return;
      socket = new WebSocket(socketUrl(`/ws/workspaces/${id}/codex`));
      socket.onopen = () => {
        if (disposed) return;
        attempts = 0;
        setConnected(true);

      };
      socket.onclose = (event) => {
        if (disposed) return;
        setConnected(false);
        if (event.code !== 1008) timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
      };
      socket.onmessage = (message) => {
        if (disposed || generation !== activityGeneration.current || activityScope.current?.id !== id || !activityScope.current.running) return;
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
            const selection = readGeneration.current;
            void read(current).catch((e) => { if (selection === readGeneration.current && selectedRef.current?.id === current.id) setError(errorText(e)); });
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
        if(current?.archived&&event.method==='runtime/requestUserInput'){setQuestion(null);return;}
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
          if (current) {
            const selection = readGeneration.current;
            void read(current, true).catch((e) => { if (selection === readGeneration.current && selectedRef.current?.id === current.id) setError(errorText(e)); });
          }
        }
        if (event.method === "error") setError(p.error?.message || p.message || "Ошибка Codex");
      };
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    connect();
    return () => { disposed = true; document.removeEventListener("visibilitychange", onVisibilityChange); clearTimeout(timer); socket?.close(); setConnected(false); };
  }, [id, running, read, list, hydrateSnapshot, markBusy, updateContextUsage]);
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
    void api(`${base}/files?path=${encodeURIComponent(directory)}`, { headers: passiveReadHeaders }).then((data) => {
      if (disposed) return;
      setMentionEntries((data.entries || []).filter((entry: any) => entry.name.toLocaleLowerCase().includes(prefix)).map((entry: any) => ({ ...entry, path: entry.path || [directory, entry.name].filter(Boolean).join("/") })).slice(0, 40));
    }).catch((e) => { if (!disposed) { setMentionEntries([]); setMentionError(errorText(e)); } });
    return () => { disposed = true; };
  }, [mention?.query, running, base]);

  async function create(nextPlanning: boolean, text: string, generation: number): Promise<ChatThread | null> {
    const response = await post(`${base}/codex/threads`, { title: text.trim().slice(0, 70) || "Новая сессия", planning: nextPlanning });
    if (generation !== activityGeneration.current || activityScope.current?.id !== id || !activityScope.current.running) return null;
    const thread: ChatThread = { ...response.thread, planning: nextPlanning };
    setThreads((old) => [thread, ...old]);
    selectedRef.current = thread; setSelected(thread);
    setContextUsage(contextCache.current[thread.codex_thread_id || thread.id] || null);
    callbacks.current.onThreadChange?.(thread.id);
    drafts.current[thread.id] = text;
    planningSaved.current[thread.id]=nextPlanning;
    try { localStorage.setItem(`smaartex:session:${id}`, thread.id); } catch {}
    return thread;
  }
  async function send(explicitText?: string, planningOverride?: boolean) {
    const text = (explicitText ?? prompt).trim();
    const originalDraft = prompt;
    if(selectedRef.current?.archived)return;
    if (!explicitText && text === "/plan") { const next = !planning; setPlanning(next); const thread = selectedRef.current; if (thread) { thread.planning = next; persistPlanning(thread.id,next); } updatePrompt(""); return; }
    const nextPlanning = planningOverride ?? planning;
    if (!text || selectedRef.current?.archived || sending.current || loading || turn || workspaceBusyRef.current || !running || !connected) return;
    const requestGeneration = activityGeneration.current;
    sending.current = true; setBusy(true); setError("");
    let threadId = selectedRef.current?.id;
    let optimisticId: string | undefined;
    try {
      const currentPolicy = await api(`${base}/policy`);
      if (requestGeneration !== activityGeneration.current) return;
      setPolicy(currentPolicy);
      if (!currentPolicy.approved && currentPolicy.files?.length) { setReview(true); throw new Error("Сначала проверьте локальные инструкции проекта."); }
      const thread = selectedRef.current || await create(nextPlanning, prompt, requestGeneration);
      if (requestGeneration !== activityGeneration.current || !thread) return;
      threadId = thread.id;
      clearTimeout(draftTimers.current[thread.id]);
      delete draftTimers.current[thread.id];
      await (patchQueues.current[thread.id] || Promise.resolve()).catch(() => {});
      if (requestGeneration !== activityGeneration.current) return;
      const fingerprint = JSON.stringify([thread.id, text, nextPlanning]);
      if (retryRequest.current?.fingerprint !== fingerprint) retryRequest.current = { fingerprint, requestId: crypto.randomUUID() };
      const requestId = retryRequest.current.requestId;
      optimisticId = requestId;
      setMessages((old) => upsertMessage(old, { id: requestId, role: "user", text, optimistic: true }));
      const response = await post(`${base}/codex/threads/${thread.id}/turn`, { text, planning: nextPlanning, requestId });
      if (requestGeneration !== activityGeneration.current) return;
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
      thread.planning=nextPlanning;
      persistPlanning(thread.id,nextPlanning,{draft:drafts.current[thread.id]});
      const responseTurn = response.turn?.id || response.turnId || null;
      if (responseTurn && !completedTurns.current.has(responseTurn)) markBusy(true);
      if (selectedRef.current?.id !== thread.id) return;
      setPlanning(nextPlanning); setPrompt(drafts.current[thread.id]); setMention(null);
      if (!responseTurn || !completedTurns.current.has(responseTurn)) {
        setTurn(responseTurn);
        setTurnState(response.turn?.status || "inProgress");
      }
    } catch (e) {
      if (requestGeneration === activityGeneration.current && (!threadId || selectedRef.current?.id === threadId)) {
        setError(errorText(e));
        if (optimisticId) setMessages((old) => old.filter((m) => !(m.optimistic && m.id === optimisticId)));
      }
    }
    finally { sending.current = false; setBusy(false); }
  }
  async function changePlanning(next: boolean) {
    if (selectedRef.current?.archived) return;
    setPlanning(next);
    const thread = selectedRef.current;
    if (thread) { thread.planning = next; persistPlanning(thread.id,next); }
  }

  async function interrupt() {
    const thread = selectedRef.current;
    if (!thread || thread.archived || !turn) return;
    const requestGeneration = activityGeneration.current;
    const stillActive = () => requestGeneration === activityGeneration.current
      && selectedRef.current?.id === thread.id && activeTurnRef.current === turn;
    try {
      await post(`${base}/codex/threads/${thread.id}/interrupt`, { turnId: turn });
      if (stillActive()) setTurnState("interrupting");
    } catch (e) { if (stillActive()) setError(errorText(e)); }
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
  async function openArchive(item: ChatArchive) {
    const generation = ++readGeneration.current;
    const thread = { id: item.id, title: item.title, archived: true, planning: false } as ChatThread;
    selectedRef.current = thread; setSelected(thread); callbacks.current.onThreadChange?.(thread.id);
    try { localStorage.setItem(`smaartex:session:${id}`, thread.id); } catch {}
    setMessages([]); setPrompt(""); setContextUsage(null); setQuestion(null); setPlanning(false); setTurn(null); setTurnState(""); setMention(null); setMentionEntries([]); setReview(false); setSessionsOpen(false); setLoading(true); setError("");
    try { await read(thread, false, false); } catch (e) { if (generation === readGeneration.current && selectedRef.current?.id === thread.id) setError(errorText(e)); }
    finally { if (generation === readGeneration.current && selectedRef.current?.id === thread.id) setLoading(false); }
  }
  async function continueArchive(archive:ChatArchive){
    let requestId=archive.transfer_request_id;
    if(!requestId||archive.transfer_status==='completed'){
      try{requestId=localStorage.getItem(`smaartex:archive-transfer:${id}:${archive.id}`)||undefined;}catch{}
    }
    requestId=requestId&&archive.transfer_status!=='completed'?requestId:crypto.randomUUID();
    try{localStorage.setItem(`smaartex:archive-transfer:${id}:${archive.id}`,requestId);}catch{}
    setArchiveTransfers(old=>({...old,[archive.id]:{requestId:requestId!,status:'queued'}}));
    try{const result=await post(`${base}/codex/archives/${archive.id}/continue`,{requestId});requestId=result.transfer.request_id;try{localStorage.setItem(`smaartex:archive-transfer:${id}:${archive.id}`,requestId!);}catch{}await watchArchiveTransfer(archive.id,requestId!);}
    catch(e){setError(errorText(e));}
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
    if (!pending || !thread || thread.archived || busy || answering.current) return;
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
  const disabledSend = !!selected?.archived || busy || loading || !prompt.trim() || !running || !connected || workspaceBusy;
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
    {archives.length>0&&<><div className="pane-header archive-heading"><span>АРХИВ</span></div><div className="thread-list archive-list">{archives.filter(item=>(item.title||'Архив').toLocaleLowerCase().includes(search.toLocaleLowerCase())).map(item=>{
      const state=archiveTransfers[item.id]||{requestId:item.transfer_request_id||'',status:item.transfer_status||''};
      const active=['queued','preparing'].includes(state.status);
      return <div className="thread-row archive-row" key={item.id}><button className="archive-title" title={item.title} onClick={()=>void openArchive(item)}><Archive size={13}/><span>{item.title||'Архивная сессия'}</span></button><button className="button small-button" disabled={active||busy||workspaceBusy||!running} onClick={()=>void continueArchive(item)}>{active?<><LoaderCircle size={12} className="spin"/>Подготавливаем…</>:state.status==='failed'?'Повторить':'Продолжить в новом чате'}</button>{state.error&&<span className="danger-text small">{state.error}</span>}</div>;
    })}</div></>}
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
      {loading ? <div className="panel-empty"><Busy /><p>Загружаем историю…</p></div> : !messages.length ? <div className="codex-empty"><span className="codex-orb">✳</span><h3>{selected?.archived?"Пустой архив":"Что создадим?"}</h3>{!selected?.archived&&<><p>Обсудите идею, составьте план и поручите Codex работу над проектом.</p><div className="prompt-hints">{["Изучи проект и предложи следующий шаг", "Помоги спланировать новую функцию", "Найди причину ошибки"].map((text) => <button key={text} onClick={() => updatePrompt(text)}>{text}<ArrowUp size={13} /></button>)}</div></>}</div> : messages.map((message) => <div key={message.id} className={`chat-message ${message.role}`}>
        {message.role === "tool" ? <ToolCard message={message} /> : <><div className="message-role">{message.role === "user" ? "Вы" : "✳ Codex"}</div><div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.text.replace(/<\/?proposed_plan>/g, "")}</ReactMarkdown></div></>}
      </div>)}
      {turn && <div className="turn-progress"><LoaderCircle size={14} className="spin" />{turnState === "interrupting" ? "Останавливаем…" : "Codex работает…"}</div>}
      {!turn && turnState && <div className={`turn-result ${turnState === "failed" ? "danger-text" : ""}`}>{turnState === "completed" ? "Ответ завершён" : turnState === "interrupted" ? "Остановлено" : turnState === "failed" ? "Запрос завершился с ошибкой" : turnState}</div>}
      {!loading && lastPlan && <section className="proposed-plan-card"><div className="proposed-plan-heading"><ListChecks size={18} /><b>План реализации</b></div><details><summary>Открыть план</summary><div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]}>{lastPlan}</ReactMarkdown></div></details><button className="button primary small-button" disabled={!!selected?.archived || !!turn || workspaceBusy || busy || loading || !connected || !running} onClick={() => void send(`Выполни следующий согласованный план:\n\n${lastPlan}`, false)}>Выполнить план</button></section>}
      {!stepsTarget && steps.length > 0 && <details className="inline-steps"><summary>Шаги работы</summary>{stepsList}</details>}
      <div ref={bottom} />
    </div>
    {question && <div className="question-panel"><b>Codex уточняет</b>{(question.questions || []).map((q: any) => <label key={q.id}>{q.question || q.header}
      {q.options?.length ? <><select value={customAnswers[q.id] ? "__custom" : answers[q.id] || ""} onChange={(e) => { const custom = e.target.value === "__custom"; setCustomAnswers((old) => ({ ...old, [q.id]: custom })); answer(q.id, custom ? "" : e.target.value); }}><option value="">Выберите ответ</option>{q.options.map((option: any) => <option key={option.label} value={option.label}>{option.label}{option.description ? " — " + option.description : ""}</option>)}<option value="__custom">Свой ответ</option></select>{customAnswers[q.id] && <input aria-label="Свой ответ" value={answers[q.id] || ""} onChange={(e) => answer(q.id, e.target.value)} />}</> : <input value={answers[q.id] || ""} onChange={(e) => answer(q.id, e.target.value)} />}
    </label>)}<button className="button primary small-button" disabled={busy || (question.questions || []).some((q: any) => !answers[q.id]?.trim())} onClick={() => void answerQuestion()}>Отправить ответ</button></div>}
    {workspaceBusy && !turn && <div className="workspace-busy-note"><LoaderCircle size={13} className="spin" />В проекте выполняется другая задача. Можно читать сессии и готовить сообщение.</div>}
    <div className="composer">
      {!selected?.archived&&<div className="chat-mode-picker"><button aria-pressed={planning} disabled={busy} className={planning ? "active" : ""} onClick={() => void changePlanning(!planning)}>Планирование</button><span className="mode-hint">{planning ? "Включено · /plan переключает состояние" : "Выключено · /plan переключает состояние"}{turn ? " · Для следующего сообщения" : ""}</span></div>}
      {mention && <div className="mention-picker" role="listbox" aria-label="Файлы проекта"><div className="mention-heading"><span>Файлы проекта · @{mention.query}</span><button className="icon-button" aria-label="Закрыть выбор файла" onClick={() => setMention(null)}><X size={12} /></button></div>{mentionError ? <p className="danger-text small">{mentionError}</p> : !mentionEntries.length ? <p className="muted small">Нет подходящих файлов</p> : mentionEntries.map((entry) => <button role="option" aria-selected={false} key={entry.path} onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(entry)}>{entry.type === "directory" || entry.isDirectory ? <Folder size={14} /> : <File size={14} />}<span>{entry.path}</span></button>)}</div>}
      <textarea ref={textarea} aria-label="Задача для Codex" value={prompt} onChange={(e) => { updatePrompt(e.target.value); setMention(mentionAt(e.target.value, e.target.selectionStart)); }} onClick={(e) => setMention(mentionAt(e.currentTarget.value, e.currentTarget.selectionStart))} placeholder={selected?.archived ? "Архив доступен только для чтения" : running ? "Опишите задачу, @ — добавить файл…" : "Запустите рабочую среду"} disabled={!!selected?.archived || !running || loading || busy} onKeyDown={(e) => { if (e.key === "Escape") setMention(null); if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (mention && mentionEntries.length) pickMention(mentionEntries[0]); else void send(); } }} />
      <div className="composer-bottom"><span className="model-label">{selected?.archived ? "Архив · только чтение" : "GPT-6 Astra · medium"}</span>
        {selected && <ContextUsageIndicator key={selected.codex_thread_id || selected.id} usage={contextUsage} connected={connected} />}
        {turn ? <button aria-label="Остановить Codex" className="send-button stop" onClick={() => void interrupt()}><Square size={14} /></button> : <button aria-label="Отправить задачу" className="send-button" disabled={disabledSend} onClick={() => void send()}>{busy ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={18} />}</button>}
      </div>
    </div>
    <div className="composer-note">Enter — отправить · Shift + Enter — новая строка</div>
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
