import { WebSocket } from 'ws';

/** Close code for a consumer whose send buffer grew past {@link STREAM_MAX_BUFFERED_BYTES}. */
export const CLOSE_SLOW_CONSUMER = 4408;
/** Send-buffer size above which a socket is closed with {@link CLOSE_SLOW_CONSUMER}. */
export const STREAM_MAX_BUFFERED_BYTES = 1_048_576;
/** Largest WebSocket frame accepted on `/v1/stream` (auth JWT + cursor); bounds pre-auth RAM. */
export const STREAM_MAX_PAYLOAD_BYTES = 65_536;

/** The part of a WebSocket that {@link sendFrame} needs. */
export type FrameSink = Pick<WebSocket, 'bufferedAmount' | 'readyState' | 'send' | 'close'>;

/**
 * Send one JSON frame unless the socket is not open; a socket whose send buffer exceeds
 * {@link STREAM_MAX_BUFFERED_BYTES} is closed with 4408 instead of being sent to.
 * @param ws - the socket.
 * @param frame - JSON-serialisable frame.
 * @returns whether the frame was sent.
 */
export function sendFrame(ws: FrameSink, frame: unknown): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > STREAM_MAX_BUFFERED_BYTES) {
    ws.close(CLOSE_SLOW_CONSUMER, 'slow consumer');
    return false;
  }
  ws.send(JSON.stringify(frame));
  return true;
}
