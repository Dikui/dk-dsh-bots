import { jsonrepair } from "jsonrepair";
import { checkShownView, VIEW_BYTE_LIMIT } from "./core/index.js";
import { compileDeepUiLang } from "./lang/index.js";
import {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  isDeepViewFenceLanguage,
  isDeepViewHtmlFenceLanguage
} from "./fence-languages.js";
function fenceHead(body) {
  let pos = 0;
  while (pos < body.length) {
    const nl = body.indexOf("\n", pos);
    const end = nl === -1 ? body.length : nl;
    let i = pos;
    while (i < end && (body[i] === " " || body[i] === "	" || body[i] === "\r")) i += 1;
    if (i < end && body[i] !== "#" && !(body[i] === "/" && body[i + 1] === "/")) {
      return body.slice(i, Math.min(body.length, i + 128));
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return "";
}
function compileDeepUi(body, final = false, owner) {
  const head = fenceHead(body);
  if (head.startsWith("{")) return compileDeepUiJson(body, final);
  if (/^[A-Za-z_]\w*\s*=/.test(head)) return compileDeepUiLang(body, final, owner);
  return compileDeepUiJson(body, final);
}
function compileDeepUiJson(body, final) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    if (!final) return { state: "partial" };
    if (body.length > 4 * VIEW_BYTE_LIMIT) return { state: "invalid", error: "JSON: the body is too large to repair" };
    try {
      payload = JSON.parse(jsonrepair(body));
    } catch {
      const message = error instanceof Error ? error.message : String(error);
      return { state: "invalid", error: `JSON: ${message}` };
    }
  }
  const record = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : void 0;
  const sent = record && Object.hasOwn(record, "view") ? record.view : payload;
  const title = record && Object.hasOwn(record, "view") ? record.title : void 0;
  const shown = checkShownView(title, sent);
  return "error" in shown ? { state: "invalid", error: shown.error } : { state: "complete", shown };
}
const OPEN = /(^|\n)(`{3,}|~{3,})([^\r\n`~]*)(?:\n|$)/g;
function closeFence(source, from, marker) {
  const pattern = new RegExp(`(^|\\n)${marker[0]}{${marker.length},}[ \\t]*(?:\\n|$)`, "g");
  pattern.lastIndex = from;
  const match = pattern.exec(source);
  if (!match) return void 0;
  return { at: match.index + match[1].length, next: pattern.lastIndex };
}
function nextFence(source, from) {
  OPEN.lastIndex = from;
  const match = OPEN.exec(source);
  if (!match) return void 0;
  const at = match.index + match[1].length;
  return { at, marker: match[2], language: match[3].trim(), contentStart: at + match[0].length - match[1].length };
}
function parseDeepUi(source) {
  const parts = [];
  let offset = 0;
  let cursor = 0;
  const markdown = (end) => {
    if (end <= offset) return;
    parts.push({ kind: "markdown", key: `m-${offset}`, text: source.slice(offset, end) });
    offset = end;
  };
  while (cursor < source.length) {
    const start = nextFence(source, cursor);
    if (!start || start.at >= source.length) break;
    if (!isDeepViewFenceLanguage(start.language)) {
      const closed = closeFence(source, start.contentStart, start.marker);
      if (!closed) break;
      cursor = closed.next > start.contentStart && source[closed.next - 1] === "\n" ? closed.next - 1 : closed.next;
      continue;
    }
    markdown(start.at);
    const close = closeFence(source, start.contentStart, start.marker);
    if (!close) {
      parts.push({ kind: "markdown", key: `m-${start.at}`, text: source.slice(start.at) });
      return parts;
    }
    const body = source.slice(start.contentStart, close.at);
    const compiled = compileDeepUi(body, true);
    parts.push(compiled.state === "complete" ? { kind: "view", key: `v-${start.at}`, text: body, shown: compiled.shown } : { kind: "markdown", key: `m-${start.at}`, text: source.slice(start.at, close.next) });
    offset = close.next;
    cursor = close.next > start.contentStart && source[close.next - 1] === "\n" ? close.next - 1 : close.next;
  }
  markdown(source.length);
  return parts;
}
export {
  DEEP_VIEW_FENCE_LANGUAGES,
  DEEP_VIEW_HTML_FENCE_LANGUAGES,
  compileDeepUi,
  isDeepViewFenceLanguage,
  isDeepViewHtmlFenceLanguage,
  parseDeepUi
};
