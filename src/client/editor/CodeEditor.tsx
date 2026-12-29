import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { yaml as yamlLang } from "@codemirror/lang-yaml";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentService,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { lintGutter } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as placeholderExt,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import { type Theme, useStore } from "../store";
import { composeYamlLinter, type YamlDiagnosticSummary } from "./composeLint";
import { createComposeCompletionSource } from "./composeSchema";
import { type EnvMaskConfig, envHighlightAndMask } from "./envLanguage";

export interface CodeEditorProps {
  language: "yaml" | "env";
  value: string;
  readOnly: boolean;
  placeholder?: string;
  /** Variable names from `.env`, used for `${VAR}` autocomplete in `compose.yaml`. */
  envKeys?: readonly string[];
  /** Global eyeball reveal toggle for `.env` files. */
  envRevealAll?: boolean;
  /** False when `.env` values are server-redacted for read-only viewers. */
  envCanReveal?: boolean;
  /** Individual 0-based line indices revealed in `.env`. */
  envRevealedLines?: ReadonlySet<number>;
  /** Keys that already existed when entering `.env` edit mode (so new keys stay visible). */
  envInitialKeys?: ReadonlySet<string>;
  onToggleEnvLine?: (lineIndex: number) => void;
  onChange?: (value: string) => void;
  onSave?: () => void;
  onDiagnostics?: (issues: YamlDiagnosticSummary[]) => void;
}

/** Curated syntax palettes aligned with moorse's dark/light ramp and ContainerShell colors. */
/** Preserves YAML indentation on Enter, adding 2 spaces after mapping keys ending in `:`. */
const yamlIndentService = indentService.of((context, pos) => {
  const prevLine = context.lineAt(pos, -1);
  if (prevLine.from === pos) return null;
  const text = prevLine.text;
  const leading = /^(\s*)/.exec(text)?.[1]?.length ?? 0;
  const trimmed = text.trimEnd();
  // Indent one level deeper after `key:` or `- key:`, or align under `- ` list items.
  if (trimmed.endsWith(":")) return leading + 2;
  if (/^\s*-\s+\S.*:$/.test(trimmed)) return leading + 4;
  return leading;
});

function makeHighlightStyle(theme: Theme) {
  if (theme === "dark") {
    return HighlightStyle.define([
      { tag: [tags.propertyName, tags.attributeName], color: "#6ea8fe" },
      { tag: [tags.string, tags.special(tags.string)], color: "#6dd9a4" },
      { tag: [tags.number, tags.integer, tags.float], color: "#f6c768" },
      { tag: [tags.bool, tags.null, tags.atom], color: "#c98cff" },
      { tag: [tags.keyword, tags.operator], color: "#ff7a7f" },
      { tag: [tags.comment, tags.lineComment], color: "#767d8b", fontStyle: "italic" },
      { tag: [tags.punctuation, tags.separator, tags.bracket], color: "#828895" },
    ]);
  }
  return HighlightStyle.define([
    { tag: [tags.propertyName, tags.attributeName], color: "#1d4ed8" },
    { tag: [tags.string, tags.special(tags.string)], color: "#15803d" },
    { tag: [tags.number, tags.integer, tags.float], color: "#b45309" },
    { tag: [tags.bool, tags.null, tags.atom], color: "#7c3aed" },
    { tag: [tags.keyword, tags.operator], color: "#be123c" },
    { tag: [tags.comment, tags.lineComment], color: "#6b7280", fontStyle: "italic" },
    { tag: [tags.punctuation, tags.separator, tags.bracket], color: "#666d7a" },
  ]);
}

