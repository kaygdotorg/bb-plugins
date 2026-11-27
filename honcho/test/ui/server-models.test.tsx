import { __resetStatusStore } from "../../ui/use-status";
// @vitest-environment jsdom
// Settings › Server › Models (Q68) and Advanced › Rotate all keys (Q69).
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { modelsView } from "../../lib/server/models";
import type { ChangePlan } from "../../lib/server/types";
import { RotateKeys } from "../../ui/rotate-keys";
import { ServerModels } from "../../ui/server-models";
import { profile } from "../server/model-fakes";

afterEach(() => { cleanup(); __resetStatusStore(); });

const view = () => modelsView(profile(), {
  ok: true,
  values: { DERIVER_MODEL_CONFIG__MODEL: "gpt-5.4-mini", DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL: "https://llm.example.test/v1" },
  secrets: { LLM_OPENAI_API_KEY: true, AUTH_JWT_SECRET: true },
  keyRefs: { DERIVER_MODEL_CONFIG__OVERRIDES__API_KEY_ENV: { ref: "LLM_OPENAI_API_KEY", refSet: true } },
  authOn: true,
});
const plan = (patch: Partial<ChangePlan> = {}): ChangePlan => ({
  id: "plan_m", kind: "models", title: "Change the models", steps: [{ id: "backup", title: "Save a copy of the server's settings file" }],
  backup: "A copy.", rollback: "Put back.", confirmText: null, createdAt: "2026-11-16T10:00:00.000Z", expiresAt: "2026-11-16T10:10:00.000Z", ...patch,
});
type Rpc = Record<string, (input: any) => unknown>;

describe("ServerModels", () => {
  it("shows one row per job with its model, endpoint and key state", async () => {
    const slot = await renderSlot({ component: ServerModels }, {}, { rpc: { "server.models.get": () => view(), "server.models.keyStatus": () => ({ set: [] }) } as never });
    expect(await slot.findByText("Processing")).toBeTruthy();
    expect(slot.getByText("Answers, low reasoning")).toBeTruthy();
    expect(slot.getByText("Embeddings")).toBeTruthy();
    expect(slot.getByText("https://llm.example.test/v1")).toBeTruthy();
    expect(slot.getAllByText("Set").length).toBeGreaterThan(0);
    expect((slot.getByRole("button", { name: "Review changes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("applies a preset to every job and plans the change by name", async () => {
    const rpc: Rpc = { "server.models.get": () => view(), "server.models.keyStatus": () => ({ set: [] }), "server.plan": () => plan() };
    const slot = await renderSlot({ component: ServerModels }, {}, { rpc: rpc as never });
    await slot.findByText("Processing");
    fireEvent.change(slot.getByLabelText("Service"), { target: { value: "openrouter" } });
    fireEvent.click(slot.getByRole("button", { name: "Apply to all jobs" }));
    expect(slot.getAllByText("Not saved").length).toBeGreaterThan(5);
    fireEvent.click(slot.getByRole("button", { name: "Review changes" }));
    await slot.findByText("Change the models");
    const call = slot.inspection.rpcCalls.find((c) => c.method === "server.plan")!;
    const input = (call.input as { kind: string; input: { set: Record<string, string>; keys: unknown[] } });
    expect(input.kind).toBe("models");
    expect(input.input.set.DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL).toBe("https://openrouter.ai/api/v1");
    expect(input.input.set.SUMMARY_MODEL_CONFIG__OVERRIDES__API_KEY_ENV).toBe("OPENROUTER_API_KEY");
    expect(input.input.keys).toEqual([]);
  });

  it("opens bb's secrets form for a key and sends it once it was entered", async () => {
    let entered: string[] = [];
    const rpc: Rpc = {
      "server.models.get": () => view(), "server.plan": () => plan(),
      "server.models.keyStatus": () => ({ set: entered }),
      "server.models.requestKey": () => { entered = ["LLM_OPENAI_API_KEY"]; return { threadId: "thr_1" }; },
    };
    const slot = await renderSlot({ component: ServerModels }, {}, { rpc: rpc as never });
    await slot.findByText("Processing");
    fireEvent.click(slot.getByRole("button", { name: "Enter key" }));
    expect(await slot.findByText(/Send the key you entered/)).toBeTruthy();
    await waitFor(() => expect((slot.getByRole("button", { name: "Review changes" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(slot.getByRole("button", { name: "Review changes" }));
    await slot.findByText("Change the models");
    const call = slot.inspection.rpcCalls.find((c) => c.method === "server.plan")!;
    expect((call.input as { input: { keys: unknown[] } }).input.keys).toEqual([{ name: "LLM_OPENAI_API_KEY" }]);
  });
});

describe("RotateKeys", () => {
  it("warns in plain words and asks for the server's name before starting", async () => {
    const rpc: Rpc = { "server.plan": () => plan({ kind: "rotate-keys", title: "Rotate all keys", confirmText: "example-server" }) };
    const slot = await renderSlot({ component: RotateKeys }, {}, { rpc: rpc as never });
    expect(slot.getByText(/Every key stops working/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Rotate all keys…" }));
    expect(await slot.findByText("example-server")).toBeTruthy();
    expect((slot.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    const call = slot.inspection.rpcCalls.find((c) => c.method === "server.plan")!;
    expect(call.input).toEqual({ kind: "rotate-keys", input: {} });
  });
});

describe("inside Your server", () => {
  it("reads the models only once the section is opened", async () => {
    const { YourServer } = await import("../../ui/server");
    const { nativeProfile } = await import("../server/fakes");
    const p = nativeProfile();
    const slot = await renderSlot({ component: YourServer }, {}, { rpc: { "server.get": () => ({ target: "root@srv1", profile: p, problems: [], error: null, running: null }), "server.models.get": () => view(), "server.models.keyStatus": () => ({ set: [] }) } as never });
    const summary = await slot.findByText("Models");
    expect(slot.inspection.rpcCalls.some((c) => c.method === "server.models.get")).toBe(false);
    const details = summary.closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(await slot.findByText("Processing")).toBeTruthy();
    expect(slot.getByText("Advanced")).toBeTruthy();
  });
});
