/**
 * Retention for the turn journal: the rows a purge deletes from the SQLite file.
 *
 * pi-durable 1.8 has no way to delete an entry, a conversation or a document: it only retires documents. So a purge
 * is two steps. First a pi-durable commit (turns.ts `#tombstone`): the conversation leaves the index, its turn documents
 * are retired, the finished jobs' documents are retired and leave the jobs index, and a purge record is written. Then
 * this function deletes the rows themselves on a second connection to the same file (WAL), in one SQL transaction:
 * the conversation's entries and its own row, the retired turn documents and their revisions, and each finished job's
 * conversation with its entries, submissions, tasks, documents and anything those tasks owned. Then the purge record is
 * dropped. A crash between the steps leaves the record, and startup runs this again; every statement is a DELETE by id,
 * so a second run deletes nothing.
 */
import { DatabaseSync } from "node:sqlite";
import type { Session } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { JobDoc, JobsIndexDoc } from "../agent/jobs.ts";
import { DirectoryDoc } from "../agent/orchestrator.ts";
import type { Purge, Shredder } from "./turns.ts";

const list = (ids: readonly (number | string)[]): string => ids.map(() => "?").join(",");

/**
 * The concierge's single-turn utility conversations (`u.answer`, `u.classify`: the iPad's plain-text path runs on
 * `u.answer`) are reset before every turn and never read before their latest reset. Everything before that reset is
 * deleted: the guest's words of earlier plain-text turns do not outlive the next turn. Runs with every purge, every
 * sweep and after each plain-text turn.
 */
const compactIn = (db: DatabaseSync, utilities: number[]): Record<string, number> => {
  const out = { utilityEntries: 0, utilitySubmissions: 0, utilityTasks: 0 };
  for (const conv of utilities) {
    const head = db.prepare("SELECT max(id) AS head FROM entries WHERE conversation_id = ? AND head IS NOT NULL").get(conv) as { head: number | null } | undefined;
    if (!head || head.head === null) continue;
    out.utilityEntries += Number(db.prepare("DELETE FROM entries WHERE conversation_id = ? AND id < ?").run(conv, head.head).changes);
    out.utilitySubmissions += Number(db.prepare("DELETE FROM submissions WHERE conversation_id = ? AND id < ? AND status IN ('done', 'unanswered')").run(conv, head.head).changes);
    const tasks = db.prepare("SELECT id FROM tasks WHERE conversation_id = ? AND id < ? AND status = 'terminal'").all(conv, head.head).map((r) => Number(r.id));
    if (tasks.length) {
      const docs = db.prepare(`SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN (${list(tasks)})`).all(...tasks).map((r) => Number(r.id));
      if (docs.length) {
        db.prepare(`DELETE FROM document_revisions WHERE document_id IN (${list(docs)})`).run(...docs);
        db.prepare(`DELETE FROM documents WHERE id IN (${list(docs)})`).run(...docs);
      }
      out.utilityTasks += Number(db.prepare(`DELETE FROM tasks WHERE id IN (${list(tasks)})`).run(...tasks).changes);
    }
  }
  return out;
};

const utilityConversations = async (session: Session): Promise<number[]> => {
  const directory = await session.snapshot(DirectoryDoc, BACKGROUND_CONTEXT).catch(() => undefined);
  return Object.entries(directory?.conversations ?? {}).filter(([key]) => key.startsWith("u.")).map(([, id]) => Number(id));
};

/** Compact the utility conversations on their own (the sweep, and after a plain-text turn). */
export const compactUtilities = async (storePath: string, session: Session): Promise<Record<string, number>> => {
  const utilities = await utilityConversations(session);
  if (!utilities.length) return {};
  const db = new DatabaseSync(storePath, { timeout: 5000 });
  db.exec("PRAGMA secure_delete = ON");
  try {
    db.exec("BEGIN IMMEDIATE");
    const out = compactIn(db, utilities);
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* not in a transaction */ }
    throw error;
  } finally {
    db.close();
  }
};

