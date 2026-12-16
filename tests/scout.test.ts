import { describe, expect, it } from "vitest";
import { extractIdOrder, mergeTasks, parseNpmOutdated, priorityFor } from "../src/agents/scout";
import { createState } from "../src/lib/state";

describe("scout", () => {
  it("parses npm outdated JSON into sorted tasks", () => {
    const raw = JSON.stringify({
      ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
      semver: { current: "7.5.4", wanted: "7.7.2", latest: "7.7.2", type: "dependencies" },
      chalk: { current: "4.1.2", wanted: "4.1.2", latest: "5.6.2", type: "dependencies" },
      same: { current: "1.0.0", wanted: "1.0.0", latest: "1.0.0", type: "dependencies" },
    });
    const tasks = parseNpmOutdated(raw);
    expect(tasks.map((task) => task.name)).toEqual(["chalk", "semver", "ms"]);
    expect(tasks[0]?.priority).toBe(1);
  });

  it("ignores empty or malformed output", () => {
    expect(parseNpmOutdated("")).toEqual([]);
    expect(parseNpmOutdated("not json")).toEqual([]);
    expect(parseNpmOutdated("[]")).toEqual([]);
  });

  it("classifies semver bump priority", () => {
    expect(priorityFor("1.0.0", "2.0.0")).toBe(1);
    expect(priorityFor("1.0.0", "1.2.0")).toBe(2);
    expect(priorityFor("1.0.0", "1.0.1")).toBe(3);
    expect(priorityFor("1.0.0", "1.0.0")).toBe(4);
  });

  it("extracts an id order from model output", () => {
    expect(extractIdOrder('Sure: ["a", "b"]')).toEqual(["a", "b"]);
    expect(extractIdOrder("no array")).toEqual([]);
    expect(extractIdOrder('["a", 2, "b"]')).toEqual(["a", "b"]);
    expect(extractIdOrder("[broken")).toEqual([]);
  });

  it("merges new tasks without duplicating known ids", () => {
    const state = createState("/tmp/target");
    const tasks = parseNpmOutdated(
      JSON.stringify({ ms: { current: "2.1.2", latest: "2.1.3", type: "dependencies" } }),
    );
    expect(mergeTasks(state, tasks)).toBe(1);
    expect(mergeTasks(state, tasks)).toBe(0);
    expect(state.tasks).toHaveLength(1);
  });
});
