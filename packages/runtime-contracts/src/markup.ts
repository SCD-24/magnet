export const MAX_TOOL_RESULT_CHARS = 8000;

const PLATFORM_WORD = 'platform';

export const PLATFORM_MARK = `[${PLATFORM_WORD}]`;

const PLATFORM_MARK_OPEN = new RegExp(String.raw`\[(?=\s*${PLATFORM_WORD}\s*\])`, 'gi');

const OPEN_BRACKET_REFERENCE = '&#91;';

export function neutralisePlatformMark(text: string, openBracket = OPEN_BRACKET_REFERENCE): string {
  return text.replace(PLATFORM_MARK_OPEN, openBracket);
}

export function escapeMarkup(text: string): string {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return neutralisePlatformMark(escaped);
}
