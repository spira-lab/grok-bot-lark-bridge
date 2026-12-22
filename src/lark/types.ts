export type LarkEventEnvelope = {
  schema?: string;
  type?: string;
  challenge?: string;
  token?: string;
  encrypt?: string;
  header?: {
    event_id?: string;
    token?: string;
    create_time?: string;
    event_type?: string;
    app_id?: string;
  };
  event?: Record<string, unknown>;
};

export type NormalizedMessage = {
  kind: "message";
  eventId: string;
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  threadId: string | null;
  rootId: string | null;
  senderOpenId: string;
  senderType: string;
  text: string;
  mentionedBot: boolean;
  mentionAll: boolean;
  createTimeMs: number;
};

export type LarkImageUpload = {
  bytes: Buffer;
  filename: string;
  contentType: string;
};

export type LarkHistoryQuery = {
  chatId: string;
  threadId: string | null;
  limit: number;
};

export type LarkHistoryMessage = {
  messageId: string;
  senderId: string;
  senderType: string;
  text: string;
  createTimeMs: number;
};

export type LarkThreadMessage = {
  messageId: string;
  rootId: string;
  parentId: string;
  threadId: string;
  chatId: string;
  msgType: string;
  createTime: string;
  senderId: string;
  senderType: string;
  text: string;
  imageKeys: string[];
  fileKeys: string[];
};

export type LarkThreadList = {
  messages: LarkThreadMessage[];
  hasMore: boolean;
};

export type LarkResource = {
  bytes: Buffer;
  contentType: string;
};

export type LarkResourceType = "image" | "file";

export type LarkClient = {
  replyText(
    messageId: string,
    text: string,
    replyInThread: boolean,
    mentionUserIds?: readonly string[],
  ): Promise<string[]>;
  sendText(
    chatId: string,
    text: string,
    threadId?: string | null,
    mentionUserIds?: readonly string[],
  ): Promise<string[]>;
  replyImage(messageId: string, imageKey: string, replyInThread: boolean): Promise<string>;
  sendImage(chatId: string, imageKey: string): Promise<string>;
  uploadImage(input: LarkImageUpload): Promise<string>;
  addReaction(messageId: string, emojiType: string): Promise<void>;
  listRecentMessages(query: LarkHistoryQuery): Promise<LarkHistoryMessage[]>;
  listThreadMessages(threadId: string, limit: number): Promise<LarkThreadList>;
  downloadMessageResource(messageId: string, fileKey: string, type: LarkResourceType): Promise<LarkResource>;
};
