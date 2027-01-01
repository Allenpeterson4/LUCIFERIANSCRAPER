export function formatImapSyncInvocationError(error: unknown): {
  message: string;
  serviceUnreachable: boolean;
} {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "Could not sync this inbox.";
  const responseStatus = error instanceof Error && "context" in error && error.context instanceof Response
    ? error.context.status
    : null;
  const serviceUnreachable = error instanceof Error &&
    (error.name === "FunctionsFetchError" ||
      error.name === "FunctionsRelayError" ||
      [502, 503, 504].includes(responseStatus ?? 0)) ||
    /failed to send a request to the edge function/i.test(message);

  return {
    message: serviceUnreachable
      ? "The inbox sync service is temporarily unavailable. Background sync will retry."
      : message,
    serviceUnreachable,
  };
}
