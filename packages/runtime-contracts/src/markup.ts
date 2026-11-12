/** Max characters of a tool result passed back to the model; also the window size web_fetch sizes against. */
export const MAX_TOOL_RESULT_CHARS = 8000;

/**
 * Escape `&`, `<` and `>` so untrusted text cannot close or forge a markup envelope.
 * `&` is replaced first so the entities added for `<` and `>` are not escaped again.
 */
export function escapeMarkup(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
