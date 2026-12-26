import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMobileQuoteMessage,
  consumePendingMobileQuote,
  extractRecentAssistantParagraphs,
  setPendingMobileQuote,
  subscribePendingMobileQuote,
  tryInsertIntoComposer,
} from "../client/mobile-quote-logic";

test("extractRecentAssistantParagraphs returns newest assistant paragraphs including short Chinese replies, skips user turns, dedupes and bounds length", () => {
  const longText = "A".repeat(200);
  const result = extractRecentAssistantParagraphs(
    [
      { role: "user", text: "User question should be ignored" },
      { role: "assistant", text: "可以\n\nSecond paragraph" },
      { role: "assistant", text: `Second paragraph\n\n${longText}` },
    ],
    { maxParagraphs: 3, maxChars: 50 },
  );
  assert.equal(result.length, 3);
  assert.equal(result[0]!.length, 50);
  assert.ok(result[0]!.endsWith("…"));
  assert.equal(result[1], "Second paragraph");
  assert.equal(result[2], "可以");
});

test("buildMobileQuoteMessage formats quote with and without comment", () => {
  assert.equal(buildMobileQuoteMessage("hello world", ""), "> hello world");
  assert.equal(
    buildMobileQuoteMessage("line 1\nline 2", "please clarify"),
    "> line 1\n> line 2\n\nplease clarify",
  );
});

test("tryInsertIntoComposer distinguishes inserted, focus-throw-still-inserted, unavailable, and error", () => {
  let inserted = "";
  const okClient = {
    composers({ agentId }: { agentId: string }) {
      assert.equal(agentId, "ag-1");
      return [
        {
          prompt: "Existing draft",
          insertText(text: string) {
            inserted = text;
          },
          focus() {
            throw new Error("sync focus failure");
          },
        },
      ];
    },
  };
  assert.deepEqual(tryInsertIntoComposer(okClient, "ag-1", "> quoted"), { status: "inserted" });
  assert.equal(inserted, "\n\n> quoted");

  assert.deepEqual(tryInsertIntoComposer({}, "ag-1", "> quoted"), { status: "unavailable" });
  assert.deepEqual(
    tryInsertIntoComposer({ composers: () => [] }, "ag-1", "> quoted"),
    { status: "unavailable" },
  );

  const errRes = tryInsertIntoComposer(
    {
      composers() {
        throw new Error("composer lookup failed");
      },
    },
    "ag-1",
    "> quoted",
  );
  assert.equal(errRes.status, "error");
});

test("pendingMobileQuote supports both cold consume and live subscription while panel stays mounted", () => {
  setPendingMobileQuote("ag-9", "  sample snippet  ");
  assert.equal(consumePendingMobileQuote("ag-9"), "sample snippet");
  assert.equal(consumePendingMobileQuote("ag-9"), null);

  const received: string[] = [];
  const unsub = subscribePendingMobileQuote("ag-9", (text) => received.push(text));
  setPendingMobileQuote("ag-9", "second quote");
  setPendingMobileQuote("ag-9", "third quote");
  unsub();
  assert.deepEqual(received, ["second quote", "third quote"]);
  assert.equal(consumePendingMobileQuote("ag-9"), null);
});
