"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, GitBranch, GitCommitHorizontal, GitPullRequest, MessageSquarePlus, Minus, Plus, RefreshCw, Trash2 } from "lucide-react";
import { pollWhileVisible } from "@/lib/poll-while-visible";
import { api, errorText, passiveReadHeaders, post } from "@/lib/api";
import { Busy, ErrorBanner, Modal } from "./ui";

type ChangedFile = { path: string; oldPath?: string; status: string; staged: boolean; unstaged: boolean; untracked: boolean; additions: number | null; deletions: number | null; binary?: boolean; tooLarge?: boolean };
type ChangeSet = { isRepo: boolean; branch: string; head?: string; revision: string; files: ChangedFile[]; remotes?: { name: string; url: string }[]; remote?: string | null; busy?: boolean };
type FileDiff = { path: string; revision: string; diff: string; binary?: boolean; tooLarge?: boolean };
type ReviewDraft = { id: string; path: string; side: "old" | "new"; line: number; revision: string; text: string };
type DiffLine = { text: string; oldLine?: number; newLine?: number; kind: "hunk" | "add" | "remove" | "context" | "meta" };

function diffLines(diff: string): DiffLine[] {
  let oldLine = 0, newLine = 0, inHunk = false;
  return diff.split("\n").map((text) => {
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true; return { text, kind: "hunk" }; }
    if (text.startsWith("diff --git")) inHunk = false;
    if (!inHunk || text.startsWith("\\")) return { text, kind: "meta" };
    if (text.startsWith("+")) return { text, newLine: newLine++, kind: "add" };
    if (text.startsWith("-")) return { text, oldLine: oldLine++, kind: "remove" };
    if (text.startsWith(" ")) return { text, oldLine: oldLine++, newLine: newLine++, kind: "context" };
    return { text, kind: "meta" };
  });
}

