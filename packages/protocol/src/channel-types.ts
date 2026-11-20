export type ChannelProvider = 'google_chat' | 'microsoft_teams';

export interface ChannelRef {
  provider: ChannelProvider;
  externalChannelId: string;
  threadId?: string;
  messageName?: string;
}

export interface NormalizedMessageEvent {
  kind: 'message';
  provider: ChannelProvider;
  externalChannelId: string;
  externalUserId: string;
  userEmail?: string;
  userDisplayName?: string;
  threadId?: string;
  messageId: string;
  text: string;
  isDm: boolean;
  isMention: boolean;
  receivedAt: string;
  rawEventType?: string;
}

export interface NormalizedCardActionEvent {
  kind: 'card_action';
  provider: ChannelProvider;
  externalChannelId: string;
  externalUserId: string;
  userEmail?: string;
  userDisplayName?: string;
  threadId?: string;
  messageId: string;
  actionName: string;
  parameters: Record<string, string>;
  formInputs: Record<string, string[]>;
  isDm: boolean;
  receivedAt: string;
  rawEventType?: string;
}

export type NormalizedChannelEvent =
  | NormalizedMessageEvent
  | NormalizedCardActionEvent;

export interface CardButton {
  label: string;
  actionName: string;
  parameters?: Record<string, string>;
  style?: 'primary' | 'secondary' | 'danger';
  opensDialog?: boolean;
}

export interface ChannelCardPayload {
  title: string;
  subtitle?: string;
  bodyMarkdown: string;
  statusBadge?: string;
  fields?: Array<{ label: string; value: string }>;
  links?: Array<{ label: string; url: string }>;
  buttons?: CardButton[];
  imageUrl?: string;
}

export interface PostedMessageRef {
  provider: ChannelProvider;
  externalChannelId: string;
  messageId: string;
  threadId?: string;
}

export interface ChannelAdapter {
  readonly provider: ChannelProvider;
  postText(
    target: { externalChannelId: string; threadId?: string },
    text: string,
  ): Promise<PostedMessageRef>;
  postCard(
    target: { externalChannelId: string; threadId?: string },
    card: ChannelCardPayload,
  ): Promise<PostedMessageRef>;
  updateCardStatus(
    target: PostedMessageRef,
    card: ChannelCardPayload,
  ): Promise<void>;
}
