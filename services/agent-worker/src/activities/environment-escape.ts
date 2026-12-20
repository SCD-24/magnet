const ENVIRONMENT_TAG = /<\s*(\/?)\s*your_environment\s*>/gi;

export function neutraliseEnvironmentTags(text: string): string {
  return text.replace(ENVIRONMENT_TAG, '&lt;$1your_environment&gt;');
}
