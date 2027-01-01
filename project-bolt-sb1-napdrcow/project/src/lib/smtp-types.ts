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
  html_style_id?: string | null;
  html_source_text?: string | null;
  html_logo_url?: string | null;
  html_social_links?: Record<string, string> | null;
  html_signature_text?: string | null;
  html_footer_link_label?: string | null;
  html_footer_link_url?: string | null;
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
  original_html_template?: string | null;
  html_style_id?: string | null;
  html_source_text?: string | null;
  html_logo_url?: string | null;
  html_social_links?: Record<string, string> | null;
  html_signature_text?: string | null;
  html_footer_link_label?: string | null;
  html_footer_link_url?: string | null;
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
  status: "received" | "sending" | "sent" | "failed" | "queued";
  smtp_config_id?: string | null;
  reply_to_address?: string | null;
  received_at_address?: string | null;
  scheduled_send_at?: string | null;
  dispatch_lock_until?: string | null;
  error_detail?: string | null;
  credit_consumed?: boolean;
  sender_email: string;
  sender_name?: string | null;
  recipient_email: string;
  subject: string | null;
  body_text: string;
  body_html: string | null;
  html_style_id?: string | null;
  provider_message_id: string | null;
  in_reply_to_ids?: string[];
  references_ids?: string[];
  notification_sent_at: string | null;
  notification_error: string | null;
  read_at: string | null;
  attachments?: Array<{
    name: string;
    contentType: string;
    size: number;
    inline: boolean;
    storagePath: string;
    contentId?: string;
    signedUrl?: string;
  }>;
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
