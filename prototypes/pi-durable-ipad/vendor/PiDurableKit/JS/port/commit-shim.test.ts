// Smoke test for the 1.8 port's HostStorage.commit bridge. Swift's CustomStorage.commit takes every batch in one
// call and returns a CommitResult carrying one sequence number per durable batch; the bridge replays those receipts.
// This drives a real Session through that shape, with MemoryStorage standing in for the Swift side.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { contextOf } from "../src/bridge/core.ts";

/** src/bridge/storage.ts's HostStorage.commit: every batch in one call, receipts replayed before resolving. */
class BatchedStorage {
	inner = new MemoryStorage();

	async commit(batches, receive, context) {
		const seqs = [];
		const result = await this.inner.commit(
			batches,
			(index, seq) => {
				seqs[index] = seq;
			},
			context,
		);
		// What Swift hands back as { stored, seqs }: replayed in order, before the Session starts its next commit.
		for (const [index, seq] of seqs.entries()) receive(index, seq);
		return result;
	}
	mintId() {
		return this.inner.mintId();
	}
	conversation(...args) {
		return this.inner.conversation(...args);
	}
	scanConversations(...args) {
		return this.inner.scanConversations(...args);
	}
	entry(...args) {
		return this.inner.entry(...args);
	}
	findLatestHeadMarker(...args) {
		return this.inner.findLatestHeadMarker(...args);
	}
	scanEntries(...args) {
		return this.inner.scanEntries(...args);
	}
	task(...args) {
		return this.inner.task(...args);
	}
	scanTasks(...args) {
		return this.inner.scanTasks(...args);
	}
	submission(...args) {
		return this.inner.submission(...args);
	}
	scanSubmissions(...args) {
		return this.inner.scanSubmissions(...args);
	}
	submissionByRequest(...args) {
		return this.inner.submissionByRequest(...args);
	}
	findDocument(...args) {
		return this.inner.findDocument(...args);
	}
	document(...args) {
		return this.inner.document(...args);
	}
	scanDocuments(...args) {
		return this.inner.scanDocuments(...args);
	}
	close(context) {
		return this.inner.close(context);
	}
}

test("a Session commits through a batch-at-once Storage and accepts CommitResult", async () => {
	const context = contextOf(undefined);
	const session = createSession(new BatchedStorage());
	const conversation = await session.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
	assert.ok(conversation !== undefined);
	const entryId = await session.commit(
		(tx) =>
			tx.appendEntry(conversation.id, {
				kind: "app.note",
				model: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
				data: {},
			}),
		context,
	);
	assert.ok(entryId !== undefined);
	await session.close(context);
});

test("a refused batch comes back as CommitResult.refused, not a throw", async () => {
	const context = contextOf(undefined);
	const storage = new BatchedStorage();
	const first = await storage.commit([[{ type: "conversation", value: { id: 7 } }]], () => {}, context);
	assert.equal(first.kind, "stored");
	// The same ID twice is what Durable itself refuses; the bridge turns it into CommitResult.refused.
	const second = await storage.commit([[{ type: "conversation", value: { id: 7 } }]], () => {}, context);
	assert.equal(second.kind, "refused");
	assert.equal(second.stored, 0);
	await storage.close(context);
});
