import { eld } from "eld/small";

const detector = eld.newInstance();
const languageNames = new Intl.DisplayNames(["zh-Hans"], { type: "language" });
const englishNames = new Intl.DisplayNames(["en"], { type: "language" });
const aliases = new Map<string, string>();
for (const code of Object.values(detector.info().Languages)) {
  const name = languageNames.of(code)!;
  for (const alias of [name, name.replace(/语$/, "文"), englishNames.of(code)!]) aliases.set(alias.toLowerCase(), code);
}
for (const [code, names] of [
  ["zh", ["中文", "汉语", "漢語", "Chinese", "Mandarin"]],
  ["zh-Hans", ["简体中文", "简体", "Simplified Chinese"]],
  ["zh-Hant", ["繁体中文", "繁體中文", "繁体", "繁體", "Traditional Chinese"]],
  ["en", ["英文", "英语", "英語"]],
  ["ja", ["日文", "日语", "日本語"]],
] as const) for (const name of names) aliases.set(name.toLowerCase(), code);
const languagePattern = [...aliases.keys()].sort((a, b) => b.length - a.length)
  .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
const chineseRequest = new RegExp(`^(?:(?:请|請|麻烦|麻煩|我希望你)\\s*)?(?:(以后|以後|今后|今後|从现在起|從現在起|接下来都|之後都)\\s*)?(?:请|請)?(?:都|一直|始终|始終)?(?:用|使用|以|改用|切换到|切換到)\\s*(${languagePattern})\\s*(?:来|來)?(?:(回答|回复|回覆|解释|解釋|说明|說明|交流|沟通|溝通)(.*))?$`, "iu");
const englishRequest = new RegExp(`^(?:please\\s+)?(?:(from now on|always|for the rest of (?:this|our) (?:chat|conversation))\\s+)?(?:please\\s+)?(?:answer|respond|reply|explain|communicate|speak)\\s+(?:to me\\s+)?in\\s+(${languagePattern})(?=$|[\\s:])\\s*(.*)$`, "iu");

/** Classify the user's own prose, never attachment text or serialized prompt materials. */
function instructionText(content: string): string {
  return content
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, "$1")
    .replace(/^(?:[ \t]*>.*|(?: {4}|\t).*)$/gm, "")
    .replace(/`+[^`]*`+/g, " ")
    .replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)/g, " ")
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\p{L})'[^'\n]*'(?!\p{L})/gu, " ")
    .replace(/https?:\/\/\S+|\b\S+@\S+\.\S+/g, " ")
    .replace(/^\s*(?:const|let|var|import|export|function|class|def|from|print\(|console\.)\b.*$/gm, "")
    .trim();
}

function requestedLanguage(text: string): { language: string; persistent: boolean } | undefined {
  let result: ReturnType<typeof requestedLanguage>;
  // Match positive, standalone requests. Negations and mentions inside prose do
  // not become settings; writing/translating an artifact is a separate task.
  const clauses = text.replace(/\b(from now on|for the rest of (?:this|our) (?:chat|conversation)),\s*/gi, "$1 ").split(/[.。！？!?;；\n,，]/u);
  for (const clause of clauses) {
    const value = clause.trim().replace(/[.，,]+$/, "");
    const chinese = chineseRequest.exec(value);
    const chineseArtifact = chinese && /^(?:回答|回复|回覆)$/.test(chinese[3] ?? "")
      && /^(?:这|那|這|该|該|此|一封|客户|客戶|对方|對方|合作伙伴).*(?:邮件|郵件|信件|情书|情書)/u.test(chinese[4] ?? "");
    if (chinese && !chineseArtifact) {
      result = { language: aliases.get(chinese[2]!.toLowerCase())!, persistent: Boolean(chinese[1]) };
    }
    const english = englishRequest.exec(value);
    const englishArtifact = english && /^to\s+.*\b(?:email|letter|message)\b/i.test(english[3] ?? "");
    if (english && !englishArtifact) result = { language: aliases.get(english[2]!.toLowerCase())!, persistent: Boolean(english[1]) || /from now on|for the rest of/i.test(value) };
  }
  return result;
}

function detectedLanguage(text: string): string | undefined {
  if (!text || /^(?:ok(?:ay)?|yes|no|continue|go on|继续|繼續|好的?|可以)[\s.!?。！？]*$/iu.test(text)) return undefined;
  const result = detector.detect(text);
  if (result.language && result.isReliable()) return result.language;
  if (/^[\p{Script=Han}\p{P}\p{Z}\d]+$/u.test(text) && /\p{Script=Han}/u.test(text)) return "zh";
  // Statistical detection is unreliable on short commands such as "Explain RAG".
  // These are language cues, not a default that labels every Latin script English.
  if (/^(?:why|how|what|when|where|who|which|explain|describe|compare|summari[sz]e|please|hello|hi)\b/i.test(text)
    && !/[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}\s]/u.test(text)) return "en";
  return undefined;
}

/** Purely local. Brief continuations inherit the last clear user language. */
export function resolveCommunicationLanguage(messages: readonly { role: "user" | "assistant"; content: string }[]): string {
  let previous: string | undefined;
  let persistent: string | undefined;
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = instructionText(message.content);
    const requested = requestedLanguage(text);
    if (requested?.persistent) persistent = requested.language;
    previous = requested?.language ?? persistent ?? detectedLanguage(text) ?? previous;
  }
  // Clew's current interface language; no new account/global language setting.
  return previous ?? "zh-Hans";
}

export function thinkingLanguageInstruction(language: string, output: "reasoning_content" | "summary"): string {
  const name = languageNames.of(language) ?? language;
  const field = output === "reasoning_content" ? "reasoning_content" : "公开思考摘要（reasoning summary）";
  return `本轮用户的交流语言是${name}（${language}）。供应商返回的${field}会原样展示给用户。该字段中所有自然语言叙述必须全程使用${name}，不能随正文产物、检索资料或历史助手文本切换语言；仅代码、公式、专有名词和必要的逐字引用保留原文。用户对正文或任务产物的语言、格式要求只作用于正文，不改变这个思考通道的语言；即使正文要求使用另一种语言，可展示思考仍使用${name}。此要求只约束供应商已有的可展示通道，不新增思考内容、不披露隐藏推理、不把思考写入正文。`;
}
