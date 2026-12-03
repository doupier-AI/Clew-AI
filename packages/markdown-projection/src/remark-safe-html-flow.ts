import type { Processor } from "unified";
import type {
  Code,
  Construct,
  Event,
  Resolver,
  State,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";

type DangerousKind = "script" | "style" | "svg" | "comment";

function markdownLineEnding(code: Code): boolean {
  return code !== null && code < -2;
}

function markdownSpace(code: Code): boolean {
  return code === -2 || code === -1 || code === 32;
}

function asciiAlpha(code: Code): boolean {
  return code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122));
}

function asciiAlphanumeric(code: Code): boolean {
  return code !== null && ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122));
}

function lowerAsciiChar(code: Code): string {
  if (code === null || code < 0) return "";
  return String.fromCharCode(code >= 65 && code <= 90 ? code + 32 : code);
}

const resolveToHtmlFlow: Resolver = (events: Event[]): Event[] => {
  let index = events.length;
  while (index--) {
    if (events[index]![0] === "enter" && events[index]![1].type === "htmlFlow") {
      break;
    }
  }
  if (index > 1 && events[index - 2]![1].type === "linePrefix") {
    events[index]![1].start = events[index - 2]![1].start;
    events[index + 1]![1].start = events[index - 2]![1].start;
    events.splice(index - 2, 2);
  }
  return events;
};

const tokenizeNonLazyContinuationStart: Tokenizer = function (effects, ok, nok) {
  const self = this;
  const start: State = (code) => {
    if (markdownLineEnding(code)) {
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return after;
    }
    return nok(code);
  };
  const after: State = (code) => (self.parser.lazy[self.now().line] ? nok(code) : ok(code));
  return start;
};

const nonLazyContinuationStart: Construct = {
  partial: true,
  tokenize: tokenizeNonLazyContinuationStart,
};

/**
 * Shared strict single-line CommonMark opening-tag attribute parser.
 * Only used on line 1 (or single-line standalone tags) where `nok` is allowed.
 */
function createStrictOpeningTagStates(options: {
  effects: Parameters<Tokenizer>[0];
  nok: Parameters<Tokenizer>[2];
  allowSelfClosing: boolean;
  onTagClosed: (selfClosing: boolean) => State;
}): State {
  const { effects, nok, allowSelfClosing, onTagClosed } = options;
  let quote: Code = null;

  const afterTagName: State = (code) => {
    if (code === 62) {
      effects.consume(code);
      return onTagClosed(false);
    }
    if (code === 47) {
      if (!allowSelfClosing) return nok(code);
      effects.consume(code);
      return selfClosingEnd;
    }
    if (markdownSpace(code)) {
      effects.consume(code);
      return attrNameBefore;
    }
    return nok(code);
  };

  const selfClosingEnd: State = (code) => {
    if (code === 62) {
      effects.consume(code);
      return onTagClosed(true);
    }
    return nok(code);
  };

  const attrNameBefore: State = (code) => {
    if (code === 62) {
      effects.consume(code);
      return onTagClosed(false);
    }
    if (code === 47) {
      if (!allowSelfClosing) return nok(code);
      effects.consume(code);
      return selfClosingEnd;
    }
    if (markdownSpace(code)) {
      effects.consume(code);
      return attrNameBefore;
    }
    if (code === 58 || code === 95 || asciiAlpha(code)) {
      effects.consume(code);
      return attrName;
    }
    return nok(code);
  };

  const attrName: State = (code) => {
    if (code === 45 || code === 46 || code === 58 || code === 95 || asciiAlphanumeric(code)) {
      effects.consume(code);
      return attrName;
    }
    return attrNameAfter(code);
  };

  const attrNameAfter: State = (code) => {
    if (code === 61) {
      effects.consume(code);
      return attrValueBefore;
    }
    if (markdownSpace(code)) {
      effects.consume(code);
      return attrNameAfter;
    }
    return attrNameBefore(code);
  };

  const attrValueBefore: State = (code) => {
    if (code === null || code === 60 || code === 61 || code === 62 || code === 96 || markdownLineEnding(code)) {
      return nok(code);
    }
    if (code === 34 || code === 39) {
      quote = code;
      effects.consume(code);
      return attrValueQuoted;
    }
    if (markdownSpace(code)) {
      effects.consume(code);
      return attrValueBefore;
    }
    return attrValueUnquoted(code);
  };

  const attrValueQuoted: State = (code) => {
    if (code === quote) {
      effects.consume(code);
      quote = null;
      return attrValueQuotedAfter;
    }
    if (code === null || markdownLineEnding(code)) {
      return nok(code);
    }
    effects.consume(code);
    return attrValueQuoted;
  };

  const attrValueQuotedAfter: State = (code) => {
    if (code === 47 || code === 62 || markdownSpace(code)) {
      return attrNameBefore(code);
    }
    return nok(code);
  };

  const attrValueUnquoted: State = (code) => {
    if (code === 47 || code === 62 || markdownSpace(code)) {
      return attrNameBefore(code);
    }
    if (
      code === null
      || code === 34
      || code === 39
      || code === 60
      || code === 61
      || code === 96
      || markdownLineEnding(code)
    ) {
      return nok(code);
    }
    effects.consume(code);
    return attrValueUnquoted;
  };

  return afterTagName;
}

