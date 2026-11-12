/** Max characters of a tool result passed back to the model; also the window size web_fetch sizes against. */
export const MAX_TOOL_RESULT_CHARS = 8000;

/** The word inside the platform marker. */
const PLATFORM_WORD = 'platform';

/**
 * Opens a note the platform itself adds to a conversation (a tool-round reminder, the wrap-up
 * instruction). Such notes sit outside every untrusted wrapper, which never lets it through.
 */
export const PLATFORM_MARK = `[${PLATFORM_WORD}]`;

/** The opening bracket of the marker in any case, with any whitespace inside the brackets. */
const PLATFORM_MARK_OPEN = new RegExp(String.raw`\[(?=\s*${PLATFORM_WORD}\s*\])`, 'gi');

/** Character reference of `[` that stands in for the marker's opening bracket in markup. */
const OPEN_BRACKET_REFERENCE = '&#91;';

/**
 * Neutralise the platform marker so untrusted text cannot pass for a platform note: the opening
 * bracket of `[platform]`, in any case and with whitespace inside the brackets, is replaced.
 * Other bracketed text is unchanged.
 * @param text - untrusted text.
 * @param openBracket - what replaces the bracket; `&#91;` by default, a JSON escape in JSON.
 * @returns the text without the marker.
 */
export function neutralisePlatformMark(text: string, openBracket = OPEN_BRACKET_REFERENCE): string {
  return text.replace(PLATFORM_MARK_OPEN, openBracket);
}

/**
 * Escape `&`, `<` and `>` so untrusted text cannot close or forge a markup envelope, then
 * neutralise the platform marker (see {@link neutralisePlatformMark}).
 * `&` is replaced first so the entities added for `<` and `>` and the marker's `&#91;` are not
 * escaped again; escaping twice turns `&#91;` into `&amp;#91;`, which never restores the marker.
 */
export function escapeMarkup(text: string): string {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return neutralisePlatformMark(escaped);
}
