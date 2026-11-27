import { render } from '@testing-library/react';
import type { RoomMember } from '@magnet/api-contract';
import { RoomMemberRow, type RoomMemberRowProps } from './RoomMemberRow';
import type { MemberView } from './roomMembersModel';

const MEMBER: RoomMember = {
  room_id: 'r1',
  agent_id: 'a',
  wake: 'mention',
  joined_at: '2026-03-01T09:00:00.000Z',
};

function props(working: boolean): RoomMemberRowProps {
  const view: MemberView = {
    agent: { id: 'a', handle: 'a-bot', status: 'active' },
    member: MEMBER,
    title: 'Agent',
    lead: false,
    working,
    unread: false,
  };
  return {
    view,
    active: true,
    readOnly: true,
    saving: false,
    rowRef: () => undefined,
    moreRef: () => undefined,
    menuOpen: false,
    onOpen: jest.fn(),
    onMore: jest.fn(),
    onKeyDown: jest.fn(),
    onFocus: jest.fn(),
  };
}

function renderRow(working: boolean) {
  return render(
    <ul>
      <RoomMemberRow {...props(working)} />
    </ul>,
  );
}

describe('RoomMemberRow avatar', () => {
  it('shows the working mark for a member working in this room', () => {
    const { container } = renderRow(true);
    expect(container.querySelector('svg.agent-avatar')).toHaveAttribute('data-state', 'working');
  });

  it('keeps the still mark for a member that is not working', () => {
    const { container } = renderRow(false);
    expect(container.querySelector('svg.agent-avatar')).not.toHaveAttribute('data-state');
  });

  it('keeps the spoken status: the avatar is decorative and "Working…" stays text', () => {
    const { container, getByText } = renderRow(true);
    expect(container.querySelector('svg.agent-avatar')).toHaveAttribute('aria-hidden', 'true');
    expect(getByText(/Working…/)).toBeInTheDocument();
  });
});
