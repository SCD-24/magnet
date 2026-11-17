/**
 * The tag neutraliser of the `<your_environment>` block: keeps stored text from closing or
 * reopening the block. A leaf: it imports nothing from this folder.
 */

/** An opening or closing `<your_environment>` tag, any case, with stray whitespace. */
const ENVIRONMENT_TAG = /<\s*(\/?)\s*your_environment\s*>/gi;

/**
 * Neutralise `<your_environment>` and `</your_environment>` tags in the user's guidance so it
 * cannot close or reopen the block. The rest is the user's own instruction and stays as written.
 */
export function neutraliseEnvironmentTags(text: string): string {
  return text.replace(ENVIRONMENT_TAG, '&lt;$1your_environment&gt;');
}
