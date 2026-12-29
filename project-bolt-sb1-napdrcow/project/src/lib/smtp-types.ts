export interface SmtpConfig {
  id: string;
  user_id: string;
  host: string;
  port: number;
  username: string;
  password: string;
  encryption: string;
  from_email: string;
  from_name: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface EmailMessage {
  id: string;
  user_id: string;
  subject: string;
  body: string;
  format: "text" | "html";
  recipient_type: string;
  created_at: string;
  updated_at: string;
}

export interface CampaignQueueItem {
  id: string;
  user_id: string;
  message_id: string;
  smtp_config_id: string;
  recipients: string[];
  status: string;
  total_sent: number;
  total_failed: number;
  batch_size: number;
  next_batch_at: string | null;
  last_batch_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EmailMessageThread {
  id: string;
  user_id: string;
  campaign_queue_id: string | null;
  message_id: string | null;
  smtp_config_id: string | null;
  recipient_email: string;
  sender_email: string;
  subject: string;
  body: string;
  format: "text" | "html";
  status: string;
  reply_to_address: string;
  provider_message_id: string | null;
  sent_at: string | null;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
}

export interface EmailMessageReply {
  id: string;
  thread_id: string;
  user_id: string;
  direction: "inbound" | "outbound";
  status: "received" | "sending" | "sent" | "failed";
  sender_email: string;
  recipient_email: string;
  subject: string | null;
  body_text: string;
  body_html: string | null;
  provider_message_id: string | null;
  notification_sent_at: string | null;
  notification_error: string | null;
  read_at: string | null;
  created_at: string;
}

export interface EmailMessageEvent {
  id: string;
  thread_id: string;
  event_type: string;
  detail: string | null;
  occurred_at: string;
}

export interface SmtpSendResponse {
  success: boolean;
  sent?: number;
  failed?: number;
  total?: number;
  errors?: string[];
  message: string;
  error?: string;
}

export interface QueueProcessResponse {
  success: boolean;
  sent?: number;
  failed?: number;
  total_sent?: number;
  total_failed?: number;
  total_recipients?: number;
  is_complete?: boolean;
  next_batch_at?: string | null;
  message: string;
  error?: string;
}
