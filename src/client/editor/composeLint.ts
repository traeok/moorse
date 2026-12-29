import { type Diagnostic, linter } from "@codemirror/lint";
import { isMap, parseDocument } from "yaml";

export interface YamlDiagnosticSummary {
  line: number;
  message: string;
  severity: "error" | "warning";
}

/**
 * Parses a Docker Compose YAML document and returns structured syntax errors
 * and structural warnings with exact character ranges for CodeMirror linting.
 */
export function lintComposeYaml(source: string): {
  diagnostics: Diagnostic[];
  summary: YamlDiagnosticSummary[];
} {
  const diagnostics: Diagnostic[] = [];
  const summary: YamlDiagnosticSummary[] = [];

  if (source.trim().length === 0) {
    diagnostics.push({
      from: 0,
      to: source.length,
      severity: "error",
      message: "Compose file cannot be empty",
    });
    summary.push({ line: 1, message: "Compose file cannot be empty", severity: "error" });
    return { diagnostics, summary };
  }

  const doc = parseDocument(source, { prettyErrors: false });

  for (const err of doc.errors) {
    const from = Math.max(0, Math.min(err.pos[0], source.length));
    const to = Math.max(from, Math.min(err.pos[1], source.length));
    const line = lineOf(source, from);
    diagnostics.push({
      from,
      to: to === from ? Math.min(from + 1, source.length) : to,
      severity: "error",
      message: err.message,
    });
    summary.push({ line, message: err.message, severity: "error" });
  }

  for (const warn of doc.warnings) {
    const from = Math.max(0, Math.min(warn.pos[0], source.length));
    const to = Math.max(from, Math.min(warn.pos[1], source.length));
    const line = lineOf(source, from);
    diagnostics.push({
      from,
      to: to === from ? Math.min(from + 1, source.length) : to,
      severity: "warning",
      message: warn.message,
    });
    summary.push({ line, message: warn.message, severity: "warning" });
  }

  if (doc.errors.length === 0 && !isMap(doc.contents)) {
    diagnostics.push({
      from: 0,
      to: Math.min(source.length, 24),
      severity: "error",
      message: "Compose file must be a YAML mapping (e.g. services:)",
    });
    summary.push({
      line: 1,
      message: "Compose file must be a YAML mapping (e.g. services:)",
      severity: "error",
    });
  } else if (doc.errors.length === 0 && isMap(doc.contents)) {
    const hasServices = doc.contents.has("services") || doc.contents.has("include");
    if (!hasServices) {
      diagnostics.push({
        from: 0,
        to: Math.min(source.length, 24),
        severity: "warning",
        message: 'No top-level "services" key found',
      });
      summary.push({
        line: 1,
        message: 'No top-level "services" key found',
        severity: "warning",
      });
    }
  }

  return { diagnostics, summary };
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/** CodeMirror 6 linter extension for Compose YAML files. */
export function composeYamlLinter(onSummary?: (issues: YamlDiagnosticSummary[]) => void) {
  return linter(
    (view) => {
      const { diagnostics, summary } = lintComposeYaml(view.state.doc.toString());
      onSummary?.(summary);
      return diagnostics;
    },
    { delay: 220 },
  );
}