function makeEditorTheme(theme: Theme) {
  const dark = theme === "dark";
  return EditorView.theme(
    {
      "&": {
        height: "100%",
        backgroundColor: "transparent",
        color: "var(--ink)",
        fontFamily: "var(--font-mono)",
        fontSize: "12.5px",
        lineHeight: "1.6",
      },
      "&.cm-focused": {
        outline: "none",
      },
      ".cm-scroller": {
        overflow: "auto",
        fontFamily: "var(--font-mono)",
        padding: "8px 0 16px",
      },
      ".cm-content": {
        caretColor: "var(--ink)",
        padding: "0 16px 0 4px",
        minHeight: "100%",
      },
      ".cm-gutters": {
        backgroundColor: "transparent",
        color: "var(--ink-3)",
        borderRight: "1px solid var(--line)",
        paddingLeft: "6px",
        paddingRight: "6px",
        userSelect: "none",
      },
      ".cm-lineNumbers .cm-gutterElement": {
        minWidth: "28px",
        paddingRight: "6px",
        fontSize: "11px",
        opacity: "0.7",
      },
      ".cm-foldGutter .cm-gutterElement": {
        padding: "0 2px",
        opacity: "0.6",
      },
      ".cm-activeLine": {
        backgroundColor: dark ? "rgba(238, 240, 243, 0.045)" : "rgba(21, 23, 28, 0.035)",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "transparent",
        color: "var(--ink-2)",
      },
      ".cm-selectionBackground, ::selection": {
        backgroundColor: dark
          ? "rgba(110, 168, 254, 0.24) !important"
          : "rgba(37, 99, 235, 0.18) !important",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--ink)",
        borderLeftWidth: "2px",
      },
      ".cm-placeholder": {
        color: "var(--ink-3)",
        fontStyle: "italic",
      },
      ".cm-tooltip": {
        backgroundColor: "var(--tile)",
        border: "1px solid var(--line)",
        borderRadius: "10px",
        boxShadow: "var(--shadow-float)",
        color: "var(--ink)",
        overflow: "hidden",
      },
      ".cm-tooltip-autocomplete": {
        "& > ul": {
          fontFamily: "var(--font-mono)",
          fontSize: "12px",
          maxHeight: "220px",
          padding: "4px",
        },
        "& > ul > li": {
          padding: "4px 8px",
          borderRadius: "6px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
        },
        "& > ul > li[aria-selected]": {
          backgroundColor: "var(--raised-2)",
          color: "var(--ink)",
        },
      },
      ".cm-completionDetail": {
        marginLeft: "auto",
        color: "var(--ink-3)",
        fontStyle: "normal",
        fontSize: "11px",
      },
      ".cm-completionInfo": {
        padding: "8px 10px",
        fontFamily: "var(--font-sans)",
        fontSize: "12px",
        lineHeight: "1.45",
        color: "var(--ink-2)",
        maxWidth: "280px",
      },
      ".cm-diagnostic-error": {
        borderLeft: "3px solid var(--bad)",
        paddingLeft: "8px",
      },
      ".cm-diagnostic-warning": {
        borderLeft: "3px solid var(--warn)",
        paddingLeft: "8px",
      },
      ".cm-lintRange-error": {
        backgroundImage: "none",
        textDecoration: "underline wavy var(--bad)",
        textUnderlineOffset: "3px",
      },
      ".cm-lintRange-warning": {
        backgroundImage: "none",
        textDecoration: "underline wavy var(--warn)",
        textUnderlineOffset: "3px",
      },
      ".cm-panels": {
        backgroundColor: "var(--raised)",
        color: "var(--ink)",
        borderTop: "1px solid var(--line)",
      },
      ".cm-searchMatch": {
        backgroundColor: dark ? "rgba(240, 178, 62, 0.25)" : "rgba(196, 127, 8, 0.2)",
        borderRadius: "3px",
      },
    },
    { dark },
  );
}

/**
 * CodeMirror 6 editor tailored for Docker Compose YAML (with Compose schema
 * autocomplete & live YAML linting) and `.env` files (with visual value censoring
 * and per-line / global eyeball reveal).
 */