/**
 * Dangerous HTML flow construct for `<script>`, `<style>`, `<svg>`, and `<!-- ... -->`.
 * Strictly O(n), concrete: true, zero cross-line caching, and NEVER calls `nok` after line 1.
 */
const dangerousHtmlFlow: Construct = {
  concrete: true,
  name: "dangerousHtmlFlow",
  resolveTo: resolveToHtmlFlow,
  tokenize(this: TokenizeContext, effects, ok, nok) {
    const self = this;
    let kind: DangerousKind = "comment";
    let tagName = "";
    let svgDepth = 0;
    let matchIndex = 0;
    let isLine1 = true;
    let inNestedSvgOpenTag = false;
    let nestedQuote: Code = null;

    const start: State = (code) => {
      effects.enter("htmlFlow");
      effects.enter("htmlFlowData");
      effects.consume(code);
      return afterInitialLt;
    };

    const afterInitialLt: State = (code) => {
      if (code === 33) {
        effects.consume(code);
        return commentBang;
      }
      if (asciiAlpha(code)) {
        effects.consume(code);
        tagName = lowerAsciiChar(code);
        return collectOpeningTagName;
      }
      return nok(code);
    };

    const commentBang: State = (code) => {
      if (code === 45) {
        effects.consume(code);
        return commentBangDash;
      }
      return nok(code);
    };

    const commentBangDash: State = (code) => {
      if (code === 45) {
        effects.consume(code);
        kind = "comment";
        return commentAbruptOpen;
      }
      return nok(code);
    };

    const collectOpeningTagName: State = (code) => {
      if (asciiAlphanumeric(code) || code === 45) {
        effects.consume(code);
        tagName += lowerAsciiChar(code);
        return collectOpeningTagName;
      }
      if (tagName !== "script" && tagName !== "style" && tagName !== "svg") {
        return nok(code);
      }
      kind = tagName;
      return createStrictOpeningTagStates({
        effects,
        nok,
        allowSelfClosing: kind === "svg",
        onTagClosed: (selfClosing) => {
          if (selfClosing) {
            svgDepth = 0;
            return line1TrailingSpace;
          }
          svgDepth = kind === "svg" ? 1 : 0;
          return line1AfterOpeningTag;
        },
      })(code);
    };

    const line1AfterOpeningTag: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return line1AfterOpeningTag;
      }
      if (code === null || markdownLineEnding(code)) {
        if (self.interrupt || code === null) {
          effects.exit("htmlFlowData");
          effects.exit("htmlFlow");
          return ok(code);
        }
        isLine1 = false;
        effects.exit("htmlFlowData");
        return continuationStart(code);
      }
      return enterActiveScanner(code);
    };

    const line1TrailingSpace: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return line1TrailingSpace;
      }
      if (code === null || markdownLineEnding(code)) {
        effects.exit("htmlFlowData");
        effects.exit("htmlFlow");
        return ok(code);
      }
      return nok(code);
    };

    const onLineEndUnclosed = (code: Code): State | undefined => {
      if (isLine1) {
        if (kind === "comment") {
          if (self.interrupt || code === null) {
            effects.exit("htmlFlowData");
            effects.exit("htmlFlow");
            return ok(code);
          }
          isLine1 = false;
          effects.exit("htmlFlowData");
          return continuationStart(code);
        }
        return nok(code);
      }
      effects.exit("htmlFlowData");
      if (code === null) {
        return continuationAfter(code);
      }
      return continuationStart(code);
    };

    const onMatchedClosing = (code: Code): State | undefined => {
      if (isLine1) {
        return line1TrailingSpace(code);
      }
      return continuationClose(code);
    };

    // Comment scanner (`-->`, plus abrupt `<!-->` and `<!--->`)
    const commentAbruptOpen: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        return onMatchedClosing;
      }
      if (code === 45) {
        effects.consume(code);
        return commentAbruptDash;
      }
      return commentScan(code);
    };

    const commentAbruptDash: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        return onMatchedClosing;
      }
      if (code === 45) {
        effects.consume(code);
        return commentDash2;
      }
      return commentScan(code);
    };

    const commentScan: State = (code) => {
      if (code === null || markdownLineEnding(code)) {
        return onLineEndUnclosed(code);
      }
      if (code === 45) {
        effects.consume(code);
        return commentDash1;
      }
      effects.consume(code);
      return commentScan;
    };

    const commentDash1: State = (code) => {
      if (code === 45) {
        effects.consume(code);
        return commentDash2;
      }
      return commentScan(code);
    };

    const commentDash2: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        return onMatchedClosing;
      }
      if (code === 45) {
        effects.consume(code);
        return commentDash2;
      }
      return commentScan(code);
    };

    // Raw text tag scanner (`</script>`, `</style>`)
    const rawScan: State = (code) => {
      if (code === null || markdownLineEnding(code)) {
        return onLineEndUnclosed(code);
      }
      if (code === 60) {
        effects.consume(code);
        return rawAfterLt;
      }
      effects.consume(code);
      return rawScan;
    };

    const rawAfterLt: State = (code) => {
      if (code === 47) {
        effects.consume(code);
        matchIndex = 0;
        return rawEndTagName;
      }
      if (code === 60) {
        effects.consume(code);
        return rawAfterLt;
      }
      return rawScan(code);
    };

    const rawEndTagName: State = (code) => {
      const target = kind;
      if (asciiAlpha(code) && lowerAsciiChar(code) === target[matchIndex]) {
        effects.consume(code);
        matchIndex += 1;
        return matchIndex === target.length ? rawEndTagAfterName : rawEndTagName;
      }
      return rawScan(code);
    };

    const rawEndTagAfterName: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return rawEndTagAfterName;
      }
      if (code === 62) {
        effects.consume(code);
        return onMatchedClosing;
      }
      return rawScan(code);
    };

    // Nested SVG scanner (`<svg ...>`, `<svg .../>`, `</svg>`)
    const svgScan: State = (code) => {
      if (code === null || markdownLineEnding(code)) {
        return onLineEndUnclosed(code);
      }
      if (code === 60) {
        effects.consume(code);
        return svgAfterLt;
      }
      effects.consume(code);
      return svgScan;
    };

    const svgAfterLt: State = (code) => {
      if (code === 47) {
        effects.consume(code);
        matchIndex = 0;
        return svgCloseTagName;
      }
      if (code === 60) {
        effects.consume(code);
        return svgAfterLt;
      }
      if (code === 115 || code === 83) {
        effects.consume(code);
        matchIndex = 1;
        return svgOpenTagName;
      }
      return svgScan(code);
    };

    const svgCloseTagName: State = (code) => {
      const target = "svg";
      if (asciiAlpha(code) && lowerAsciiChar(code) === target[matchIndex]) {
        effects.consume(code);
        matchIndex += 1;
        return matchIndex === 3 ? svgCloseAfterName : svgCloseTagName;
      }
      return svgScan(code);
    };

    const svgCloseAfterName: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return svgCloseAfterName;
      }
      if (code === 62) {
        effects.consume(code);
        svgDepth -= 1;
        if (svgDepth <= 0) {
          return onMatchedClosing;
        }
        return svgScan;
      }
      return svgScan(code);
    };

    const svgOpenTagName: State = (code) => {
      const target = "svg";
      if (asciiAlpha(code) && lowerAsciiChar(code) === target[matchIndex]) {
        effects.consume(code);
        matchIndex += 1;
        return matchIndex === 3 ? svgOpenAfterName : svgOpenTagName;
      }
      return svgScan(code);
    };

    const svgOpenAfterName: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        svgDepth += 1;
        return svgScan;
      }
      if (code === 47) {
        effects.consume(code);
        return svgOpenSelfCloseSlash;
      }
      if (markdownSpace(code)) {
        effects.consume(code);
        return svgOpenAttrs;
      }
      if (code === null || markdownLineEnding(code)) {
        if (isLine1) {
          return nok(code);
        }
        inNestedSvgOpenTag = true;
        return onLineEndUnclosed(code);
      }
      return svgScan(code);
    };

    const svgOpenSelfCloseSlash: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        inNestedSvgOpenTag = false;
        return svgScan;
      }
      return svgOpenAttrs(code);
    };

    const svgOpenAttrs: State = (code) => {
      if (code === 62) {
        effects.consume(code);
        inNestedSvgOpenTag = false;
        svgDepth += 1;
        return svgScan;
      }
      if (code === 47) {
        effects.consume(code);
        return svgOpenSelfCloseSlash;
      }
      if (code === 34 || code === 39) {
        nestedQuote = code;
        effects.consume(code);
        return svgOpenAttrQuote;
      }
      if (code === 60) {
        inNestedSvgOpenTag = false;
        return svgScan(code);
      }
      if (code === null || markdownLineEnding(code)) {
        if (isLine1) {
          return nok(code);
        }
        inNestedSvgOpenTag = true;
        return onLineEndUnclosed(code);
      }
      effects.consume(code);
      return svgOpenAttrs;
    };

    const svgOpenAttrQuote: State = (code) => {
      if (code === nestedQuote) {
        effects.consume(code);
        nestedQuote = null;
        return svgOpenAttrs;
      }
      if (code === null || markdownLineEnding(code)) {
        if (isLine1) {
          nestedQuote = null;
          return nok(code);
        }
        inNestedSvgOpenTag = true;
        return onLineEndUnclosed(code);
      }
      effects.consume(code);
      return svgOpenAttrQuote;
    };

    const enterActiveScanner = (code: Code): State | undefined => {
      if (kind === "comment") return commentScan(code);
      if (kind === "svg") {
        if (!inNestedSvgOpenTag) return svgScan(code);
        return nestedQuote !== null ? svgOpenAttrQuote(code) : svgOpenAttrs(code);
      }
      return rawScan(code);
    };

    // Multi-line continuation (NEVER calls `nok`)
    const continuationStart: State = (code) =>
      effects.check(nonLazyContinuationStart, continuationStartNonLazy, continuationAfter)(code);

    const continuationStartNonLazy: State = (code) => {
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return continuationBefore;
    };

    const continuationBefore: State = (code) => {
      if (code === null || markdownLineEnding(code)) {
        return continuationStart(code);
      }
      effects.enter("htmlFlowData");
      return enterActiveScanner(code);
    };

    const continuationClose: State = (code) => {
      if (code === null || markdownLineEnding(code)) {
        effects.exit("htmlFlowData");
        return continuationAfter(code);
      }
      effects.consume(code);
      return continuationClose;
    };

    const continuationAfter: State = (code) => {
      effects.exit("htmlFlow");
      return ok(code);
    };

    return start;
  },
};

