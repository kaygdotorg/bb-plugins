// TEMPORARY (models slice): stands in for the ops slice's ui/server.tsx until merge.
// At merge, delete this file and import PlanDialog from ./server instead; `requestPlan`
// becomes `rpc.call("server.plan", { kind, input })` (or whatever ops named it).
import type { ChangePlan } from "../lib/server/types";
import type { Rpc } from "./data";
import { Button, Card } from "./primitives";

export async function requestPlan(rpc: Rpc, kind: ChangePlan["kind"], input: unknown): Promise<ChangePlan> {
  return (rpc.call as unknown as (m: string, i: unknown) => Promise<ChangePlan>)("server.plan", { kind, input });
}

export function PlanDialog({ plan, onClose }: { plan: ChangePlan; onClose(): void }) {
  return (
    <Card className="space-y-2 p-3">
      <p className="text-sm leading-5 font-medium">{plan.title}</p>
      <ol className="list-decimal space-y-1 pl-5 text-sm leading-5">{plan.steps.map((s) => <li key={s.id}>{s.title}{s.detail ? <span className="block text-xs text-muted-foreground">{s.detail}</span> : null}</li>)}</ol>
      {plan.backup ? <p className="text-xs text-muted-foreground">{plan.backup}</p> : null}
      {plan.rollback ? <p className="text-xs text-muted-foreground">{plan.rollback}</p> : null}
      <Button onClick={onClose}>Close</Button>
    </Card>
  );
}
