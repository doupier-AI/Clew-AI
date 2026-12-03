import type { Processor } from "unified";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    latexMath: "latexMath";
    latexMathSequence: "latexMathSequence";
    latexMathData: "latexMathData";
  }
}

/** Parse LaTeX delimiters before Markdown escapes, retaining original positions.
 * As a text construct, this never runs inside code or link destinations. */
export function remarkLatexMath(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({
    text: {
      92: {
        name: "latexMath",
        tokenize(effects, ok, nok) {
          let closingCode = 0;
          const start: typeof ok = (code) => {
            effects.enter("latexMath");
            effects.enter("latexMathSequence");
            effects.consume(code);
            return opening;
          };
          const opening: typeof ok = (code) => {
            if (code !== 40 && code !== 91) return nok(code);
            closingCode = code === 40 ? 41 : 93;
            effects.consume(code);
            effects.exit("latexMathSequence");
            return content;
          };
          const content: typeof ok = (code) => {
            // An unfinished streamed formula remains ordinary Markdown until closed.
            if (code === null) return nok(code);
            if (code === -5 || code === -4 || code === -3) {
              effects.enter("lineEnding");
              effects.consume(code);
              effects.exit("lineEnding");
              return content;
            }
            if (code === 92) {
              return effects.attempt({
                tokenize(closeEffects, success, failure) {
                  const backslash: typeof success = (next) => {
                    closeEffects.enter("latexMathSequence");
                    closeEffects.consume(next);
                    return delimiter;
                  };
                  const delimiter: typeof success = (next) => {
                    if (next !== closingCode) return failure(next);
                    closeEffects.consume(next);
                    closeEffects.exit("latexMathSequence");
                    return success;
                  };
                  return backslash;
                },
              }, closed, startData)(code);
            }
            return startData(code);
          };
          const closed: typeof ok = (code) => {
            effects.exit("latexMath");
            return ok(code);
          };
          const startData: typeof ok = (code) => {
            effects.enter("latexMathData");
            effects.consume(code);
            return code === 92 ? escapedData : mathData;
          };
          const mathData: typeof ok = (code) => {
            if (code === null || code === 92 || code === -5 || code === -4 || code === -3) {
              effects.exit("latexMathData");
              return content(code);
            }
            effects.consume(code);
            return mathData;
          };
          const escapedData: typeof ok = (code) => {
            if (code === null || code === -5 || code === -4 || code === -3) return mathData(code);
            // Consume escaped pairs together: \\ followed by ) or ] is not a closer.
            effects.consume(code);
            return mathData;
          };
          return start;
        },
      },
    },
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      latexMath(token) {
        this.enter({ type: "inlineMath", value: "" }, token);
        this.buffer();
      },
    },
    exit: {
      latexMathData(token) {
        this.config.enter.data!.call(this, token);
        this.config.exit.data!.call(this, token);
      },
      latexMath(token) {
        const raw = this.sliceSerialize(token);
        const value = this.resume();
        const node = this.stack[this.stack.length - 1];
        this.exit(token);
        if (node?.type !== "inlineMath") return;
        node.value = value;
        node.data = {
          hName: "code",
          hProperties: { className: ["language-math", raw[1] === "[" ? "math-display" : "math-inline"] },
          hChildren: [{ type: "text", value: node.value }],
        };
      },
    },
  });
}
