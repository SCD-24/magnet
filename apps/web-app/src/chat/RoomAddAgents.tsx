import { useEffect, useRef, useState } from 'react';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { agentTitle, type MemberAgent } from './roomMembersModel';

export interface RoomAddAgentsProps {
  candidates: MemberAgent[];
  places: number;
  onAdd: (agentIds: string[]) => Promise<unknown>;
  onBack: () => void;
}

function OptionText({ agent }: { agent: MemberAgent }) {
  return (
    <>
      <AgentAvatar agent={agent} />
      <span className="room-member-text">
        <span className="room-member-handle">{formatHandle(agent.handle)}</span>
        <span className="room-member-title">{agentTitle(agent)}</span>
      </span>
    </>
  );
}

interface OptionProps {
  agent: MemberAgent;
  checked: boolean;
  disabled: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
  onToggle: () => void;
}

function Option({ agent, checked, disabled, inputRef, onToggle }: OptionProps) {
  return (
    <label className="room-add-option">
      <input
        ref={inputRef}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby="room-add-places"
        onChange={onToggle}
      />
      <OptionText agent={agent} />
    </label>
  );
}

function useChecked(places: number) {
  const [checked, setChecked] = useState<string[]>([]);
  const toggle = (id: string): void =>
    setChecked((cur) => (cur.includes(id) ? cur.filter((c) => c !== id) : [...cur, id]));
  return { checked, toggle, left: places - checked.length };
}

function Helper({ left, places }: { left: number; places: number }) {
  return (
    <p id="room-add-places" className="room-members-helper" aria-live="polite">
      {`${String(left)} of ${String(places)} places left`}
    </p>
  );
}

function Candidates(props: {
  candidates: MemberAgent[];
  places: number;
  checked: string[];
  toggle: (id: string) => void;
  first: React.Ref<HTMLInputElement>;
}) {
  const { candidates, places, checked, toggle, first } = props;
  const left = places - checked.length;
  return (
    <>
      <Helper left={left} places={places} />
      {candidates.map((agent, index) => (
        <Option
          key={agent.id}
          agent={agent}
          checked={checked.includes(agent.id)}
          disabled={!checked.includes(agent.id) && left <= 0}
          inputRef={index === 0 ? first : undefined}
          onToggle={() => toggle(agent.id)}
        />
      ))}
    </>
  );
}

function useSubmit(checked: string[], onAdd: RoomAddAgentsProps['onAdd'], onBack: () => void) {
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    setBusy(true);
    await onAdd(checked);
    onBack();
  };
  return { busy, submit };
}

export function RoomAddAgents({ candidates, places, onAdd, onBack }: RoomAddAgentsProps) {
  const { checked, toggle } = useChecked(places);
  const { busy, submit } = useSubmit(checked, onAdd, onBack);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="room-add">
      <fieldset className="room-add-fieldset" disabled={busy}>
        <legend className="room-add-legend">Add agents</legend>
        <Candidates {...{ candidates, places, checked, toggle, first }} />
      </fieldset>
      <div className="room-add-actions">
        <button
          type="button"
          className="button button-primary"
          disabled={checked.length === 0 || busy}
          onClick={() => void submit()}
        >
          Add
        </button>
      </div>
    </div>
  );
}