export default function ChangesPanel({ active, id, running, agentBusy, refreshKey, threadId, onChanged, onReview, onOpenFile }: {
  active: boolean; id: string; running: boolean; agentBusy: boolean; refreshKey: number; threadId: string | null;
  onChanged: () => void; onReview: (text: string) => void; onOpenFile: (path: string) => void;
}) {
  const base = `/api/workspaces/${id}`;
  const [changes, setChanges] = useState<ChangeSet | null>(null);
  const [selected, setSelected] = useState("");
  const [scope, setScope] = useState<"all" | "staged" | "working">("all");
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [prUrl, setPrUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<ReviewDraft[]>([]);
  const [draftsReady, setDraftsReady] = useState(false);
  const [comment, setComment] = useState<{ line: number; side: "old" | "new"; revision: string; path: string } | null>(null);
  const [rebindId, setRebindId] = useState<string | null>(null);
  const [commentText, setCommentText] = useState("");
  const [dialog, setDialog] = useState<"branch" | "commit" | "push" | "pr" | "identity" | null>(null);
  const [value, setValue] = useState("");
  const [body, setBody] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [author, setAuthor] = useState({ name: "", email: "" });
  const threadRef = useRef(threadId);
  threadRef.current = threadId;
  const blocked = busy || agentBusy || changes?.busy || !running;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!running) return;
    try {
      const result = await api<ChangeSet>(`${base}/changes`, { signal, headers: signal ? passiveReadHeaders : undefined });
      if (signal?.aborted) return;
      setChanges(result);
      setSelected((old) => result.files.some((f) => f.path === old) ? old : result.files[0]?.path || "");
    } catch (e) { if (!signal?.aborted) setError(errorText(e)); }
  }, [base, running]);
  useEffect(() => {
    if (active && running) return pollWhileVisible(refresh, 8000);
  }, [active, running, refresh, refreshKey]);
  useEffect(() => {
    if (!active) return;
    if (!selected || !running) { setDiff(null); return; }
    let cancelled = false;
    setLoading(true); setDiff(null);
    void api<FileDiff>(`${base}/diff?path=${encodeURIComponent(selected)}&scope=${scope}`, { headers: passiveReadHeaders }).then((d) => { if (!cancelled) setDiff(d); }).catch((e) => { if (!cancelled) setError(errorText(e)); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [active, base, selected, scope, running, changes?.revision, refreshKey]);
  useEffect(() => {
    setDrafts([]); setDraftsReady(false); setComment(null); setRebindId(null);
  }, [base, threadId]);
  useEffect(() => {
    let cancelled = false;
    if (!threadId || !running) return;
    void api(`${base}/codex/threads/${threadId}`, { headers: passiveReadHeaders }).then((d) => {
      if (!cancelled) { setDrafts(d.thread?.review_drafts || d.review_drafts || []); setDraftsReady(true); }
    }).catch((e) => { if (!cancelled) setError(errorText(e)); });
    return () => { cancelled = true; };
  }, [base, threadId, running]);
  async function storeDrafts(next: ReviewDraft[]) {
    const selectedThread = threadId;
    if (!selectedThread || !draftsReady) return;
    setBusy(true);
    try {
      await api(`${base}/codex/threads/${selectedThread}`, { method: "PATCH", body: JSON.stringify({ reviewDrafts: next }) });
      if (threadRef.current === selectedThread) setDrafts(next);
    } catch (e) { setError(errorText(e)); throw e; } finally { setBusy(false); }
  }
  async function act(action: string, fields: Record<string, unknown> = {}) {
    setBusy(true); setError(""); setNotice(""); setPrUrl("");
    try {
      const result = await post(`${base}/git/action`, { action, ...fields, expectedRevision: changes?.revision });
      setNotice(result.url || result.message || result.output || (action === "commit" ? "Изменения сохранены в Git" : action === "push" ? "Изменения отправлены" : action === "pr" ? "Черновик PR создан" : "Готово"));
      if (action === "pr") { const match = String(result.output || result.url || "").match(/https:\/\/[^\s]+/); if (match) setPrUrl(match[0]); }
      setDialog(null); await refresh(); onChanged();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function sendReview() {
    const selectedThread = threadId;
    setBusy(true); setError("");
    try {
      const latest = await api<ChangeSet>(`${base}/changes`);
      setChanges(latest);
      if (threadRef.current !== selectedThread) return;
      if (drafts.some((d) => d.revision !== latest.revision)) throw new Error("Изменения обновились. Перепривяжите устаревшие замечания к строкам нового diff.");
      onReview("Исправь замечания к изменениям проекта:\n\n" + drafts.map((d, i) => `${i + 1}. ${d.path}:${d.line} (${d.side === "old" ? "до изменений" : "после изменений"}; версия ${d.revision})\n${d.text}`).join("\n\n"));
      setNotice("Замечания добавлены в сообщение. Проверьте его и отправьте агенту.");
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function showDialog(kind: NonNullable<typeof dialog>) { setValue(""); setBody(""); setBaseBranch(""); setDialog(kind); }
  async function showIdentity() {
    try { const d = await api(`${base}/git`); setAuthor({ name: d.authorName || d.name || "", email: d.authorEmail || d.email || "" }); showDialog("identity"); } catch (e) { setError(errorText(e)); }
  }
  const staged = changes?.files.filter((f) => f.staged) || [];
  const remotes = changes?.remotes?.map((r) => `${r.name}: ${r.url}`).join(" · ") || changes?.remote || "Удалённый репозиторий не настроен";
  const stale = drafts.some((d) => d.revision !== changes?.revision);
  return <div className="changes-panel">
    <div className="workbench-panel-toolbar"><GitBranch size={15} /><strong>{changes?.branch || "Git"}</strong><button className="icon-button" title="Обновить изменения" onClick={() => void refresh()} disabled={!running || busy}><RefreshCw size={14} /></button></div>
    <ErrorBanner message={error} onClose={() => setError("")} />
    {notice && <p className="workbench-notice" role="status"><Check size={13} />{prUrl ? <a href={prUrl} target="_blank" rel="noopener noreferrer">Открыть черновик PR <ArrowUpRight size={12} /></a> : notice}</p>}
    <p className="changes-scope">Изменения всего проекта относительно Git. Сессии работают с общими файлами.</p>
    {(agentBusy || changes?.busy) && <p className="workbench-hint">Git-действия доступны после завершения работы агента.</p>}
    {!running ? <div className="workbench-empty">Запустите среду для просмотра изменений.</div> : !changes ? <div className="workbench-empty"><Busy label="Загрузка изменений" /></div> : !changes.isRepo ? <div className="workbench-empty"><GitBranch size={28} /><p>История проекта ещё не создана.</p><button className="button primary small-button" disabled={blocked} onClick={() => void act("init")}>Создать Git-репозиторий</button></div> : <>
      <div className="changes-file-list">
        {changes.files.length === 0 && <p className="workbench-hint"><Check size={14} /> Рабочая папка без изменений</p>}
        {changes.files.map((f) => <div key={f.path} className={`change-file ${selected === f.path ? "active" : ""}`}>
          <button className="change-file-label" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} onClick={() => setSelected(f.path)}><span className="change-status">{f.untracked ? "A" : f.status}</span><span>{f.path}</span>{f.additions !== null && f.deletions !== null && <span className="diff-counts"><b>+{f.additions}</b><i>−{f.deletions}</i></span>}</button>
          {f.staged && <button className="icon-button" title={`Убрать ${f.path} из коммита`} aria-label={`Убрать ${f.path} из коммита`} disabled={blocked} onClick={() => void act("unstage", { paths: f.oldPath ? [f.oldPath, f.path] : [f.path] })}><Minus size={14} /></button>}
          {(f.unstaged || f.untracked) && <button className="icon-button" title={`Добавить ${f.path} в коммит`} aria-label={`Добавить ${f.path} в коммит`} disabled={blocked} onClick={() => void act("stage", { paths: f.oldPath ? [f.oldPath, f.path] : [f.path] })}><Plus size={14} /></button>}
          {f.staged && <span className="staged-mark" title="Добавлен в коммит"><Check size={12} /></span>}
        </div>)}
      </div>
      {rebindId && <p className="workbench-hint">Выберите значок замечания у новой строки. Текст будет сохранён.<button className="text-button" onClick={() => setRebindId(null)}>Отмена</button></p>}
      {selected && <div className="diff-section">
        <div className="diff-scope" aria-label="Версия изменений">{([{ id: "all", label: "Все" }, { id: "staged", label: "В коммите" }, { id: "working", label: "Рабочая папка" }] as const).map((item) => <button key={item.id} aria-pressed={scope === item.id} className={scope === item.id ? "active" : ""} onClick={() => setScope(item.id)}>{item.label}</button>)}</div>
        <div className="diff-title"><span title={selected}>{selected}</span><button className="text-button" onClick={() => onOpenFile(selected)}>Открыть файл<ArrowUpRight size={12} /></button></div>
        {loading ? <div className="workbench-empty"><Busy label="Загрузка diff" /></div> : diff?.binary || diff?.tooLarge ? <p className="workbench-hint">{diff.binary ? "Бинарный файл — построчное сравнение недоступно." : "Файл слишком большой для построчного сравнения. Откройте его в редакторе."}</p> : diff?.diff ? <div className="diff-lines" aria-label={`Изменения ${selected}`}>
          {diffLines(diff.diff).map((line, index) => <div className={`diff-line diff-${line.kind}`} key={index}>
            <span className="diff-line-number">{line.oldLine}</span><span className="diff-line-number">{line.newLine}</span><code>{line.text}</code>
            {(line.oldLine || line.newLine) && <button className="diff-comment-button" disabled={!threadId || !draftsReady || busy || scope !== "all"} title={scope !== "all" ? "Для замечаний выберите версию «Все»" : threadId ? "Замечание к строке" : "Выберите сессию для замечаний"} aria-label={`Замечание к строке ${line.newLine || line.oldLine}`} onClick={() => { setComment({ path: selected, revision: diff.revision, side: line.kind === "remove" ? "old" : "new", line: (line.kind === "remove" ? line.oldLine : line.newLine)! }); setCommentText(rebindId ? drafts.find((d) => d.id === rebindId)?.text || "" : ""); }}><MessageSquarePlus size={12} /></button>}
          </div>)}
        </div> : <p className="workbench-hint">Содержимое не изменилось. Возможны изменения имени или прав файла.</p>}
      </div>}
      <div className="git-actions">
        <span className="small muted">В коммит добавлено файлов: {staged.length}</span>
        <button className="button primary small-button" disabled={blocked || !staged.length} onClick={() => showDialog("commit")}><GitCommitHorizontal size={14} />Сохранить в Git</button>
        <details className="git-extra"><summary>Ветки и отправка</summary><p className="git-remote">{remotes}</p><div className="git-action-row"><button className="button small-button" disabled={blocked} onClick={() => showDialog("branch")}><GitBranch size={13} />Новая ветка</button><button className="button small-button" disabled={blocked} onClick={() => showDialog("push")}><ArrowUpRight size={13} />Отправить</button><button className="button small-button" disabled={blocked} onClick={() => showDialog("pr")}><GitPullRequest size={13} />Черновик PR</button><button className="text-button" disabled={blocked} onClick={() => void showIdentity()}>Автор коммитов</button></div></details>
      </div>
    </>}
    {!!drafts.length && <section className="review-drafts"><div className="workbench-panel-toolbar"><strong>Замечания · {drafts.length}</strong></div>{drafts.map((d) => <div key={d.id} className="review-draft"><div><button className="text-button" onClick={() => setSelected(d.path)}>{d.path}:{d.line}</button><button className="icon-button" title="Удалить замечание" disabled={busy} onClick={() => void storeDrafts(drafts.filter((x) => x.id !== d.id)).catch(() => {})}><Trash2 size={12} /></button></div><p>{d.text}</p>{d.revision !== changes?.revision && <span className="review-stale">Устарело. <button className="text-button" disabled={busy} onClick={() => { setRebindId(d.id); setSelected(d.path); setScope("all"); }}>Перепривязать к строке</button></span>}</div>)}<button className="button small-button primary" disabled={busy || stale || agentBusy || !threadId} onClick={() => void sendReview()}>Добавить замечания в сообщение</button><button className="text-button" disabled={busy} onClick={() => void storeDrafts([]).catch(() => {})}>Очистить замечания</button></section>}
    {comment && <Modal title={`Замечание · ${comment.path}:${comment.line}`} onClose={() => !busy && setComment(null)}><form onSubmit={(e) => { e.preventDefault(); void storeDrafts([...drafts.filter((d) => d.id !== rebindId), { ...comment, id: rebindId || crypto.randomUUID(), text: commentText.trim() }]).then(() => { setComment(null); setCommentText(""); setRebindId(null); }).catch(() => {}); }}><label>Что нужно изменить?<textarea autoFocus required rows={4} maxLength={10000} value={commentText} onChange={(e) => setCommentText(e.target.value)} /></label><div className="modal-actions"><button type="button" className="button" onClick={() => setComment(null)}>Отмена</button><button className="button primary" disabled={busy || !commentText.trim() || (drafts.length >= 100 && !rebindId)}>Добавить замечание</button></div></form></Modal>}
    {dialog && <Modal title={{ branch: "Создать ветку", commit: "Сохранить в Git", push: "Отправить изменения", pr: "Создать черновик PR", identity: "Автор коммитов" }[dialog]} onClose={() => !busy && setDialog(null)}><ErrorBanner message={error} onClose={() => setError("")} /><form onSubmit={(e) => {
      e.preventDefault();
      if (dialog === "identity") { setBusy(true); void api(`${base}/git`, { method: "PUT", body: JSON.stringify(author) }).then(() => { setDialog(null); setNotice("Автор коммитов сохранён"); }).catch((e) => setError(errorText(e))).finally(() => setBusy(false)); }
      else void act(dialog, dialog === "branch" ? { name: value } : dialog === "commit" ? { message: value } : dialog === "pr" ? { title: value, body, ...(baseBranch.trim() ? { base: baseBranch.trim() } : {}) } : {});
    }}>
      {dialog === "push" ? <><p>Ветка: <strong>{changes?.branch}</strong></p><p className="git-remote">{remotes}</p><p className="small muted">Будут отправлены сохранённые коммиты текущей ветки.</p></> : dialog === "identity" ? <><label>Имя<input required value={author.name} onChange={(e) => setAuthor({ ...author, name: e.target.value })} /></label><label>Email<input type="email" required value={author.email} onChange={(e) => setAuthor({ ...author, email: e.target.value })} /></label><p className="small muted">GitHub подключается в терминале: <code>gh auth login --hostname github.com --git-protocol https --web</code></p></> : <><label>{dialog === "branch" ? "Название ветки" : dialog === "commit" ? "Сообщение коммита" : "Название PR"}<input autoFocus required maxLength={dialog === "branch" ? 150 : dialog === "pr" ? 250 : 1000} value={value} onChange={(e) => setValue(e.target.value)} /></label>{dialog === "commit" && <><p className="small muted">В коммит войдут только добавленные в индекс версии:</p><ul className="staged-files">{staged.map((f) => <li key={f.path}>{f.path}</li>)}</ul></>}{dialog === "pr" && <><label>Целевая ветка<input placeholder="Основная ветка репозитория" value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} /></label><label>Описание<textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></label></>}</>}
      <div className="modal-actions"><button className="button" type="button" onClick={() => setDialog(null)}>Отмена</button><button className="button primary" disabled={blocked || (dialog !== "push" && dialog !== "identity" && !value.trim())}>{busy ? <Busy /> : dialog === "push" ? "Отправить" : dialog === "pr" ? "Создать черновик" : "Сохранить"}</button></div>
    </form></Modal>}
  </div>;
}
