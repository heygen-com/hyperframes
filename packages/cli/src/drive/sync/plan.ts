import type { IndexEntry, LocalFile, Plan, RemoteFile } from "./types.js";

export function planSync(
  local: ReadonlyMap<string, Pick<LocalFile, "hash">>,
  index: Readonly<Record<string, IndexEntry>>,
  remote: ReadonlyMap<string, RemoteFile>,
): Plan {
  const plan: Plan = {
    upload: [],
    download: [],
    conflicts: [],
    remoteChanged: [],
    deletes: [],
    adopt: [],
    remoteRemoved: [],
    forget: [],
  };
  const paths = new Set([...local.keys(), ...Object.keys(index), ...remote.keys()]);
  for (const path of [...paths].sort()) {
    classify(plan, path, local.get(path), index[path], remote.get(path));
  }
  return plan;
}

// fallow-ignore-next-line complexity
function classify(
  plan: Plan,
  path: string,
  here: Pick<LocalFile, "hash"> | undefined,
  known: IndexEntry | undefined,
  there: RemoteFile | undefined,
): void {
  const localChanged = !!here && (!known || here.hash !== known.hash);
  const remoteChanged = !!there && (!known || there.rev !== known.rev);
  if (here && there) {
    if (here.hash === there.hash) {
      if (!known || known.rev !== there.rev || known.hash !== there.hash) plan.adopt.push(path);
    } else if (localChanged && remoteChanged) {
      plan.conflicts.push(path);
      plan.remoteChanged.push(path);
    } else if (localChanged) plan.upload.push(path);
    else plan.download.push(path);
  } else if (here) {
    if (!known) plan.upload.push(path);
    else if (localChanged) {
      plan.upload.push(path);
      plan.remoteChanged.push(path);
    } else plan.remoteRemoved.push(path);
  } else if (there) {
    if (!known) plan.download.push(path);
    else if (remoteChanged) {
      plan.download.push(path);
      plan.remoteChanged.push(path);
    } else {
      plan.download.push(path);
      plan.deletes.push(path);
    }
  } else if (known) plan.forget.push(path);
}

const pad = (n: number): string => String(n).padStart(2, "0");

export function conflictName(path: string, when: Date): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const stamp =
    `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ` +
    `${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
  return `${dir}${stem} (conflict ${stamp})${ext}`;
}
