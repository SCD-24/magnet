/**
 * Pinned reference to an uploaded chat attachment: mirrors `AttachmentRef` of runtime-contracts.
 * Bytes never travel in a message; readers fetch them by path, version and hash.
 */
export interface AttachmentRef {
  path: string;
  version: number;
  sha256: string;
  name: string;
  mediaType: string;
  size: number;
  /** Set only on pasted-text attachments; the media type is then exactly 'text/plain'. */
  source?: 'paste';
}

/** Body of POST /v1/messages. `text` may be empty when `attachments` holds at least one file. */
export interface PostMessageInput {
  threadId: string;
  text: string;
  targetAgentId?: string;
  attachments?: AttachmentRef[];
  /** A side question (`/btw`): answered apart from the thread. Refused with 409 `thread_archived`. */
  side?: boolean;
}
