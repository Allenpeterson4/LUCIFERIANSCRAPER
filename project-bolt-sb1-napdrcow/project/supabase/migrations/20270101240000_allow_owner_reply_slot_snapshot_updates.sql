GRANT UPDATE (original_html_template)
ON TABLE public.email_message_threads
TO authenticated;

DROP POLICY IF EXISTS "owners_update_email_message_thread_html_snapshot"
ON public.email_message_threads;

CREATE POLICY "owners_update_email_message_thread_html_snapshot"
ON public.email_message_threads
FOR UPDATE
TO authenticated
USING (user_id = auth.uid())
WITH CHECK (user_id = auth.uid());
