import { outputWritten } from "./commandResult.js";

const tasks = new Map<string, () => Promise<void>>();
let running: Promise<unknown> = Promise.resolve();

export function afterAnswer(key: string, task: () => Promise<void>): void {
  tasks.set(key, task);
}

/** One run for every way a command ends, so none cuts another's short; a failure never changes the answer. */
export async function runAfterAnswer(): Promise<void> {
  const due = [...tasks.values()];
  tasks.clear();
  if (due.length)
    running = running.then(outputWritten).then(() => Promise.allSettled(due.map((task) => task())));
  await running;
}
