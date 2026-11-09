import * as fs from "fs";
import * as path from "path";

export type CondorResult = Record<string, unknown>;

/**
 * Scans `dir` for condor job logs named `${prefix}.<cluster>.<process>.out` and extracts every
 * "RESULT {json}" line each job prints at the end of a successful run. A job that crashed,
 * timed out, or is still running simply has no RESULT line and is silently skipped.
 */
export function extractCondorResults(dir: string, prefix: string): { file: string; result: CondorResult }[] {
  const marker = "RESULT ";
  const out: { file: string; result: CondorResult }[] = [];
  const entries = fs.readdirSync(dir).filter((name) => name.startsWith(`${prefix}.`) && name.endsWith(".out"));
  for (const entry of entries) {
    const text = fs.readFileSync(path.join(dir, entry), "utf8");
    for (const line of text.split("\n")) {
      const idx = line.indexOf(marker);
      if (idx === -1) continue;
      try {
        out.push({ file: entry, result: JSON.parse(line.slice(idx + marker.length)) as CondorResult });
      } catch {
        // truncated or malformed line (job killed mid-write); skip it
      }
    }
  }
  return out;
}

export function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function writeJsonl(filePath: string, rows: Record<string, unknown>[]) {
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

export function writeCsv(filePath: string, header: string[], rows: (string | number)[][]) {
  const lines = [header.join(","), ...rows.map((row) => row.join(","))];
  fs.writeFileSync(filePath, lines.join("\n") + "\n");
}

export type GroupAverage = {
  group: Record<string, unknown>;
  runs: number;
  averages: Record<string, number>;
};

/** Groups `results` by the values of `groupKeys`, then averages every key in `metricKeys` within each group. */
export function groupAndAverage(
  results: CondorResult[],
  groupKeys: readonly string[],
  metricKeys: readonly string[],
): GroupAverage[] {
  const groups = new Map<string, CondorResult[]>();
  for (const result of results) {
    const key = groupKeys.map((k) => `${k}=${result[k] ?? ""}`).join(" ");
    const list = groups.get(key);
    if (list) list.push(result);
    else groups.set(key, [result]);
  }

  const rows: GroupAverage[] = [];
  for (const groupResults of groups.values()) {
    const sample = groupResults[0];
    const group: Record<string, unknown> = {};
    for (const k of groupKeys) group[k] = sample[k];

    const averages: Record<string, number> = {};
    for (const k of metricKeys) {
      const values = groupResults.map((r) => Number(r[k])).filter((v) => !Number.isNaN(v));
      averages[k] = values.length ? mean(values) : NaN;
    }
    rows.push({ group, runs: groupResults.length, averages });
  }
  return rows;
}
