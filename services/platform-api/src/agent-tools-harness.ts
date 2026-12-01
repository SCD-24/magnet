/** Fake tool registry rows and grants for the agent tools tests. */

export interface FakeTool {
  owner: string | null;
  kind: string;
  status: string;
  lintStatus: string;
  name: string;
  description: string;
  riskClasses: Record<string, string>;
}

/** Tools by `${id}@${version}`; a null owner is the shared catalogue. */
export const tools = new Map<string, FakeTool>();

/** A grant of `actions` of one tool version. */
export const grant = (toolId: string, version = 2, actions = ['read']) => ({
  tool_id: toolId,
  version,
  actions,
});

/** An approved shared tool, with `over` applied. */
export function tool(over: Partial<FakeTool> = {}): FakeTool {
  return {
    owner: null,
    kind: 'http',
    status: 'approved',
    lintStatus: 'passed',
    name: 'Mailer',
    description: 'Send email',
    riskClasses: { read: 'low', send: 'high' },
    ...over,
  };
}

/** Grants of `n` actions in all, at most 30 to a tool, each tool registered. */
export function grantsOf(n: number) {
  return Array.from({ length: Math.ceil(n / 30) }, (_, i) => {
    const actions = Array.from({ length: Math.min(30, n - i * 30) }, (_, j) => `a${j}`);
    const riskClasses = Object.fromEntries(actions.map((a) => [a, 'low']));
    tools.set(`T${i}@1`, tool({ riskClasses }));
    return grant(`T${i}`, 1, actions);
  });
}
