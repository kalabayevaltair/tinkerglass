// Progress and remaining time of an install, update, try or restart, from what is measured
// (upload bytes per second, the goggles' own clock for the UI start, the settle wait tgd logs)
// and from what is fixed (the contract's health_check_s). Only the short host round trips use
// typical durations. Unknown stays unknown: `remainingS` is null until it can be told.
import { device } from "#core/contract.ts";
import type { Step } from "#core/install.ts";
import type { SessionProgress } from "#core/session.ts";

export type StepKey = "check" | "prepare" | "upload" | "commit" | "start" | "health";

export const STEPS: { key: StepKey; label: string }[] = [
  { key: "check", label: "Check the goggles" },
  { key: "prepare", label: "Prepare" },
  { key: "upload", label: "Upload the mods" },
  { key: "commit", label: "Install" },
  { key: "start", label: "Start the mods" },
  { key: "health", label: "Check the mods stay up" },
];

/** Seconds the short steps usually take (a few shell round trips each); `finish` comes after
 *  the health check (removing the old version, boot start). */
export const TYPICAL = { check: 3, prepare: 1, commit: 3, start: 3, finish: 3 } as const;
const HEALTH_S = device.limits.health_check_s;
const SETTLE_S = device.limits.ui_settle_s;
/** the session is polled once a second: the result shows up to a second after it happened */
const POLL_S = 1;

export interface Timeline {
  /** the steps this operation has: an install all of them, a restart start and health */
  steps: StepKey[];
  startedAt: number;
  step: Step | null;
  stepAt: number;
  upload: { done: number; total: number; firstAt: number | null; firstDone: number };
  /** bytes the upload will have, before it starts (from the bundle) */
  totalHint: number | null;
  /** bytes per second of an earlier upload on this computer, until this one is measured */
  priorRate: number | null;
  session: SessionProgress | null;
  sessionAt: number;
  /** when a running session was stopped: the stock UI it brought back must settle before tgd
   *  stops it again */
  stoppedAt: number | null;
  /** tgd writes /vendor or the boot trigger now (the dangerous write: no power-off) */
  writing: boolean;
  /** tgd's last log line while it works, and when it came */
  detail: string | null;
  detailAt: number;
}

export function timeline(steps: StepKey[], now: number, o: Partial<Timeline> = {}): Timeline {
  return {
    steps, startedAt: now, step: null, stepAt: now, upload: { done: 0, total: 0, firstAt: null, firstDone: 0 },
    totalHint: null, priorRate: null, session: null, sessionAt: now, stoppedAt: null, writing: false, detail: null, detailAt: now, ...o,
  };
}

export type StepState = "done" | "now" | "todo";
export interface Estimate {
  states: Record<StepKey, StepState>;
  current: StepKey | null;
  /** 0..1 */
  fraction: number;
  /** seconds left in total; null: not known yet */
  remainingS: number | null;
  /** a line about the current step, e.g. "4.2 MB of 6.0 MB · 1.8 MB/s" */
  detail: string | null;
  /** measured upload speed, bytes per second */
  rate: number | null;
  /** the mods run (early report), the full check is still to come */
  runningEarly: boolean;
  /** "Install is taking longer than expected" once the current step is well past what it
   *  usually takes; null otherwise */
  slow: string | null;
  /** the dangerous write runs: keep the goggles powered */
  writing: boolean;
}

/** Seconds after which a step counts as slow (well past its usual time; the upload and the
 *  health check by their own estimate). */
export const SLOW_S = { check: 20, prepare: 30, commit: 60, start: SETTLE_S + 30, finish: 30 } as const;

/** The step the core reports, as one of the shown steps ("finish" belongs to the health check). */
const shown = (s: Step | null): StepKey | null => (s === "finish" ? "health" : s);

export function uploadRate(t: Timeline, now: number): number | null {
  const u = t.upload;
  if (u.firstAt === null) return null;
  const dt = (now - u.firstAt) / 1000, bytes = u.done - u.firstDone;
  return dt >= 0.5 && bytes > 0 ? bytes / dt : null;
}

/** 840 KB, 3.2 MB */
export const bytes = (b: number) => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;

