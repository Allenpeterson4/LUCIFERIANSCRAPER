import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEmailMessageId, normalizeEmailSubject, parseEmailMessageIds } from "./message-id.ts";

test("normalizes bracketed, wrapped, and folded message IDs consistently", () => {
  const ids = parseEmailMessageIds([
    "<AbC @ Example.COM>",
    "<other@example.com>\r\n\t<last@EXAMPLE.com>",
    "plain@example.com",
  ]);

  assert.deepEqual(ids.map(normalizeEmailMessageId), [
    "abc@example.com",
    "other@example.com",
    "last@example.com",
    "plain@example.com",
  ]);
});

test("normalizes reply and forward subject prefixes for fallback matching", () => {
  assert.equal(normalizeEmailSubject("  Fwd: Re:  Quarterly   Update "), "quarterly update");
});
