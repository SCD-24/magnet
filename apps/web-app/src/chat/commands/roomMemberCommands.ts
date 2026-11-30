import { formatHandle } from '../handle';
import { agentTitle } from '../roomMembersModel';
import {
  attempt,
  confirmAction,
  namedAgent,
  namedMember,
  refreshRoom,
  roomCommand,
} from './roomCommandSupport';
import type { CommandArgs, RoomCommandContext } from './types';

async function invite(ctx: RoomCommandContext, args: CommandArgs): Promise<void> {
  const agent = namedAgent(ctx, args, '/invite @handle');
  if (!agent) return;
  const name = formatHandle(agent.handle);
  if (ctx.members.some((member) => member.id === agent.id)) {
    return ctx.notify({ title: `${name} is already in this room` });
  }
  if (agent.status === 'archived') {
    return ctx.notify({ title: `${name} is archived and cannot be invited`, tone: 'error' });
  }
  await attempt(ctx, `Couldn't invite ${name}`, async () => {
    await ctx.api.putRoomMember(ctx.room.id, agent.id, 'mention');
    ctx.notify({ title: `${name} added` });
    await refreshRoom(ctx);
  });
}

function remove(ctx: RoomCommandContext, args: CommandArgs): void {
  const agent = namedMember(ctx, args, '/remove @handle');
  if (!agent) return;
  const name = formatHandle(agent.handle);
  confirmAction(ctx, {
    title: `Remove ${name} from this room?`,
    body: 'It stops receiving messages here. You can invite it again.',
    label: `Remove ${name}`,
    failTitle: `Couldn't remove ${name}`,
    apply: async () => {
      await ctx.api.removeRoomMember(ctx.room.id, agent.id);
      ctx.notify({ title: `${name} removed` });
      await refreshRoom(ctx);
    },
  });
}

function members(ctx: RoomCommandContext): void {
  if (ctx.members.length === 0) return ctx.notify({ title: 'This room has no agents' });
  const items = ctx.members.map((agent) => {
    const lead = agent.id === ctx.room.lead_agent_id ? ' (lead)' : '';
    return { label: formatHandle(agent.handle), detail: `${agentTitle(agent)}${lead}` };
  });
  ctx.notify({ title: `Members (${String(items.length)})`, items });
}

async function lead(ctx: RoomCommandContext, args: CommandArgs): Promise<void> {
  const agent = namedMember(ctx, args, '/lead @handle');
  if (!agent) return;
  const name = formatHandle(agent.handle);
  const { id, version, lead_agent_id: current } = ctx.room;
  if (current === agent.id) return ctx.notify({ title: `${name} is already the lead` });
  await attempt(ctx, `Couldn't make ${name} the lead`, async () => {
    ctx.onRoomChange(await ctx.api.updateRoom(id, version, { lead_agent_id: agent.id }));
    ctx.notify({ title: `${name} is now the lead` });
  });
}

/** /invite, /remove, /members and /lead. */
export const roomMemberCommands = [
  roomCommand(
    { name: 'invite', argsHint: '@handle', description: 'Add an agent to this room' },
    invite,
  ),
  roomCommand(
    { name: 'remove', argsHint: '@handle', description: 'Remove an agent from this room' },
    remove,
  ),
  roomCommand({ name: 'members', description: 'List the agents in this room' }, members),
  roomCommand(
    { name: 'lead', argsHint: '@handle', description: 'Make a member the room lead' },
    lead,
  ),
];
