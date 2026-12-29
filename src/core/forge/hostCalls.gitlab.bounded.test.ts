import { expect, it } from "vitest";
import { CallsHeld, HostCalls } from "./hostCalls";

/**
 * Bounded check of how the app counts GitLab.com's two limits on one sign-in
 * (Dec 29, 2026: its calls held the sign-in past GitLab's minute limit and at
 * the hour's all day; docs/forge.md, "Sharing the calls that are left"). Each
 * of GitLab's answers names only the limit with the fewest calls left
 * (`Gitlab::Middleware::RackAttackHeaders`), so the app must count the other
 * limit from what that answer shows:
 *
 * 1. Every computer's calls the host's answers have shown count on both
 *    limits: the app never takes more to be left on either than those calls
 *    leave.
 * 2. No task's call goes once either limit's calls, as the answers have shown
 *    them, reach nine tenths of it.
 *
 * A call another computer makes is shown once a later answer in the same
 * window names its count: the minute's count names it on both limits, since
 * the minute lies inside the hour; the hour's count on the hour alone.
 *
 * Every case: a limit of 4 calls a minute and 9 every three minutes, both
 * heard named before, and four calls already in the hour, then every order of
 * ten events from its second minute - a task's call,
 * another computer's call the app does not hear, and twenty seconds passing -
 * run on the real class through its own fetch. The expected answers are
 * worked out from the events alone.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const LIMITS = [
  { name: "burst", limit: 4, period: MINUTE, ceiling: 3 },
  { name: "sustained", limit: 9, period: 3 * MINUTE, ceiling: 8 },
] as const;
const EVENTS = ["task", "other", "20 seconds"] as const;
type Event = (typeof EVENTS)[number];
const STEPS = 10;
const ORDERS = EVENTS.length ** STEPS;
/** The start of a three-minute window, so both limits' windows begin with the events. */
const START = Date.parse("2026-12-29T00:00:00Z");
const PATH = "/projects/7/merge_requests/1";

const orderOf = (index: number): Event[] =>
  Array.from(
    { length: STEPS },
    (_, step) => EVENTS[Math.floor(index / EVENTS.length ** step) % EVENTS.length] ?? "task",
  );

type Count = { from: number; count: number; unseen: number };

async function run(order: Event[]): Promise<string | undefined> {
  let now = START;
  const counts: Count[] = LIMITS.map(() => ({ from: 0, count: 0, unseen: 0 }));
  /** Brings each limit's window to `now`, as GitLab's clock-aligned counters do. */
  const roll = () =>
    LIMITS.forEach(({ period }, index) => {
      const from = Math.floor(now / period) * period;
      if (counts[index]?.from !== from) counts[index] = { from, count: 0, unseen: 0 };
    });
  const other = () => {
    roll();
    for (const count of counts) {
      count.count += 1;
      count.unseen += 1;
    }
  };
  const answer = (): Headers => {
    roll();
    for (const count of counts) count.count += 1;
    const left = LIMITS.map(({ limit }, index) => limit - (counts[index]?.count ?? 0));
    const named = left[0] !== undefined && left[1] !== undefined && left[1] < left[0] ? 1 : 0;
    const limit = LIMITS[named];
    const count = counts[named];
    if (!limit || !count) throw new Error("no limit");
    // The minute's count shows the other computers' calls on both limits; the hour's on its own.
    const shown = count.unseen;
    if (named === 0) for (const each of counts) each.unseen -= Math.min(each.unseen, shown);
    count.unseen = 0;
    return new Headers({
      "RateLimit-Name": limit.name,
      "RateLimit-Limit": String(Math.ceil((limit.limit * MINUTE) / limit.period)),
      "RateLimit-Observed": String(count.count),
      "RateLimit-Remaining": String(Math.max(0, limit.limit - count.count)),
      "RateLimit-Reset": String((count.from + limit.period) / SECOND),
    });
  };
  const calls = new HostCalls({ now: () => now, log: () => {} });
  const send = calls.hearing(
    "gitlab",
    () => "gitlab.com",
    "",
    (async () => new Response("[]", { headers: answer() })) as typeof fetch,
  );
  const share = calls.share(() => "gitlab.com");

  // Before the events the app has heard both limits named, as a running app has:
  // the minute's while it had the fewest left, then the hour's, in earlier windows.
  now = START - 330 * SECOND;
  other();
  other();
  await send(PATH);
  now = START - 170 * SECOND;
  for (let call = 0; call < 6; call++) other();
  now = START - 110 * SECOND;
  await send(PATH);
  // The events' hour already holds four calls, three of them another computer's that a minute's count showed.
  now = START + 10 * SECOND;
  for (let call = 0; call < 3; call++) other();
  await send(PATH);
  now = START + MINUTE;

  for (const [step, event] of order.entries()) {
    const at = order.slice(0, step + 1).join(" | ");
    if (event === "20 seconds") {
      now += 20 * SECOND;
      continue;
    }
    if (event === "other") {
      other();
      continue;
    }
    roll();
    const shown = LIMITS.map((_, index) => {
      const count = counts[index];
      return count ? count.count - count.unseen : 0;
    });
    const left = share.left("GET", PATH);
    const fewest = Math.min(...LIMITS.map(({ limit }, index) => limit - (shown[index] ?? 0)));
    if (left !== undefined && left > Math.max(0, fewest))
      return `took ${left} calls to be left where the answers show ${fewest}: ${at}`;
    let went = true;
    try {
      share.admit({ caller: "task-1", method: "GET", path: PATH, place: "GitLab" })();
    } catch (caught) {
      if (!(caught instanceof CallsHeld)) throw caught;
      went = false;
    }
    const past = LIMITS.find(({ ceiling }, index) => (shown[index] ?? 0) >= ceiling);
    if (went && past) return `a task's call went past nine tenths of the ${past.name} limit: ${at}`;
    if (went) await send(PATH);
  }
  return undefined;
}

it("counts every computer's calls on both of GitLab's limits, and holds tasks at nine tenths of either, in every order of ten events", async () => {
  let runs = 0;
  let broken: string | undefined;
  for (let index = 0; index < ORDERS && !broken; index++) {
    broken = await run(orderOf(index));
    runs += 1;
  }
  expect(broken).toBeUndefined();
  expect(runs).toBe(59_049);
});
