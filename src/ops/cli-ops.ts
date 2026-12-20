import type { Fleet } from "../fleet.ts";
import { applyPlan } from "../apply.ts";
import { listPlans, loadPlan, renderPlan } from "../plans.ts";
import { mapFor } from "../session.ts";
import { planAdoptLock } from "./adopt-lock.ts";
import { planBackport } from "./backport.ts";
import { planOnboard } from "./onboard.ts";
import { planRollout } from "./rollout.ts";

type Flags = Record<string, string | true>;
interface Helpers { str: (v: string | true | undefined) => string | undefined; csv: (v: string | true | undefined) => string[] }

export function runOp(fleet: Fleet, cmd: string, [a, b, c]: (string | undefined)[], flags: Flags, rest: string[], h: Helpers): number {
  const need = (v: string | undefined, what: string) => { if (!v) throw new Error(`missing ${what}`); return v; };
  switch (cmd) {
    case "plan": {
      const db = mapFor(fleet);
      const kind = need(a, "plan kind (backport, adopt-lock, rollout, onboard)");
      const plan =
        kind === "backport" ? planBackport(fleet, db, need(b, "<repo>"), need(c, "<skill>"), { ...(h.str(flags.ref) ? { ref: h.str(flags.ref)! } : {}), include: h.csv(flags.include) })
        : kind === "adopt-lock" ? planAdoptLock(fleet, db, need(b, "<repo>"), { acceptLoss: h.csv(flags["accept-loss"]) })
        : kind === "rollout" ? planRollout(fleet, db, need(b, "<library|kit|skill>"), { clients: h.csv(flags.clients) })
        : kind === "onboard" ? planOnboard(fleet, db, need(b, "<repo>"), rest)
        : null;
      if (!plan) throw new Error(`unknown plan kind "${kind}"`);
      console.log(renderPlan(plan));
      return 0;
    }
    case "plans": {
      const ps = listPlans(fleet);
      console.log(ps.length ? ps.map((p) => `${p.id}  ${p.applied ? "applied" : p.actions.length ? "ready" : "nothing to apply"}  ${p.title}`).join("\n") : "no saved plans");
      return 0;
    }
    case "plan-show": console.log(renderPlan(loadPlan(fleet, need(a, "<plan id>")))); return 0;
    case "apply": {
      const p = applyPlan(fleet, need(a, "<plan id>"));
      console.log(renderPlan(p));
      return p.applied!.results.every((r) => r.ok) ? 0 : 1;
    }
    default:
      console.error(`unknown command "${cmd}" (run help)`);
      return 2;
  }
}
