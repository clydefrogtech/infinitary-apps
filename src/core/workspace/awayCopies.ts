import { readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { COPIES_AT_ONCE, inLanes } from "./lanes";
import { pathExists, worktreeAdmin } from "./worktreeLink";

/**
 * Keeps what git holds of an open task's working copy while its folder is
 * away (docs/task-record.md, "A folder that is away"). `git worktree prune`
 * forgets every worktree whose folder is not at its place, so a folder a
 * person moved off and put back would be no repository any more. Each prune
 * the app runs therefore locks those copies first, as `git worktree lock`
 * does, and unlocks them as it ends, inside the project's one queue of
 * worktree commands (`withWorktreeFiles`): no lock stands while a copy is
 * moved, parked or removed, which git refuses for a locked one.
 */

/** Whether a task still open here has its working copy at `dir`. A keeper that throws cannot tell, and the copy is held. */
export type KeepsCopy = (dir: string) => boolean | Promise<boolean>;

/** By the folder each keeper's own copies are in, whose word on a copy there is the only one asked; each opened once per prune. */
const keepers = new Map<string, () => KeepsCopy>();

/** Places whose copy the app itself took away, or is about to make again. */
const letGo = new Set<string>();

// i18n-exempt: git's own reason for a lock, which only `git worktree list` shows
const REASON = "Infinitary: this task's folder is away";

/** `open` is called as each prune starts, so what one answer read serves the prune's other copies. */
export function keepAwayCopies(copiesDir: string, open: () => KeepsCopy): void {
  keepers.set(resolve(copiesDir), open);
}

/** Keeps the copies `folders` names, read once, when the prune first meets a copy whose folder is away. */
export function keepsFolders(folders: () => readonly string[]): KeepsCopy {
  let places: Promise<Set<string>> | undefined;
  return async (dir) => {
    places ??= placesOf(folders);
    return (await places).has(dir);
  };
}

/** The copy at `cwd` goes for good, though its task may still be open: the next prune forgets it. */
export async function letGoOf(cwd: string): Promise<void> {
  letGo.add(await placeOf(cwd));
}

/** Lets go of a copy a start makes anew, unless a checkout stands there, which the start may refuse to replace. */
export async function letGoIfAway(cwd: string): Promise<void> {
  if (!(await pathExists(join(cwd, ".git")))) await letGoOf(cwd);
}

/** A copy stands at `cwd` again, so its folder's next absence is a person's doing. */
export async function copyStands(cwd: string): Promise<void> {
  letGo.delete(await placeOf(cwd));
}

/** `letGoOf` did not end in the copy going: one still at `cwd`, a disk mounted over it included, is an open task's to keep again. */
export async function guardIfStanding(cwd: string): Promise<void> {
  if (await pathExists(cwd)) await copyStands(cwd);
}

/** Runs a prune of the repository whose git folder is `common` with the open tasks' away copies locked. */
export async function holdingAwayCopies<T>(common: string, prune: () => Promise<T>): Promise<T> {
  await dropHolds(common);
  try {
    const asked = await Promise.all(
      [...keepers].map(async ([dir, open]) => ({ dir: await placeOf(dir), keeps: open() })),
    );
    await inLanes(await entriesOf(common), COPIES_AT_ONCE, async (entry) => {
      if (!(await isHeld(entry, asked))) return;
      // One a person locked is kept by that lock, which stays theirs.
      await writeFile(join(entry, "locked"), `${REASON}\n`, { flag: "wx" }).catch(
        (caught: NodeJS.ErrnoException) => {
          if (caught.code !== "EEXIST" && caught.code !== "ENOENT") throw caught;
        },
      );
    });
    return await prune();
  } finally {
    await dropHolds(common);
  }
}

/** Removes the locks a prune left when the app was stopped inside it. */
export async function dropHolds(common: string): Promise<void> {
  await inLanes(await entriesOf(common), COPIES_AT_ONCE, async (entry) => {
    const lock = join(entry, "locked");
    const reason = await readFile(lock, "utf8").catch(() => "");
    if (reason.trim() === REASON) await rm(lock, { force: true });
  });
}

async function entriesOf(common: string): Promise<string[]> {
  const holder = join(common, "worktrees");
  const names = await readdir(holder).catch(() => []);
  return names.map((name) => join(holder, name));
}

type Asked = { dir: string; keeps: KeepsCopy };

async function isHeld(entry: string, asked: readonly Asked[]): Promise<boolean> {
  const link = (await readFile(join(entry, "gitdir"), "utf8").catch(() => "")).trim();
  if (!link) return false;
  // Git writes the link relative to its own folder under `worktree.useRelativePaths`.
  const folder = dirname(resolve(entry, link));
  const place = await placeOf(folder);
  if (letGo.has(place) || (await standsAs(folder, entry))) return false;
  const own = asked.find(({ dir }) => dir === dirname(place));
  for (const { keeps } of own ? [own] : asked) {
    const kept = await Promise.resolve()
      .then(() => keeps(place))
      .catch(() => true);
    if (kept) return true;
  }
  return false;
}

/** Another worktree at the copy's place leaves the copy's own data unclaimed, and git prunes it as a duplicate. */
async function standsAs(folder: string, entry: string): Promise<boolean> {
  const admin = await worktreeAdmin(folder);
  if (!admin) return false;
  const [at, own] = await Promise.all([realpath(admin).catch(() => admin), realpath(entry)]);
  return at === own;
}

/** One spelling per place: git writes real paths and the app's own can pass through a link. The folder itself may be away. */
async function placeOf(path: string): Promise<string> {
  const full = resolve(path);
  return join(await realHolder(dirname(full)), basename(full));
}

/** `placeOf` each of these, each folder they are in read once: a home's open tasks mostly share one. */
async function placesOf(folders: () => readonly string[]): Promise<Set<string>> {
  const all = folders().map((folder) => resolve(folder));
  const holders = [...new Set(all.map((full) => dirname(full)))];
  const real = await inLanes(holders, COPIES_AT_ONCE, realHolder);
  const at = new Map(holders.map((holder, index) => [holder, real[index] ?? holder]));
  return new Set(all.map((full) => join(at.get(dirname(full)) ?? dirname(full), basename(full))));
}

function realHolder(holder: string): Promise<string> {
  return realpath(holder).catch(() => holder);
}
