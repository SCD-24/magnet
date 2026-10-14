/** Input to the per-task workflow. */
export interface TaskWorkflowInput {
  taskId: string;
  userId: string;
  ownerAgentId: string;
  mode: 'normal' | 'proactive';
}

/**
 * Durable per-task workflow (stub). Must remain deterministic: no node imports.
 * @param _input - task workflow input (unused for now).
 * @returns a placeholder result.
 */
export async function taskWorkflow(
  _input: TaskWorkflowInput,
): Promise<{ status: 'not_implemented' }> {
  void _input;
  return { status: 'not_implemented' };
}
