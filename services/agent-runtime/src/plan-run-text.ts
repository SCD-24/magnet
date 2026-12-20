const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const LOW_SURROGATE_FIRST = 0xdc00;
const LOW_SURROGATE_LAST = 0xdfff;
const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

export function cleanText(text: string): string {
  return text.replaceAll('\0', '').replace(LONE_SURROGATE, '\ufffd');
}

export function jsonbText(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? cleanText(v) : v));
}

export function cleanTail(text: string, max: number): string {
  const tail = cleanText(text).slice(-max);
  const first = tail.charCodeAt(0);
  return first >= LOW_SURROGATE_FIRST && first <= LOW_SURROGATE_LAST ? tail.slice(1) : tail;
}

export function cleanHead(text: string, max: number): string {
  const head = cleanText(text).slice(0, max);
  const last = head.charCodeAt(head.length - 1);
  return last >= HIGH_SURROGATE_FIRST && last <= HIGH_SURROGATE_LAST ? head.slice(0, -1) : head;
}
