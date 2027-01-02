import * as disk from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { homeProjectWorkspace } from "../homeProjectGit";
import { appPathsFor } from "../paths";
import type { TaskService } from "../tasks/taskService";
import { dropHolds, holdingAwayCopies } from "./awayCopies";
import { renewRegistration } from "./worktreeRegistration";

/**
 * What holds a project's queue of worktree commands while it reads every
 * working copy, in a project with many, on a home with many open tasks: every
 * merge and start in the project waits behind it. Counted as
 * work, never in milliseconds: how often it reads the task record, and how
 * many turns of the main thread its file reads wait for one after another,
 * since a busy app's turns are what made one prune take ten minutes.
 */

const COPIES = 200;
const TASKS = 1_000;

const io = vi.hoisted(() => {
  vi.resetModules();
  return { turns: 0, refuses: "" };
});

// Each call answers on the main thread's next turn, along with every other call waiting then.
vi.mock("node:fs/promises", async (load) => {
  const real = await load<typeof import("node:fs/promises")>();
  const fs = await import("node:fs");
  let turn: Promise<void> | undefined;
  const nextTurn = () => {
    turn ??= new Promise((resolve) =>
      setImmediate(() => {
        turn = undefined;
        io.turns++;
        resolve();
      }),
    );
    return turn;
  };
  const inTurn =
    <A extends unknown[], R>(answer: (...args: A) => R) =>
    async (...args: A): Promise<R> => {
      await nextTurn();
      if (io.refuses !== "" && args[0] === io.refuses) throw new Error("the disk refused");
      return answer(...args);
    };
  return {
    ...real,
    access: inTurn(fs.accessSync),
    readdir: inTurn(fs.readdirSync),
    readFile: inTurn(fs.readFileSync),
    realpath: inTurn(fs.realpathSync),
    rm: inTurn(fs.rmSync),
    stat: inTurn(fs.statSync),
    writeFile: inTurn(fs.writeFileSync),
  };
});

// Git's part of a renewal, which starts no process here: a new registration for the folder it names.
vi.mock("./git", async (load) => ({
  ...(await load<typeof import("./git")>()),
  git: async (repo: string, args: string[]) => {
    const fresh = args.at(-2) ?? "";
    if (args[1] !== "add") return "head";
    const admin = join(repo, ".git", "worktrees", basename(fresh));
    for (const dir of [fresh, admin]) disk.mkdirSync(dir);
    disk.writeFileSync(join(admin, "gitdir"), `${join(fresh, ".git")}\n`);
    disk.writeFileSync(join(fresh, ".git"), `gitdir: ${admin}\n`);
    return "";
  },
  withWorktreeFiles: (repo: string, _what: string, run: (common: string) => unknown) =>
    run(join(repo, ".git")),
}));

beforeEach(() => {
  io.refuses = "";
});

/** A home whose first copies stand, whose next are away with their task open, and whose last are away with it closed. */
function home() {
  const paths = appPathsFor(scratchDir("infinitary-many-copies-"));
  const common = join(scratchDir("infinitary-many-project-"), ".git");
  const ids = Array.from({ length: COPIES }, (_, index) => `task${index}`);
  const stands = ids.slice(0, 80);
  const away = ids.slice(80, 160);
  for (const id of ids) {
    const [copy, admin] = [join(paths.worktreesDir, id), join(common, "worktrees", id)];
    disk.mkdirSync(admin, { recursive: true });
    disk.writeFileSync(join(admin, "gitdir"), `${join(copy, ".git")}\n`);
    if (!stands.includes(id)) continue;
    disk.mkdirSync(copy, { recursive: true });
    disk.writeFileSync(join(copy, ".git"), `gitdir: ${admin}\n`);
  }
  const others = Array.from({ length: TASKS - 160 }, (_, index) => `other${index}`);
  const open = [...others, ...stands, ...away].map((id) => ({
    worktreeDir: join(paths.worktreesDir, id),
  }));
  const listLive = vi.fn(() => open);
  homeProjectWorkspace(
    paths,
    () => [],
    () => ({ listLive }) as unknown as TaskService,
    () => {
      throw new Error("no prune reads the projects");
    },
  );
  const locked = () =>
    disk
      .globSync(join(common, "worktrees", "*", "locked"))
      .map((lock) => basename(join(lock, "..")))
      .sort();
  return { common, copies: paths.worktreesDir, away: away.sort(), listLive, locked };
}

it("reads the open tasks once for a whole prune, and waits for fewer turns than it has copies", async () => {
  const { common, away, listLive, locked } = home();
  io.turns = 0;
  const held = await holdingAwayCopies(common, async () => locked());
  expect(held).toEqual(away);
  expect(locked()).toEqual([]);
  expect(listLive).toHaveBeenCalledTimes(1);
  expect(io.turns).toBeLessThan(COPIES);
});

it("waits for a few turns, not one for each copy, before a move or removal", async () => {
  const { common } = home();
  io.turns = 0;
  await dropHolds(common);
  expect(io.turns).toBeLessThan(COPIES / 4);
});

it("leaves no lock behind when one cannot be written", async () => {
  const { common, away, locked } = home();
  io.refuses = join(common, "worktrees", away[0] ?? "", "locked");
  const prune = vi.fn(async () => {});
  await expect(holdingAwayCopies(common, prune)).rejects.toThrow("the disk refused");
  expect(prune).not.toHaveBeenCalled();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(locked()).toEqual([]);
});

it("waits for fewer turns than there are copies as one returned to the pool is registered anew", async () => {
  const { common, copies } = home();
  const copy = join(copies, "task0");
  io.turns = 0;
  await renewRegistration(copy, join(copies, "slot-1"), dirname(common), common, () => false);
  expect(io.turns).toBeLessThan(COPIES);
  const left = disk.readdirSync(join(common, "worktrees"));
  expect(left).toContain("slot-1");
  expect(left).not.toContain("task0");
  expect(left).toHaveLength(COPIES);
});
