import ms from "ms";
import pc from "picocolors";
import semver from "semver";

export function humanDuration(value) {
  return pc.green(ms(value));
}

export function isSupported(version) {
  return semver.gte(version, "1.0.0");
}

export function summarize(packages) {
  return packages.map((item) => `${item.name}@${item.version}`).join(", ");
}
