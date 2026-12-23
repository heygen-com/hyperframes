const tasks = new Map<string, () => Promise<void>>();
let running: Promise<unknown> = Promise.resolve();

/** Runs `task` once the command's output is out; one per `key`. */
export function afterAnswer(key: string, task: () => Promise<void>): void {
  tasks.set(key, task);
}

/** One run for every way a command ends, so none cuts another's short; a failure never changes the answer. */
export async function runAfterAnswer(): Promise<void> {
  const due = [...tasks.values()];
  tasks.clear();
  running = running.then(() => Promise.allSettled(due.map((task) => task())));
  await running;
}
