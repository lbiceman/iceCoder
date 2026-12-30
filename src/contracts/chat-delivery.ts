/** Versioned independently of UI rendering. A receipt acknowledges routing, not task completion. */
export const RECEIPT_WINDOW_MS = 30 * 60_000;
export type DeliveryState = 'accepted' | 'rejected' | 'uncertain' | 'session_changed';
export interface DeliveryKey { sessionId: string; deliveryId: string }
export interface DeliveryAck extends DeliveryKey { state: DeliveryState }
export interface DeliveryCheck extends DeliveryKey { type: 'delivery_check'; serverId: string }
export interface ChatPayload {
  type: 'message';
  content: string;
  messageId?: string;
  images?: unknown[];
  referencePaths?: string[];
  skills?: string[];
  [key: string]: unknown;
}
export type Delivery = ChatPayload & DeliveryKey & { serverId: string };
