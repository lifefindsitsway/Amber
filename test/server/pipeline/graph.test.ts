import { afterEach, describe, expect, it } from "vitest";
import { downstreamStages, stageGraph } from "../../../src/server/pipeline/graph.ts";
import { latestAttempts } from "../../../src/server/pipeline/projection.ts";
import { Scheduler } from "../../../src/server/pipeline/scheduler.ts";
import { TASK_KINDS } from "../../../src/shared/enums.ts";
import { countingExecutor, createHarness, createTaskOfKind, silentLogger, stageRunsOf, type Harness } from "../../fixtures/pipeline/harness.ts";

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
});

const shape = (kind: Parameters<typeof stageGraph>[0], source: Parameters<typeof stageGraph>[1]) =>
  stageGraph(kind, source).map((spec) => [spec.stage, spec.dependencies.join("+"), spec.condition ?? "", spec.requirement ?? ""]);

describe("Task.kind → StageRun graph", () => {
  it("chains the platform process_content graph with its conditions and requirements", () => {
    expect(shape("process_content", "bilibili")).toEqual([
      ["source", "", "", ""],
      ["subtitle", "source", "platform_subtitle_preferred", ""],
      ["asr", "subtitle", "needs_asr", "asr_configured"],
      ["proofread", "asr", "auto_proofread_enabled", "llm_configured"],
      ["chapter", "proofread", "no_platform_chapters", "llm_configured"],
      ["summary", "chapter", "", "llm_configured"],
    ]);
  });

  it("starts local processing with a heavy media probe", () => {
    const graph = stageGraph("process_content", "local");
    expect(graph.map((spec) => spec.stage)).toEqual(["media", "asr", "proofread", "chapter", "summary"]);
    expect(graph[0]?.heavy).toBe(true);
  });

  it("gives every other kind its single stage", () => {
    expect(TASK_KINDS.filter((kind) => kind !== "process_content").map((kind) => [kind, shape(kind, "local")])).toEqual([
      ["regenerate_summary", [["summary", "", "", "llm_configured"]]],
      ["reproofread", [["proofread", "", "", "llm_configured"]]],
      ["retranscribe", [["asr", "", "", "asr_configured"]]],
      ["regenerate_chapters", [["chapter", "", "", "llm_configured"]]],
      ["recompute_highlights", [["highlight", "", "", "llm_configured"]]],
      ["translate", [["translate", "", "", "llm_configured"]]],
      ["summarize_collection", [["collection_summary", "", "", "llm_configured"]]],
      ["burn", [["burn", "", "", ""]]],
      ["cache_media", [["cache_media", "", "", ""]]],
    ]);
  });

  it("finds direct and transitive dependants", () => {
    const graph = stageGraph("process_content", "youtube");
    expect(downstreamStages(graph, "subtitle")).toEqual(["asr", "proofread", "chapter", "summary"]);
    expect(downstreamStages(graph, "summary")).toEqual([]);
  });
});

describe("cache_media and burn in both run modes", () => {
  it.each(["cache_media", "burn"] as const)("runs a stored %s StageRun still carrying the old client_only condition in server mode", async (kind) => {
    const h = createHarness();
    harnesses.push(h);
    const taskId = createTaskOfKind(h, kind, {});
    // As an earlier build stored it: the condition id is kept on the row, the graph no longer has it.
    h.db.prepare("UPDATE stage_run SET condition_id = 'client_only' WHERE task_id = ?").run(taskId);
    expect(stageRunsOf(h, taskId)[0]?.condition).toBe("client_only");
    const executor = countingExecutor();
    const scheduler = new Scheduler({
      repository: h.repository,
      secrets: { status: () => "unavailable" },
      bus: h.bus,
      executors: { [kind]: executor },
      settings: h.settings,
      disk: h.disk,
      gate: h.gate,
      mode: "server",
      logger: silentLogger,
      newId: h.newId,
    });
    scheduler.start();
    await scheduler.whenIdle();
    await scheduler.stop();
    expect(executor.calls).toBe(1);
    expect(latestAttempts(stageRunsOf(h, taskId))[0]).toMatchObject({ stage: kind, status: "succeeded" });
  });
});
