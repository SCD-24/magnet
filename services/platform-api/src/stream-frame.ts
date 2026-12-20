import { WebSocket } from 'ws';

export const CLOSE_SLOW_CONSUMER = 4408;
export const STREAM_MAX_BUFFERED_BYTES = 1_048_576;
export const STREAM_MAX_PAYLOAD_BYTES = 65_536;

export type FrameSink = Pick<WebSocket, 'bufferedAmount' | 'readyState' | 'send' | 'close'>;

export function sendFrame(ws: FrameSink, frame: unknown): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > STREAM_MAX_BUFFERED_BYTES) {
    ws.close(CLOSE_SLOW_CONSUMER, 'slow consumer');
    return false;
  }
  ws.send(JSON.stringify(frame));
  return true;
}