export const sqliteShredder = (storePath: string, session: Session): Shredder => async (purge: Purge, jobConversations: number[]) => {
  // The jobs leave pi-durable's own view first (their index entry, their document retired), so no cached read finds them.
  if (jobConversations.length) {
    const gone = new Set(jobConversations);
    await session.commit(async (tx) => {
      const index = await tx.doc(JobsIndexDoc);
      const ids = Object.entries(index.jobs).filter(([, conv]) => gone.has(Number(conv))).map(([id]) => id);
      if (ids.length) {
        const rest = { ...index.jobs };
        for (const id of ids) delete rest[id];
        index.jobs = rest;
        index.order = index.order.filter((id) => !ids.includes(id));
      }
      for (const conv of gone) {
        try { await tx.retireDoc(JobDoc, conv as never); } catch { /* already retired or never written */ }
      }
    }, BACKGROUND_CONTEXT);
  }
  const utilities = await utilityConversations(session);
  const db = new DatabaseSync(storePath, { timeout: 5000 });
  // Deleted content is overwritten on this connection, not left in free pages.
  db.exec("PRAGMA secure_delete = ON");
  const counts: Record<string, number> = { entries: 0, conversations: 0, documents: 0, revisions: 0, tasks: 0, submissions: 0 };
  try {
    db.exec("BEGIN IMMEDIATE");
    // Every conversation to delete: the turn journal's own, each finished job's, and whatever their tasks or they own.
    const conversations = new Set<number>([...(purge.id > 0 ? [purge.id] : []), ...jobConversations]);
    const tasks = new Set<number>();
    for (let round = 0; round < 6; round++) {
      const before = conversations.size + tasks.size;
      const convs = [...conversations];
      if (convs.length) {
        for (const row of db.prepare(`SELECT id FROM tasks WHERE conversation_id IN (${list(convs)})`).all(...convs)) tasks.add(Number(row.id));
        for (const row of db.prepare(`SELECT id FROM conversations WHERE owner_conversation_id IN (${list(convs)})`).all(...convs)) conversations.add(Number(row.id));
      }
      const ts = [...tasks];
      if (ts.length) for (const row of db.prepare(`SELECT id FROM conversations WHERE owner_task_id IN (${list(ts)})`).all(...ts)) conversations.add(Number(row.id));
      if (conversations.size + tasks.size === before) break;
    }
    const convs = [...conversations], ts = [...tasks];
    // Documents: the retired turn documents of this conversation (by key), and every document scoped to a deleted conversation or task.
    const docIds = new Set<number>();
    const keys = purge.turns.flatMap((t) => [t, JSON.stringify(t)]);
    if (keys.length) {
      for (const row of db.prepare(`SELECT id FROM documents WHERE kind = 'bellbot.turn' AND key_value IN (${list(keys)})`).all(...keys)) docIds.add(Number(row.id));
    }
    if (convs.length) for (const row of db.prepare(`SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (${list(convs)})`).all(...convs)) docIds.add(Number(row.id));
    if (ts.length) for (const row of db.prepare(`SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN (${list(ts)})`).all(...ts)) docIds.add(Number(row.id));
    const docs = [...docIds];
    const del = (sql: string, ids: number[]): number => (ids.length ? Number(db.prepare(sql.replace("?*", list(ids))).run(...ids).changes) : 0);
    counts.revisions = del("DELETE FROM document_revisions WHERE document_id IN (?*)", docs);
    counts.documents = del("DELETE FROM documents WHERE id IN (?*)", docs);
    counts.entries = del("DELETE FROM entries WHERE conversation_id IN (?*)", convs);
    counts.submissions = del("DELETE FROM submissions WHERE conversation_id IN (?*)", convs);
    counts.tasks = del("DELETE FROM tasks WHERE id IN (?*)", ts);
    counts.conversations = del("DELETE FROM conversations WHERE id IN (?*)", convs);
    Object.assign(counts, compactIn(db, utilities));
    db.exec("COMMIT");
    // Move the deletion into the main file now (a passive checkpoint never waits on pi-durable's connection).
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* busy: the next automatic checkpoint does it */ }
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* not in a transaction */ }
    throw error;
  } finally {
    db.close();
  }
  return counts;
};
