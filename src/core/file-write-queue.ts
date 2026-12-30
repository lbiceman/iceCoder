/** Serialize the complete read / modify / write, and retire idle paths even after errors. */
const tails = new Map<string, Promise<void>>();

export function enqueueFileWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const run = (tails.get(file) ?? Promise.resolve()).then(task);
  const cleanup = () => { if (tails.get(file) === tail) tails.delete(file); };
  const tail: Promise<void> = run.then(cleanup, cleanup);
  tails.set(file, tail);
  return run;
}
