import { describe, expect, it } from "vitest";
import {
  parseNpmOutdatedResult,
  ScoutCheckError,
  detectOutdated,
} from "../src/agents/scout";
import type { ExecResult } from "../src/lib/exec";

function result(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    code: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
    durationMs: 10,
    ...overrides,
  };
}

describe("scout npm outdated exit handling", () => {
  it("parses valid outdated JSON when npm exits 1", () => {
    const tasks = parseNpmOutdatedResult(
      result({
        code: 1,
        stdout: JSON.stringify({
          ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
        }),
      }),
    );
    expect(tasks.map((task) => task.id)).toEqual(["ms@2.1.3"]);
  });

  it("returns no updates for clean exit with no output", () => {
    expect(parseNpmOutdatedResult(result({ code: 0, stdout: "" }))).toEqual([]);
    expect(parseNpmOutdatedResult(result({ code: 0, stdout: "{}" }))).toEqual([]);
  });

  it("surfaces malformed JSON instead of reporting zero updates", () => {
    for (const code of [0, 1, 2]) {
      expect(() =>
        parseNpmOutdatedResult(result({ code, stdout: "not json" })),
      ).toThrow(ScoutCheckError);
    }
    expect(() =>
      parseNpmOutdatedResult(result({ code: 1, stdout: "not json" })),
    ).toThrow(/without valid package JSON/);
  });

  it("surfaces non-zero exits without JSON, spawn failures, and timeouts", () => {
    expect(() =>
      parseNpmOutdatedResult(result({ code: 1, stderr: "registry unavailable" })),
    ).toThrow(/exited 1 without output/);
    expect(() =>
      parseNpmOutdatedResult(result({ code: 127, stderr: "spawn npm ENOENT" })),
    ).toThrow(/could not be started/);
    const timeout = (() => {
      try {
        parseNpmOutdatedResult(result({ code: 1, timedOut: true, stdout: "{}" }));
        return null;
      } catch (error) {
        return error as ScoutCheckError;
      }
    })();
    expect(timeout?.timedOut).toBe(true);
    expect(timeout?.message).toContain("timed out");
  });

  it("reports a missing npm binary as a ScoutCheckError with code 127", async () => {
    await expect(detectOutdated(process.cwd(), "/nonexistent/npm-binary")).rejects.toMatchObject({
      name: "ScoutCheckError",
      code: 127,
    });
  });
});
