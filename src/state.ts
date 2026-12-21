import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore, FileWorkflowRunStore, createWorkflowCheckpointer } from "@future-agi/omega-core";
import type { RuntimeJournalOptions } from "@future-agi/omega-core";

/**
 * The crash-safe state under `.state/`: a `FileWorkflowRunStore` plus the
 * checkpointer built on it. A workflow run with `{ threadId: runId,
 * checkpointer }` saves every round to the store as it happens, so after the
 * process is killed, running the same workflow with the same `runId` resumes
 * from the last saved round instead of starting over.
 */
export function openState(dir = ".state"): {
  store: FileWorkflowRunStore;
  checkpointer: ReturnType<typeof createWorkflowCheckpointer>;
} {
  mkdirSync(dir, { recursive: true });
  const store = new FileWorkflowRunStore(join(dir, "workflow-runs.json"));
  return { store, checkpointer: createWorkflowCheckpointer({ store }) };
}

/**
 * The crew workflow's durable, file-backed tool journal, kept beside the run
 * store under `.state/` and keyed by one logical run (`runId`, the workflow
 * thread id, stable across restarts): a tool step that already finished is
 * replayed from the journal after a restart instead of running again.
 */
export function toolJournal(dir = ".state", runId: string): RuntimeJournalOptions {
  mkdirSync(dir, { recursive: true });
  return { store: new FileOmegaDurableTaskJournalStore(join(dir, "tool-journal.json")), runId };
}
