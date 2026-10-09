"use client";
import { useId, useState } from "react";
import { contextUsageDisplay, type ContextUsage } from "../../../packages/shared/context-usage";

export default function ContextUsageIndicator({ usage, connected }: { usage: ContextUsage | null; connected: boolean }) {
  const [open, setOpen] = useState(false);
  const tooltipId = useId();
  const { percent, width, level } = contextUsageDisplay(usage);
  const number = (value: number) => value.toLocaleString("ru-RU");
  const label = !usage ? "нет данных" : percent === null ? `${number(usage.usedTokens)} токенов` : `${percent}%`;
  return <div className={`context-usage context-usage-${level}${open ? " is-open" : ""}`}>
    <button type="button" className="context-usage-button" aria-label={`Контекст · ${label}`} aria-describedby={tooltipId} aria-expanded={open}
      onClick={() => setOpen((value) => !value)} onBlur={() => setOpen(false)} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
      <span>Контекст · {label}</span>
      {percent !== null && <span className="context-usage-track" aria-hidden="true"><span style={{ width: `${width}%` }} /></span>}
      {usage && !connected && <span className="context-usage-offline">последнее измерение</span>}
    </button>
    <div id={tooltipId} role="tooltip" className="context-usage-tooltip">
      {usage ? <>
        <span>{usage.contextWindow === null ? `${number(usage.usedTokens)} токенов · размер окна неизвестен` : `${number(usage.usedTokens)} / ${number(usage.contextWindow)} токенов`}</span>
        <span>Обновлено: {new Date(usage.updatedAt).toLocaleString("ru-RU")}</span>
        {level !== "normal" && <span>{level === "critical" ? "Контекст почти заполнен" : "Высокое заполнение контекста"}</span>}
        {!connected && <span>Соединение отсутствует · последнее измерение</span>}
        <span>По последнему измерению Codex; черновик не учитывается.</span>
      </> : <span>Измерение контекста ещё не получено от Codex.</span>}
    </div>
  </div>;
}
