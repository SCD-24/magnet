/** Input for a single agent step activity. */
export interface StepActivityInput {
  taskId: string;
  userId: string;
}

/**
 * Placeholder Temporal activity that will execute one agent step.
 * @param input - the task and user the step runs for.
 * @returns a not-implemented marker.
 */
export async function runAgentStep(
  input: StepActivityInput,
): Promise<{ status: 'not_implemented' }> {
  void input;
  return { status: 'not_implemented' };
}
