"use client";
import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { socketUrl } from "@/lib/api";
import "@xterm/xterm/css/xterm.css";
export default function TerminalPanel({
  id,
  running,
}: {
  id: string;
  running: boolean;
}) {
  const el = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("Подключение…");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!running || !el.current) return;
    let disposed = false;
    let term: any;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let observer: ResizeObserver;
    let attempts = 0;
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;
      term = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
        theme: {
          background: "#0a1020",
          foreground: "#ddd8eb",
          cursor: "#ffc247",
          selectionBackground: "#59417888",
          black: "#151a2c",
          red: "#ee9aab",
          green: "#b0bf98",
          yellow: "#ffcf73",
          blue: "#9b9cde",
          magenta: "#b490e4",
          cyan: "#93b9d3",
          white: "#e3dcee",
        },
        scrollback: 5000,
        convertEol: false,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el.current!);
      fit.fit();
      const size = () => {
        if (disposed) return;
        try {
          fit.fit();
          if (socket?.readyState === WebSocket.OPEN)
            socket.send(
              JSON.stringify({
                type: "resize",
                cols: term.cols,
                rows: term.rows,
              }),
            );
        } catch {}
      };
      const connect = () => {
        if (disposed) return;
        setStatus(attempts ? "Переподключение…" : "Подключение…");
        socket = new WebSocket(socketUrl(`/ws/workspaces/${id}/terminal`));
        socket.binaryType = "arraybuffer";
        socket.onopen = () => {
          attempts = 0;
          setStatus("Подключён");
          size();
          term.focus();
        };
        socket.onmessage = (e) => {
          if (e.data instanceof ArrayBuffer) term.write(new Uint8Array(e.data));
          else term.write(e.data);
        };
        socket.onclose = (e) => {
          if (disposed) return;
          setStatus(
            e.code === 1008 ? "Сеанс недоступен" : "Соединение прервано",
          );
          if (e.code !== 1008 && attempts++ < 8)
            timer = setTimeout(connect, Math.min(1000 * 2 ** attempts, 15000));
        };
        socket.onerror = () => setStatus("Не удалось подключиться");
      };
      term.onData((data: string) => {
        if (socket?.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: "input", data }));
      });
      observer = new ResizeObserver(size);
      observer.observe(el.current!);
      connect();
    })();
    return () => {
      disposed = true;
      clearTimeout(timer);
      observer?.disconnect();
      socket?.close();
      term?.dispose();
    };
  }, [id, running, retry]);
  return (
    <div className="terminal-panel">
      <div className="terminal-info">
        <span>
          <span
            className={status === "Подключён" ? "tiny-dot green" : "tiny-dot"}
          />
          {running ? status : "Рабочая среда остановлена"}
        </span>
        <button
          className="text-button"
          onClick={() => setRetry((x) => x + 1)}
          disabled={!running}
        >
          <RefreshCw size={13} />
          Переподключить
        </button>
      </div>
      <div ref={el} className="terminal-mount" />
    </div>
  );
}
