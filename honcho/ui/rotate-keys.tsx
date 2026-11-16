// Settings › Server › Advanced › Rotate all keys (Q69). The plan asks the user to type the
// server's name before it runs. New keys are never shown here; bb installs them.
import { useState } from "react";
import type { ChangePlan } from "../lib/server/types";
import { useAction, useMemoryRpc } from "./data";
import { Button, Card, Section } from "./primitives";
import { PlanDialog, requestPlan } from "./server-plan-stub";

export function RotateKeys() {
  const rpc = useMemoryRpc();
  const { busy, error, run } = useAction();
  const [plan, setPlan] = useState<ChangePlan | null>(null);
  return (
    <Section title="Rotate all keys">
      <Card className="space-y-2 p-3">
        <p className="text-sm leading-5">Every key stops working: bb's, your assistants' and any you made for other machines or people.</p>
        <p className="text-xs text-muted-foreground">
          Use this if a key may have leaked. bb gives the server a new signing secret, restarts it, makes new keys and puts them on every machine
          where bb runs. Machines bb can't reach are listed at the end, so you can update them by hand. You type the server's name to confirm.
        </p>
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        {plan ? <PlanDialog plan={plan} onClose={() => setPlan(null)} /> : (
          <Button variant="danger" disabled={busy !== null} onClick={() => void run("plan", async () => setPlan(await requestPlan(rpc, "rotate-keys", {})))}>Rotate all keys…</Button>
        )}
      </Card>
    </Section>
  );
}