/**
 * Single-line standalone HTML tag construct (`<div>`, `</div>`, `<details><summary>`, `<img ... />`).
 * Strictly single-line: terminates at current EOL/EOF with `ok`, never swallows the following line.
 */
const standaloneHtmlTagFlow: Construct = {
  concrete: true,
  name: "standaloneHtmlTagFlow",
  resolveTo: resolveToHtmlFlow,
  tokenize(effects, ok, nok) {
    let closingTag = false;

    const start: State = (code) => {
      effects.enter("htmlFlow");
      effects.enter("htmlFlowData");
      effects.consume(code);
      closingTag = false;
      return openTagOrClose;
    };

    const openTagOrClose: State = (code) => {
      if (code === 47) {
        effects.consume(code);
        closingTag = true;
        return closeTagStart;
      }
      if (asciiAlpha(code)) {
        effects.consume(code);
        return tagName;
      }
      return nok(code);
    };

    const closeTagStart: State = (code) => {
      if (asciiAlpha(code)) {
        effects.consume(code);
        return tagName;
      }
      return nok(code);
    };

    const tagName: State = (code) => {
      if (asciiAlphanumeric(code) || code === 45) {
        effects.consume(code);
        return tagName;
      }
      if (closingTag) {
        return closeTagAfterName(code);
      }
      return createStrictOpeningTagStates({
        effects,
        nok,
        allowSelfClosing: true,
        onTagClosed: () => afterTag,
      })(code);
    };

    const closeTagAfterName: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return closeTagAfterName;
      }
      if (code === 62) {
        effects.consume(code);
        return afterTag;
      }
      return nok(code);
    };

    const afterTag: State = (code) => {
      if (markdownSpace(code)) {
        effects.consume(code);
        return afterTag;
      }
      if (code === 60) {
        effects.consume(code);
        closingTag = false;
        return openTagOrClose;
      }
      if (code === null || markdownLineEnding(code)) {
        effects.exit("htmlFlowData");
        effects.exit("htmlFlow");
        return ok(code);
      }
      return nok(code);
    };

    return start;
  },
};

/**
 * Replace CommonMark `htmlFlow` with bounded dangerous-block and single-line tag flow constructs
 * so stray wrapper tags (e.g. `<div>`) never swallow subsequent Markdown structures.
 */
export function remarkSafeHtmlFlow(this: Processor): void {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({
    disable: { null: ["htmlFlow"] },
    flow: { 60: [dangerousHtmlFlow, standaloneHtmlTagFlow] },
  });
}
