export interface AttachmentRef {
  path: string;
  version: number;
  sha256: string;
  name: string;
  mediaType: string;
  size: number;
  source?: 'paste';
}

export interface PostMessageInput {
  threadId: string;
  text: string;
  targetAgentId?: string;
  attachments?: AttachmentRef[];
  side?: boolean;
}
