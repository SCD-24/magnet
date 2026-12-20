export interface FakeTool {
  owner: string | null;
  kind: string;
  status: string;
  lintStatus: string;
  name: string;
  description: string;
  riskClasses: Record<string, string>;
}

export const tools = new Map<string, FakeTool>();

export const grant = (toolId: string, version = 2, actions = ['read']) => ({
  tool_id: toolId,
  version,
  actions,
});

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

export function grantsOf(n: number) {
  return Array.from({ length: Math.ceil(n / 30) }, (_, i) => {
    const actions = Array.from({ length: Math.min(30, n - i * 30) }, (_, j) => `a${j}`);
    const riskClasses = Object.fromEntries(actions.map((a) => [a, 'low']));
    tools.set(`T${i}@1`, tool({ riskClasses }));
    return grant(`T${i}`, 1, actions);
  });
}
