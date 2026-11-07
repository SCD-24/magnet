import type { ConnectorPreviewTool } from '@magnet/api-contract';
import { TOOL_RISKS, type ToolRisk } from '@magnet/api-contract/tool-catalog';
import { RISK_LABELS } from '../tools/ToolCard';

/** The strictest risk class; every picker starts on it. */
export const STRICTEST_RISK: ToolRisk = TOOL_RISKS[TOOL_RISKS.length - 1];

/** Risk classes from strictest to least strict, as the picker lists them. */
const RISKS_STRICTEST_FIRST = [...TOOL_RISKS].reverse();

const SCHEMA_INDENT = 2;

/**
 * The tools that can be registered: a tool with lint findings is shown but left out.
 * @param tools - the previewed tools.
 * @returns the tools without lint findings.
 */
export function registrableTools(tools: ConnectorPreviewTool[]): ConnectorPreviewTool[] {
  return tools.filter((tool) => tool.lint_findings.length === 0);
}

/**
 * The starting risk class of each registrable tool: always the strictest.
 * @param tools - the previewed tools.
 * @returns the risk class by tool name.
 */
export function strictestClasses(tools: ConnectorPreviewTool[]): Record<string, ToolRisk> {
  return Object.fromEntries(registrableTools(tools).map((tool) => [tool.name, STRICTEST_RISK]));
}

/** Props of ToolReviewList. */
export interface ToolReviewListProps {
  tools: ConnectorPreviewTool[];
  /** The chosen risk class of each registrable tool, by name. */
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

/** Props of RiskPicker. */
export interface RiskPickerProps {
  id: string;
  name: string;
  value: ToolRisk;
  disabled: boolean;
  onChange: (risk: ToolRisk) => void;
}

/** Risk-class picker of one tool. */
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

/** The pinned description as plain text: React escapes it, whitespace is kept. */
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

/**
 * Review list of a previewed connector: each tool's pinned description verbatim, its input
 * schema, its lint state and, for a tool that can be registered, a risk-class picker.
 * @param props - the tools, the chosen classes and the change handler.
 * @returns the list.
 */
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
