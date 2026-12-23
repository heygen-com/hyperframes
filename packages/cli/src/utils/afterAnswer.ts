const tasks = new Map<string, () => Promise<void>>();

/** Runs `task` once the command's output is out; one per `key`. */
export function afterAnswer(key: string, task: () => Promise<void>): void {
  tasks.set(key, task);
}

/** A failure here never changes a command that has already answered. */
export async function runAfterAnswer(): Promise<void> {
  const due = [...tasks.values()];
  tasks.clear();
  await Promise.allSettled(due.map((task) => task()));
}
