import { describe, expect, it } from "vitest";
import { describeGate, gatePassed, parseQualityGate } from "../src/lib/sonar";
import { evaluateVerification } from "../src/lib/verification";

describe("sonar gate", () => {
  it("parses a passing quality gate", () => {
    const gate = parseQualityGate({
      projectStatus: {
        status: "OK",
        conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "91.2", errorThreshold: "80" }],
      },
    });
    expect(gatePassed(gate)).toBe(true);
    expect(describeGate(gate)).toBe("OK");
  });

  it("describes failing conditions", () => {
    const gate = parseQualityGate({
      projectStatus: {
        status: "ERROR",
        conditions: [
          { metricKey: "new_coverage", status: "ERROR", actualValue: "42.0", errorThreshold: "80" },
        ],
      },
    });
    expect(gatePassed(gate)).toBe(false);
    expect(describeGate(gate)).toContain("new_coverage=42.0");
  });

  it("rejects a payload without projectStatus", () => {
    expect(() => parseQualityGate({})).toThrow(/projectStatus/);
  });
});

describe("verification", () => {
  const gate = parseQualityGate({
    projectStatus: {
      status: "OK",
      conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "90", errorThreshold: "80" }],
    },
  });

  it("passes when tests and gate pass", () => {
    const result = evaluateVerification({ testsPassed: true, testCommand: "npm test", gate });
    expect(result.qualityGatePassed).toBe(true);
    expect(result.summary).toContain("tests passed");
  });

  it("fails when tests fail", () => {
    const result = evaluateVerification({ testsPassed: false, testCommand: "npm test", gate });
    expect(result.testsPassed).toBe(false);
    expect(result.issues).toContain("test suite failed");
  });

  it("fails when the gate fails", () => {
    const bad = parseQualityGate({
      projectStatus: { status: "ERROR", conditions: [{ metricKey: "new_coverage", status: "ERROR" }] },
    });
    const result = evaluateVerification({ testsPassed: true, testCommand: "npm test", gate: bad });
    expect(result.qualityGatePassed).toBe(false);
    expect(result.summary).toContain("quality gate");
  });

  it("allows an explicitly skipped gate only for local dry runs", () => {
    const result = evaluateVerification({
      testsPassed: true,
      testCommand: "npm test",
      gateSkipped: true,
    });
    expect(result.qualityGatePassed).toBe(true);
    expect(result.qualityGateStatus).toBe("SKIPPED");
  });

  it("fails when the gate is unavailable", () => {
    const result = evaluateVerification({
      testsPassed: true,
      testCommand: "npm test",
      gateError: "SONAR_TOKEN is not configured",
    });
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues[0]).toContain("SONAR_TOKEN");
  });
});
