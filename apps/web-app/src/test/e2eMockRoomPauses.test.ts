/**
 * Guards the Playwright mock's room pause routes against drifting from the contract: what they
 * answer must parse, and GET /v1/rooms/:id must carry the pause in force as RoomDetail does.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CreateRoomPauseResult, ResumeRoomPauseResult } from '@magnet/api-contract';
import { ORIGIN } from '../../e2e/mock/http.js';
import { handleRooms, resetRooms } from '../../e2e/mock/rooms.js';
import { RoomDetail } from '../roomsApi';

const ROOM_PATH = '/v1/rooms/e2e-room-launch';

/** Calls the rooms handler; resolves with the recorded status and parsed JSON body. */
function call(method: string, path: string) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
        return res;
      },
      end: (chunk?: string) => resolve({ status, body: chunk ? JSON.parse(chunk) : undefined }),
    };
    const req = Object.assign([Buffer.from('')], { method }) as unknown as IncomingMessage;
    handleRooms(req, res as unknown as ServerResponse, new URL(`${ORIGIN}${path}`));
  });
}

async function activePause() {
  return RoomDetail.parse((await call('GET', ROOM_PATH)).body).active_pause;
}

beforeEach(() => resetRooms());

describe('e2e mock room pauses', () => {
  it('pause once, show in RoomDetail and resume once, in the contract shapes', async () => {
    const made = CreateRoomPauseResult.parse((await call('POST', `${ROOM_PATH}/pauses`)).body);
    expect(made.alreadyPaused).toBe(false);
    const again = (await call('POST', `${ROOM_PATH}/pauses`)).body;
    expect(again).toEqual({ pause: made.pause, alreadyPaused: true });
    expect(await activePause()).toEqual(made.pause);
    const resume = `${ROOM_PATH}/pauses/${made.pause.correlationId}/resume`;
    const done = ResumeRoomPauseResult.parse((await call('POST', resume)).body);
    expect(done).toEqual({ resumedAgentIds: [], skippedAgentIds: [], alreadyResumed: false });
    expect(await activePause()).toBeNull();
    expect((await call('POST', resume)).body).toMatchObject({ alreadyResumed: true });
  });

  it('refuses an archived room and an unknown one', async () => {
    const archived = await call('POST', '/v1/rooms/e2e-room-retro/pauses');
    expect(archived).toEqual({
      status: 409,
      body: { code: 'room_archived', message: 'room is archived' },
    });
    expect((await call('POST', '/v1/rooms/nope/pauses')).status).toBe(404);
  });
});
