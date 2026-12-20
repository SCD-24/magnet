import type { ConnectorPreviewTool } from '@magnet/api-contract';
import { TOOL_RISKS, type ToolRisk } from '@magnet/api-contract/tool-catalog';
import { RISK_LABELS } from '../tools/ToolCard';

export const STRICTEST_RISK: ToolRisk = TOOL_RISKS[TOOL_RISKS.length - 1];

const RISKS_STRICTEST_FIRST = [...TOOL_RISKS].reverse();

const SCHEMA_INDENT = 2;

export function registrableTools(tools: ConnectorPreviewTool[]): ConnectorPreviewTool[] {
  return tools.filter((tool) => tool.lint_findings.length === 0);
}

export function strictestClasses(tools: ConnectorPreviewTool[]): Record<string, ToolRisk> {
  return Object.fromEntries(registrableTools(tools).map((tool) => [tool.name, STRICTEST_RISK]));
}

export interface ToolReviewListProps {
  tools: ConnectorPreviewTool[];
  classes: Record<string, ToolRisk>;
  disabled: boolean;
  onChange: (name: string, risk: ToolRisk) => void;
}

function LintState({ findings }: { findings: string[] }) {
  if (findings.length === 0) return <p className="system-description">Lint: no findings</p>;
  return (
    <div className="field-error">
      <p>{`Lint: ${String(findings.length)} finding${findings.length === 1 ? '' : 's'}`}</p>
      <ul>
        {findings.map((finding, index) => (
          <li key={index}>{finding}</li>
        ))}
      </ul>
      <p>This tool will be left out until the server fixes it.</p>
    </div>
  );
}

export interface RiskPickerProps {
  id: string;
  name: string;
  value: ToolRisk;
  disabled: boolean;
  onChange: (risk: ToolRisk) => void;
}

export function RiskPicker({ id, name, value, disabled, onChange }: RiskPickerProps) {
  return (
    <div className="field">
      <label htmlFor={id}>{`Risk class for ${name}`}</label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as ToolRisk)}
      >
        {RISKS_STRICTEST_FIRST.map((risk) => (
          <option key={risk} value={risk}>
            {RISK_LABELS[risk]}
          </option>
        ))}
      </select>
    </div>
  );
}

function Schema({ schema }: { schema: Record<string, unknown> }) {
  return (
    <details>
      <summary>Input schema</summary>
      <pre className="connector-schema">
        <code>{JSON.stringify(schema, null, SCHEMA_INDENT)}</code>
      </pre>
    </details>
  );
}

export function Description({ text }: { text: string }) {
  return (
    <p className="system-description" style={{ whiteSpace: 'pre-wrap' }}>
      {text}
    </p>
  );
}

interface ToolReviewItemProps extends Omit<ToolReviewListProps, 'tools'> {
  tool: ConnectorPreviewTool;
  index: number;
}

function ToolReviewItem({ tool, index, classes, disabled, onChange }: ToolReviewItemProps) {
  const headingId = `review-tool-${String(index)}`;
  const value = classes[tool.name];
  const rest = { disabled, onChange: (risk: ToolRisk) => onChange(tool.name, risk) };
  return (
    <li>
      <section className="system-card" aria-labelledby={headingId}>
        <h3 id={headingId} className="system-card-title">
          {tool.name}
        </h3>
        <Description text={tool.description} />
        <Schema schema={tool.input_schema} />
        <LintState findings={tool.lint_findings} />
        {value && (
          <RiskPicker
            id={`review-risk-${String(index)}`}
            name={tool.name}
            value={value}
            {...rest}
          />
        )}
      </section>
    </li>
  );
}

export function ToolReviewList(props: ToolReviewListProps) {
  const { tools, ...rest } = props;
  if (tools.length === 0) return <p className="settings-help">This server lists no tools.</p>;
  return (
    <ul className="connector-review" aria-label="Tools to review">
      {tools.map((tool, index) => (
        <ToolReviewItem key={tool.name} tool={tool} index={index} {...rest} />
      ))}
    </ul>
  );
}
