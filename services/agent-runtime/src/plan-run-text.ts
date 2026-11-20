const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const LOW_SURROGATE_FIRST = 0xdc00;
const LOW_SURROGATE_LAST = 0xdfff;
const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

/**
 * Text a VM sent, made safe for a jsonb value: NUL removed, every lone UTF-16 surrogate replaced
 * by U+FFFD.
 * @param text - the VM's text.
 * @returns the text jsonb accepts.
 */
export function cleanText(text: string): string {
  return text.replaceAll('\0', '').replace(LONE_SURROGATE, '\ufffd');
}

/**
 * A value as the JSON text of a jsonb parameter, every string in it made safe by `cleanText`.
 * @param value - the value to send.
 * @returns the JSON text.
 */
export function jsonbText(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'string' ? cleanText(v) : v));
}

/**
 * The last `max` UTF-16 units of the cleaned text, without a surrogate pair cut in half.
 * @param text - the VM's text.
 * @param max - the most units kept.
 * @returns the cleaned tail.
 */
export function cleanTail(text: string, max: number): string {
  const tail = cleanText(text).slice(-max);
  const first = tail.charCodeAt(0);
  return first >= LOW_SURROGATE_FIRST && first <= LOW_SURROGATE_LAST ? tail.slice(1) : tail;
}

/**
 * The first `max` UTF-16 units of the cleaned text, without a surrogate pair cut in half.
 * @param text - the VM's text.
 * @param max - the most units kept.
 * @returns the cleaned head.
 */
export function cleanHead(text: string, max: number): string {
  const head = cleanText(text).slice(0, max);
  const last = head.charCodeAt(head.length - 1);
  return last >= HIGH_SURROGATE_FIRST && last <= HIGH_SURROGATE_LAST ? head.slice(0, -1) : head;
}
