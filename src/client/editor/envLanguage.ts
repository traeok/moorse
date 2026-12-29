import { type Extension, RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { MASK_DOTS, parseEnvLines } from "../../shared/env";

export interface EnvMaskConfig {
  /** True when the viewer is editing; false in read-only mode. */
  editable: boolean;
  /** False when the server redacted values for a read-only viewer. */
  canReveal: boolean;
  /** Global eyeball toggle: reveals every line when true. */
  revealAll: boolean;
  /** Individual 0-based line indices revealed via per-line eyeball clicks. */
  revealedLines: ReadonlySet<number>;
  /** Keys present when editing began; newly added keys stay visible while typing. */
  initialKeys: ReadonlySet<string>;
  onToggleLine: (lineIndex: number) => void;
}

/** Fixed-width censored pill replacing a `.env` value in read-only mode. */
class MaskedValueWidget extends WidgetType {
  constructor(private readonly keyName: string) {
    super();
  }

  override eq(other: MaskedValueWidget): boolean {
    return other.keyName === this.keyName;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-env-mask";
    span.setAttribute("aria-label", `Hidden value for ${this.keyName}`);
    span.textContent = MASK_DOTS;
    return span;
  }
}

const EYE_OPEN_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>';

const EYE_OFF_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/></svg>';

/** Inline per-line eyeball button so a user can peek at a single secret without exposing the rest. */
class LineEyeWidget extends WidgetType {
  constructor(
    private readonly lineIndex: number,
    private readonly keyName: string,
    private readonly revealed: boolean,
    private readonly onToggle: (lineIndex: number) => void,
  ) {
    super();
  }

  override eq(other: LineEyeWidget): boolean {
    return (
      other.lineIndex === this.lineIndex &&
      other.keyName === this.keyName &&
      other.revealed === this.revealed
    );
  }

  override toDOM(): HTMLElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-env-eye";
    btn.dataset.revealed = this.revealed ? "true" : "false";
    const label = this.revealed ? `Hide ${this.keyName}` : `Reveal ${this.keyName}`;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("data-tip", label);
    btn.innerHTML = this.revealed ? EYE_OFF_SVG : EYE_OPEN_SVG;
    btn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onToggle(this.lineIndex);
    });
    return btn;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const commentMark = Decoration.mark({ class: "cm-env-comment" });
const exportMark = Decoration.mark({ class: "cm-env-export" });
const keyMark = Decoration.mark({ class: "cm-env-key" });
const eqMark = Decoration.mark({ class: "cm-env-eq" });
const valueMark = Decoration.mark({ class: "cm-env-value" });
const blurMark = Decoration.mark({ class: "cm-env-blur" });

function buildEnvDecorations(view: EditorView, config: EnvMaskConfig): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const text = view.state.doc.toString();
  const parsed = parseEnvLines(text);

  for (const line of parsed) {
    if (line.kind === "comment") {
      if (line.from < line.to) builder.add(line.from, line.to, commentMark);
      continue;
    }
    if (
      line.kind !== "entry" ||
      !line.key ||
      line.keyFrom === undefined ||
      line.keyTo === undefined ||
      line.eqPos === undefined
    ) {
      continue;
    }

    if (line.exportFrom !== undefined && line.exportTo !== undefined) {
      builder.add(line.exportFrom, line.exportTo, exportMark);
    }
    builder.add(line.keyFrom, line.keyTo, keyMark);
    builder.add(line.eqPos, line.eqPos + 1, eqMark);

    const hasVal =
      Boolean(line.hasValue) &&
      line.valueFrom !== undefined &&
      line.valueTo !== undefined &&
      line.valueFrom < line.valueTo;

    if (hasVal && line.valueFrom !== undefined && line.valueTo !== undefined) {
      const isNewKey = config.editable && !config.initialKeys.has(line.key);
      const isLineRevealed =
        config.canReveal &&
        (config.revealAll || config.revealedLines.has(line.lineIndex) || isNewKey);

      if (!isLineRevealed) {
        if (config.editable) {
          // In edit mode, visually blur existing secret values while keeping text editable.
          builder.add(line.valueFrom, line.valueTo, blurMark);
        } else {
          // In read-only mode, replace with fixed-width dots so neither value nor length leaks.
          builder.add(
            line.valueFrom,
            line.valueTo,
            Decoration.replace({ widget: new MaskedValueWidget(line.key) }),
          );
        }
      } else {
        builder.add(line.valueFrom, line.valueTo, valueMark);
      }

      if (
        line.commentFrom !== undefined &&
        line.commentTo !== undefined &&
        line.commentFrom < line.commentTo
      ) {
        builder.add(line.commentFrom, line.commentTo, commentMark);
      }

      // Per-line eyeball button when the viewer is permitted to reveal values (and key isn't a newly typed unsaved key).
      if (config.canReveal && !isNewKey) {
        builder.add(
          line.to,
          line.to,
          Decoration.widget({
            widget: new LineEyeWidget(
              line.lineIndex,
              line.key,
              isLineRevealed,
              config.onToggleLine,
            ),
            side: 1,
          }),
        );
      }
    } else if (
      line.commentFrom !== undefined &&
      line.commentTo !== undefined &&
      line.commentFrom < line.commentTo
    ) {
      builder.add(line.commentFrom, line.commentTo, commentMark);
    }
  }

  return builder.finish();
}

/**
 * CodeMirror extension providing syntax highlighting and visual value censoring
 * (with per-line and global eyeball reveals) for `.env` files.
 */
export function envHighlightAndMask(getConfig: () => EnvMaskConfig): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildEnvDecorations(view, getConfig());
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.transactions.length > 0) {
          this.decorations = buildEnvDecorations(update.view, getConfig());
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}
