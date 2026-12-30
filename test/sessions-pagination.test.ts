import { describe, expect, it } from "bun:test";
import { collectConversationEntries } from "../src/runtime/sessions.js";

function fakeConversation(total: number) {
  const all = Array.from({ length: total }, (_, i) => ({ id: i + 1, kind: "pi.user", model: [] }));
  const calls: unknown[] = [];
  const conv = {
    entries: async (query: { order?: string; minEntryId?: number; maxEntryId?: number }, limit: number) => {
      calls.push({ ...query, limit });
      let items = all.slice();
      if (query.minEntryId !== undefined) items = items.filter((e) => e.id >= query.minEntryId!);
      if (query.maxEntryId !== undefined) items = items.filter((e) => e.id <= query.maxEntryId!);
      if (query.order === "descending") items = items.slice().reverse();
      return { items: items.slice(0, limit), cursor: undefined };
    },
  };
  return { conv, calls };
}

describe("collectConversationEntries pagination", () => {
  it("reads past page boundaries (long chats > 500 entries) instead of freezing on the first page", async () => {
    const { conv, calls } = fakeConversation(1200);
    const items = await collectConversationEntries(conv as never, {} as never);
    expect(items.length).toBe(1200);
    expect(Number(items[0]!.id)).toBe(1);
    expect(Number(items[items.length - 1]!.id)).toBe(1200);
    expect(calls.length).toBe(3);
    expect((calls[1] as { minEntryId?: number }).minEntryId).toBe(501);
    expect((calls[2] as { minEntryId?: number }).minEntryId).toBe(1001);
  });

  it("starts from the last seen message (minEntryId) and returns newer entries only", async () => {
    const { conv } = fakeConversation(1200);
    const items = await collectConversationEntries(conv as never, {} as never, { minEntryId: 1001 });
    expect(items.length).toBe(200);
    expect(Number(items[0]!.id)).toBe(1001);
    const mid = await collectConversationEntries(conv as never, {} as never, { minEntryId: 501, maxEntries: 700 });
    expect(mid.length).toBe(700);
    expect(Number(mid[0]!.id)).toBe(501);
  });
});