export default function CodeEditor({
  language,
  value,
  readOnly,
  placeholder,
  envKeys = [],
  envRevealAll = false,
  envCanReveal = true,
  envRevealedLines = new Set(),
  envInitialKeys = new Set(),
  onToggleEnvLine,
  onChange,
  onSave,
  onDiagnostics,
}: CodeEditorProps) {
  const theme = useStore((s) => s.theme);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  const themeCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const langCompartment = useRef(new Compartment());

  const envKeysRef = useRef(envKeys);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onDiagnosticsRef = useRef(onDiagnostics);
  const envConfigRef = useRef<EnvMaskConfig>({
    editable: !readOnly,
    canReveal: envCanReveal,
    revealAll: envRevealAll,
    revealedLines: envRevealedLines,
    initialKeys: envInitialKeys,
    onToggleLine: (idx) => onToggleEnvLine?.(idx),
  });

  envKeysRef.current = envKeys;
  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onDiagnosticsRef.current = onDiagnostics;
  envConfigRef.current = {
    editable: !readOnly,
    canReveal: envCanReveal,
    revealAll: envRevealAll,
    revealedLines: envRevealedLines,
    initialKeys: envInitialKeys,
    onToggleLine: (idx) => onToggleEnvLine?.(idx),
  };

  const buildLanguageExtensions = (lang: "yaml" | "env", isReadOnly: boolean): Extension => {
    if (lang === "yaml") {
      return [
        yamlLang(),
        yamlIndentService,
        composeYamlLinter((issues) => onDiagnosticsRef.current?.(issues)),
        lintGutter(),
        isReadOnly
          ? []
          : autocompletion({
              override: [createComposeCompletionSource(() => envKeysRef.current)],
              activateOnTyping: true,
              icons: false,
            }),
      ];
    }
    return [envHighlightAndMask(() => envConfigRef.current)];
  };

  const buildReadOnlyExtensions = (isReadOnly: boolean): Extension => [
    EditorState.readOnly.of(isReadOnly),
    EditorView.editable.of(!isReadOnly),
    isReadOnly ? [] : [highlightActiveLine(), highlightActiveLineGutter()],
  ];

  // Mount CodeMirror once per component instance.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dynamic props sync via compartments below
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        foldGutter(),
        drawSelection(),
        history(),
        indentUnit.of("  "),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        placeholder ? placeholderExt(placeholder) : [],
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current?.();
              return true;
            },
          },
          indentWithTab,
          ...closeBracketsKeymap,
          ...completionKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current?.(update.state.doc.toString());
          }
        }),
        themeCompartment.current.of([
          makeEditorTheme(theme),
          syntaxHighlighting(makeHighlightStyle(theme)),
        ]),
        readOnlyCompartment.current.of(buildReadOnlyExtensions(readOnly)),
        langCompartment.current.of(buildLanguageExtensions(language, readOnly)),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Sync external document changes (switching tabs, canceling edits, initial load).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  // Sync live dark/light theme changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure([
        makeEditorTheme(theme),
        syntaxHighlighting(makeHighlightStyle(theme)),
      ]),
    });
  }, [theme]);

  // Sync read-only mode and language mode changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: helpers only read stable refs
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyCompartment.current.reconfigure(buildReadOnlyExtensions(readOnly)),
        langCompartment.current.reconfigure(buildLanguageExtensions(language, readOnly)),
      ],
    });
    if (!readOnly) {
      requestAnimationFrame(() => view.focus());
    }
  }, [readOnly, language]);

  // Re-render `.env` masking decorations whenever reveal toggles change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: env config is read via ref inside the CodeMirror plugin
  useEffect(() => {
    const view = viewRef.current;
    if (!view || language !== "env") return;
    view.dispatch({});
  }, [language, envRevealAll, envCanReveal, envRevealedLines, envInitialKeys, readOnly]);

  return (
    <div
      ref={hostRef}
      className="code-editor min-h-0 flex-1 overflow-hidden"
      data-readonly={readOnly || undefined}
      data-lang={language}
    />
  );
}