export function estimate(t: Timeline, now: number): Estimate {
  const sess = t.session, sinceSess = (now - t.sessionAt) / 1000;
  // the core's "health" step begins right after tgd detached; until the modded UI is up, tgd
  // is still starting it (settle wait, stopping the stock UI): that is shown as "start". A
  // restart reports no steps: the session's phase alone moves it on.
  const cur = t.step === "start" || t.step === "health"
    ? (sess && sess.phase !== "stopping" ? "health" : "start") : shown(t.step);
  const idx = cur ? t.steps.indexOf(cur) : -1;
  const states = Object.fromEntries(STEPS.map(({ key }) => {
    const i = t.steps.indexOf(key);
    return [key, i < 0 || i < idx ? "done" : i === idx ? "now" : "todo"];
  })) as Record<StepKey, StepState>;
  const inStep = (now - t.stepAt) / 1000;
  const rate = uploadRate(t, now) ?? null;
  const useRate = rate ?? t.priorRate;
  const runningEarly = sess?.phase === "running";

  /** the stock UI's settle wait tgd will make (or makes) before it stops it */
  const settle = (): number => {
    if (sess?.settleLeftMs != null) return Math.max(0, sess.settleLeftMs / 1000 - sinceSess);
    if (t.stoppedAt === null) return 0;
    return Math.max(0, SETTLE_S - (now - t.stoppedAt) / 1000);
  };
  /** seconds from now until tgd's check, once the modded UI is up */
  const toHealthy = (): number | null => {
    if (sess?.uiAgeMs == null) return null;
    return Math.max(0, HEALTH_S - sess.uiAgeMs / 1000 - sinceSess) + POLL_S;
  };

  let remaining: number | null = 0, detail: string | null = null;
  const add = (s: number | null) => { remaining = remaining === null || s === null ? null : remaining + s; };
  for (const key of t.steps) {
    const st = states[key];
    if (st === "done") continue;
    const now_ = st === "now";
    switch (key) {
      case "check": case "prepare": case "commit":
        add(now_ ? Math.max(0.5, TYPICAL[key] - inStep) : TYPICAL[key]);
        break;
      case "upload": {
        const total = t.upload.total || t.totalHint;
        if (now_) {
          const left = t.upload.total ? t.upload.total - t.upload.done : total;
          add(left !== null && useRate ? left / useRate : null);
          if (t.upload.total)
            detail = `${bytes(t.upload.done)} of ${bytes(t.upload.total)}${rate ? ` · ${bytes(rate)}/s` : " · measuring speed…"}`;
        } else add(total && useRate ? total / useRate : null);
        break;
      }
      case "start": {
        // tgd's start: the stock UI's settle wait (logged, or due after a stop), then the swap
        const left = settle();
        add(left + (now_ ? Math.max(0.5, TYPICAL.start - inStep) : TYPICAL.start));
        if (now_ && left > 1) detail = `the goggles' menu just restarted: ${Math.ceil(left)} s to settle`;
        break;
      }
      case "health": {
        if (t.step === "finish") { add(Math.max(0.5, TYPICAL.finish - inStep)); detail = "finishing up"; break; }
        const h = toHealthy();
        add((h ?? HEALTH_S + POLL_S) + TYPICAL.finish);
        if (now_) detail = runningEarly && h !== null ? `the mods are running · final check in ${Math.ceil(h)} s`
          : "the goggles' menu is starting with the mods";
        break;
      }
    }
  }
  const elapsed = (now - t.startedAt) / 1000;
  const doneSteps = t.steps.filter((k) => states[k] === "done").length;
  const fraction = remaining === null
    ? doneSteps / t.steps.length
    : Math.min(0.99, elapsed / Math.max(0.001, elapsed + (remaining as number)));
  const label = STEPS.find((x) => x.key === cur)?.label;
  const late = cur === "upload" ? inStep > 30 && rate !== null && rate < 20_000
    : cur === "health" ? (t.step === "finish" ? inStep > SLOW_S.finish : inStep > HEALTH_S + SETTLE_S + 30)
    : cur ? inStep > SLOW_S[cur] : false;
  const slow = late && label ? `${label} is taking longer than expected` : null;
  return { states, current: cur, fraction, remainingS: remaining, detail: t.writing && t.detail ? t.detail : detail, rate, runningEarly, slow, writing: t.writing };
}

/** "about 40 s", "about 1 min 20 s"; null → null */
export function formatRemaining(s: number | null): string | null {
  if (s === null) return null;
  const r = Math.max(1, Math.round(s));
  if (r < 60) return `${r} s`;
  const m = Math.floor(r / 60), sec = Math.round((r % 60) / 5) * 5;
  return sec ? `${m} min ${sec} s` : `${m} min`;
}
