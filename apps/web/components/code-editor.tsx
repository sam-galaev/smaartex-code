"use client";
import { useEffect, useRef } from "react";
import Editor, { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
if (typeof window !== "undefined") {
  (window as any).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === "json")
        return new Worker(
          new URL(
            "monaco-editor/language/json/json.worker.js",
            import.meta.url,
          ),
        );
      if (label === "css" || label === "scss" || label === "less")
        return new Worker(
          new URL("monaco-editor/language/css/css.worker.js", import.meta.url),
        );
      if (label === "html" || label === "handlebars" || label === "razor")
        return new Worker(
          new URL(
            "monaco-editor/language/html/html.worker.js",
            import.meta.url,
          ),
        );
      if (label === "typescript" || label === "javascript")
        return new Worker(
          new URL(
            "monaco-editor/language/typescript/ts.worker.js",
            import.meta.url,
          ),
        );
      return new Worker(
        new URL("monaco-editor/editor/editor.worker.js", import.meta.url),
      );
    },
  };
  loader.config({ monaco });
}
const langs: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  json: "json",
  html: "html",
  css: "css",
  scss: "scss",
  md: "markdown",
  py: "python",
  sh: "shell",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  sql: "sql",
  go: "go",
  rs: "rust",
  xml: "xml",
  txt: "plaintext",
};
export default function CodeEditor({
  path,
  value,
  revision,
  onChange,
  onSave,
}: {
  path: string;
  value: string;
  revision: number;
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const callbacks = useRef({ onChange, onSave });
  callbacks.current = { onChange, onSave };
  const valueRef = useRef(value);
  valueRef.current = value;
  // Monaco owns its live text buffer. React state is only the save/dirty snapshot;
  // setting a controlled value on every keystroke can race native EditContext input.
  useEffect(() => {
    const editor = editorRef.current;
    if (editor && editor.getValue() !== valueRef.current)
      editor.setValue(valueRef.current);
  }, [revision]);
  return (
    <Editor
      path={path}
      language={langs[path.split(".").pop() || ""] || "plaintext"}
      theme="smaartex-dark"
      beforeMount={(monaco) =>
        monaco.editor.defineTheme("smaartex-dark", {
          base: "vs-dark",
          inherit: true,
          rules: [
            { token: "comment", foreground: "898099", fontStyle: "italic" },
            { token: "keyword", foreground: "BC99EE" },
            { token: "string", foreground: "E4BB76" },
            { token: "number", foreground: "D4A1BA" },
            { token: "type", foreground: "A6AEDF" },
          ],
          colors: {
            "editor.background": "#0D1322",
            "editor.foreground": "#DDD8EB",
            "editorLineNumber.foreground": "#5D5D77",
            "editorLineNumber.activeForeground": "#C9B4E7",
            "editor.selectionBackground": "#64438B66",
            "editor.inactiveSelectionBackground": "#34284F66",
            "editorCursor.foreground": "#FFC247",
            "editor.lineHighlightBackground": "#171A30",
            "editorIndentGuide.background1": "#26243B",
            "editorWidget.background": "#171B30",
            "editorWidget.border": "#403354",
            "editorSuggestWidget.background": "#171B30",
            "editorSuggestWidget.selectedBackground": "#342448",
            "editorSuggestWidget.border": "#403354",
            "editorHoverWidget.background": "#171B30",
            "editorHoverWidget.border": "#403354",
            "scrollbarSlider.background": "#51425C55",
            "scrollbarSlider.hoverBackground": "#73558E77",
          },
        })
      }
      defaultValue={value}
      onChange={(v) => callbacks.current.onChange(v || "")}
      onMount={(editor, monaco) => {
        editorRef.current = editor;
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () =>
          callbacks.current.onSave(),
        );
      }}
      options={{
        fontSize: 13,
        fontFamily: '"SFMono-Regular",Consolas,"Liberation Mono",monospace',
        minimap: { enabled: false },
        padding: { top: 18 },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        tabSize: 2,
        wordWrap: "on",
        bracketPairColorization: { enabled: true },
        stickyScroll: { enabled: true },
        renderLineHighlight: "gutter",
      }}
      loading={<div className="editor-loading">Загружаем редактор…</div>}
    />
  );
}
