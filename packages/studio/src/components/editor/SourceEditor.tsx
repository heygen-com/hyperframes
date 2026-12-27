import { useRef, useCallback, useEffect, useLayoutEffect, memo } from "react";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
} from "@codemirror/view";
import { EditorState, Annotation, Transaction } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, foldGutter, indentOnInput } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import type { Extension, Text } from "@codemirror/state";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { useFileManagerContextOptional } from "../../contexts/FileManagerContext";
import { studioCodeTheme } from "./studioCodeTheme";

// Marks a programmatic doc sync (external content push — e.g. a manual-edit
// commit writing the source) so the update listener doesn't mistake it for a
// user keystroke and trigger a re-save + preview reload.
const ExternalSync = Annotation.define<boolean>();

const LANGUAGE_EXTENSIONS: Record<string, () => Extension> = {
  html: () => html(),
  css: () => css(),
  markdown: () => markdown(),
  md: () => markdown(),
  javascript: () => javascript(),
  js: () => javascript(),
  typescript: () => javascript({ typescript: true }),
  ts: () => javascript({ typescript: true }),
};

function getLanguageExtension(language: string): Extension {
  const factory = LANGUAGE_EXTENSIONS[language] ?? html;
  return factory();
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    html: "html",
    htm: "html",
    css: "css",
    js: "javascript",
    ts: "typescript",
    jsx: "javascript",
    tsx: "typescript",
    json: "javascript",
    md: "markdown",
    markdown: "markdown",
  };
  return map[ext] ?? "html";
}

// Keep the selection and existing Undo history mapped through the changed range.
function externalChange(current: string, next: string, offset = 0) {
  let from = 0;
  const shorter = Math.min(current.length, next.length);
  while (from < shorter && current[from] === next[from]) from++;
  let suffix = 0;
  while (suffix < shorter - from && current.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
  return {
    from: offset + from,
    to: offset + current.length - suffix,
    insert: next.slice(from, next.length - suffix),
  };
}

function atLineBoundary(text: string, offset: number) {
  return (
    offset === 0 || offset === text.length || text[offset - 1] === "\n" || text[offset] === "\n"
  );
}

function uniqueLineStart(text: string, lines: string) {
  if (!lines) return -1;
  const start = text.indexOf(lines);
  if (start < 0 || start !== text.lastIndexOf(lines)) return -1;
  return atLineBoundary(text, start) && atLineBoundary(text, start + lines.length) ? start : -1;
}

// A single save can insert an asset above the caret and renumber tracks below it.
function externalUpdate(state: EditorState, next: string) {
  const current = state.doc.toString();
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  const last = state.doc.lineAt(range.to);
  const from = !range.empty && range.from === first.to ? range.from : first.from;
  const to = !range.empty && range.to === last.from ? range.to : last.to;
  const lines = current.slice(from, to);
  const start = uniqueLineStart(next, lines);
  if (start >= 0 && uniqueLineStart(current, lines) === from) {
    const offset = start - from;
    return {
      changes: [
        externalChange(current.slice(0, from), next.slice(0, start)),
        externalChange(current.slice(to), next.slice(start + lines.length), to),
      ],
      selection: { anchor: range.anchor + offset, head: range.head + offset },
    };
  }
  const changes = state.changes(externalChange(current, next));
  const mapped = range.map(changes);
  // A selection spanning new text must not delete it on the next keystroke.
  if (current.slice(range.from, range.to) !== next.slice(mapped.from, mapped.to)) {
    return { changes, selection: { anchor: mapped.head } };
  }
  return { changes };
}

interface SourceEditorProps {
  content: string;
  filePath?: string;
  language?: string;
  onChange?: (content: string) => void;
  readOnly?: boolean;
  revealOffset?: number | null;
}

export const SourceEditor = memo(function SourceEditor({
  content,
  filePath,
  language,
  onChange,
  readOnly = false,
  revealOffset,
}: SourceEditorProps) {
  const files = useFileManagerContextOptional();
  const accepted = useRef<Text | null>(null);
  const editorRef = useRef<EditorView | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const contentRef = useRef(content);
  contentRef.current = content;

  // fallow-ignore-next-line complexity
  const mountEditor = useCallback(
    (node: HTMLDivElement | null) => {
      if (editorRef.current) {
        editorRef.current.destroy();
        editorRef.current = null;
      }
      if (!node) return;
      containerRef.current = node;

      const lang = language ?? (filePath ? detectLanguage(filePath) : "html");

      const updateListener = EditorView.updateListener.of((update) => {
        if (!update.docChanged || !onChangeRef.current) return;
        // Ignore programmatic external syncs — only real user edits should save.
        if (update.transactions.some((tr) => tr.annotation(ExternalSync))) return;
        onChangeRef.current(update.state.doc.toString());
      });

      const state = EditorState.create({
        doc: contentRef.current,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          history(),
          foldGutter(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightSelectionMatches(),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap]),
          getLanguageExtension(lang),
          studioCodeTheme,
          updateListener,
          EditorState.readOnly.of(readOnly),
        ],
      });

      accepted.current = state.doc;
      editorRef.current = new EditorView({ state, parent: node });
    },
    [filePath, language, readOnly],
  );

  useLayoutEffect(() => {
    const view = editorRef.current;
    if (!view) return;
    const next = view.state.toText(content);
    if (view.state.doc.eq(next)) {
      accepted.current = next;
      return;
    }
    // The standalone editor has no file manager. Its matching prop is the save acknowledgement.
    const pending = files?.getPendingSourceCandidate();
    if (
      files
        ? pending && pending.projectId === files.projectIdRef.current && pending.path === filePath
        : accepted.current && !view.state.doc.eq(accepted.current)
    )
      return;
    view.dispatch({
      ...externalUpdate(view.state, next.toString()),
      annotations: [ExternalSync.of(true), Transaction.addToHistory.of(false)],
    });
    accepted.current = view.state.doc;
  }, [content, filePath, files]);

  useEffect(() => {
    const view = editorRef.current;
    if (!view || revealOffset == null || revealOffset < 0) return;
    const docLen = view.state.doc.length;
    const pos = Math.min(revealOffset, docLen);
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
  }, [revealOffset]);

  return <div ref={mountEditor} className="h-full w-full overflow-hidden" />;
});
