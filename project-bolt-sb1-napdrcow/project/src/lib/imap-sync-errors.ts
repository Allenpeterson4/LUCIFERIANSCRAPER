export function formatImapSyncInvocationError(error: unknown): {
  message: string;
  serviceUnreachable: boolean;
} {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Could not sync this inbox.";
  const serviceUnreachable = /failed to send a request to the edge function/i.test(message);

  return {
    message: serviceUnreachable
      ? "Could not reach the inbox sync service. Check your internet connection; background sync will retry."
      : message,
    serviceUnreachable,
  };
}
