"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { addDays, buildVelocity, mondayOf, submissionsFromCounts, weekOverWeek, type VelocityPoint, type VelocityReport } from "@/lib/velocity";
import { agentLabel, botColor } from "./bots";
import styles from "./board.module.css";

const KNOWN = ["claude", "muse", "grok-job-applier", "grok-job-applier-2", "grok-job-applier-3", "unassigned"];
const labelOf = (agent: string) => (agent === "unassigned" ? "Unassigned" : agentLabel(agent));
const colorOf = (agent: string, _index: number) => botColor(agent);

const shortDay = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`));
const deltaText = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `\u2212${Math.abs(n)}` : "0");

function niceMax(value: number): number {
  const ceil = Math.max(1, Math.ceil(value));
  if (ceil <= 4) return ceil;
  const step = ceil <= 30 ? 5 : ceil <= 100 ? 10 : 25;
  return Math.ceil(ceil / step) * step;
}

export function VelocityFallback() {
  return (
    <section className={styles.velocity} aria-busy="true">
            <h2 className={styles.velocityTitle}>Velocity</h2>
      <div className={styles.skeleton} />
    </section>
  );
}

export function VelocityChart({ report, initialGrain = "day" }: { report: VelocityReport; initialGrain?: "day" | "week" }) {
  const [grain, setGrain] = useState<"day" | "week">(initialGrain);
  const [series, setSeries] = useState<"stacked" | "lines">("stacked");
  const daily = useMemo(() => buildVelocity({ today: report.today, submissions: submissionsFromCounts(report.applications), responses: report.responses, grain: "day" }).points, [report]);
  const points = grain === "day" ? daily : buildVelocity({ today: report.today, submissions: submissionsFromCounts(report.applications), responses: report.responses, grain: "week" }).points;
  const delta = useMemo(() => weekOverWeek(daily.map((p) => ({ day: p.key, applications: p.applications, responses: p.responses })), report.today), [daily, report.today]);
  const rank = (agent: string) => { const i = KNOWN.indexOf(agent); return i === -1 ? KNOWN.length : i; };
  const present = [...new Set(points.flatMap((p) => Object.keys(p.byApplier)))].filter((agent) => points.some((p) => (p.byApplier[agent] ?? 0) > 0)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const thisMonday = mondayOf(report.today);

  return (
    <section className={styles.velocity} aria-labelledby="velocity-title">
      <div className={styles.velocityHead}>
        <div>
                    <h2 id="velocity-title" className={styles.velocityTitle}>Velocity</h2>
          <p className={styles.velocityNote}>Applications by who submitted them, and responses into assessment, interviewing, or rejected. Days are America/Chicago. An application with both an applied date and an applied event counts once.</p>
        </div>
        <div className={styles.headerRight}>
          <div className={styles.segment} role="group" aria-label="Series">
            <button type="button" className={styles.segmentButton} aria-pressed={series === "stacked"} onClick={() => setSeries("stacked")}>Stacked</button>
            <button type="button" className={styles.segmentButton} aria-pressed={series === "lines"} onClick={() => setSeries("lines")}>Lines</button>
          </div>
          <div className={styles.segment} role="group" aria-label="Bucket">
            <button type="button" className={styles.segmentButton} aria-pressed={grain === "day"} onClick={() => setGrain("day")}>Day</button>
            <button type="button" className={styles.segmentButton} aria-pressed={grain === "week"} onClick={() => setGrain("week")}>Week</button>
          </div>
        </div>
      </div>
      <div className={styles.velocityStats}>
        <Stat label="Applications" current={delta.applications.thisWeek} previous={delta.applications.lastWeek} delta={delta.applications.delta} />
        <Stat label="Responses" current={delta.responses.thisWeek} previous={delta.responses.lastWeek} delta={delta.responses.delta} />
        <p className={styles.velocityRange}>This week {shortDay(thisMonday)}–{shortDay(report.today)} vs last week {shortDay(addDays(thisMonday, -7))}–{shortDay(addDays(thisMonday, -1))}</p>
      </div>
      {points.length === 0 ? <p className={styles.velocityEmpty}>No applications yet.</p> : <Chart points={points} grain={grain} present={present} series={series} />}
    </section>
  );
}

function Stat({ label, current, previous, delta }: { label: string; current: number; previous: number; delta: number }) {
  const tone = delta > 0 ? styles.deltaUp : delta < 0 ? styles.deltaDown : undefined;
  return (
    <div className={styles.velocityStat}>
      <span className={styles.velocityStatLabel}>{label}</span>
      <strong>{current}</strong>
      <span className={tone}>{deltaText(delta)}</span>
      <span className={styles.velocityStatHint}>vs {previous} last week</span>
    </div>
  );
}

function Chart({ points, grain, present, series }: { points: VelocityPoint[]; grain: "day" | "week"; present: string[]; series: "stacked" | "lines" }) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [points, grain]);
  const slot = grain === "week" ? 48 : 16;
  const pad = { left: 36, right: 12, top: 12, bottom: 28 };
  const width = Math.max(520, pad.left + pad.right + points.length * slot);
  const height = 220;
  const innerH = height - pad.top - pad.bottom;
  const innerW = width - pad.left - pad.right;
  const yMax = niceMax(Math.max(1, ...points.map((p) => Math.max(p.applications, p.responses, p.rollingAverage))));
  const step = yMax <= 4 ? 1 : yMax <= 30 ? 5 : 10;
  const ticks = Array.from({ length: Math.floor(yMax / step) + 1 }, (_, i) => i * step);
  const barSlot = innerW / points.length;
  const barW = Math.min(barSlot * 0.7, grain === "week" ? 28 : 11);
  const yOf = (value: number) => pad.top + innerH - (value / yMax) * innerH;
  const xOf = (index: number) => pad.left + barSlot * index + barSlot / 2;
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));
  const line = (pick: (p: VelocityPoint) => number) => points.map((p, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(pick(p)).toFixed(1)}`).join(" ");

  return (
    <div>
      <div className={styles.velocityScroll} ref={scroller}>
        <svg className={styles.velocitySvg} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={grain === "day" ? "Applications per day" : "Applications per week"} width={width} height={height}>
          {ticks.map((tick) => (
            <g key={tick}>
              <line className={styles.gridLine} x1={pad.left} x2={width - pad.right} y1={yOf(tick)} y2={yOf(tick)} />
              <text className={styles.axisText} x={pad.left - 6} y={yOf(tick) + 4} textAnchor="end">{tick}</text>
            </g>
          ))}
          {series === "lines"
            ? present.map((agent, agentIndex) => <path key={agent} d={line((p) => p.byApplier[agent] ?? 0)} fill="none" style={{ stroke: colorOf(agent, agentIndex) }} strokeWidth={2} />)
            : null}
          {points.map((point, i) => {
            let stacked = 0;
            return (
              <g key={point.key}>
                {series === "stacked"
                  ? [...present].reverse().map((applier) => {
                      const count = point.byApplier[applier] ?? 0;
                      if (!count) return null;
                      const y = yOf(stacked + count);
                      const h = yOf(stacked) - y;
                      stacked += count;
                      return <rect key={applier} x={xOf(i) - barW / 2} y={y} width={barW} height={Math.max(h, 0)} rx={2} style={{ fill: colorOf(applier, present.indexOf(applier)) }}><title>{`${labelOf(applier)}: ${count} on ${shortDay(point.key)}`}</title></rect>;
                    })
                  : null}
                {(i % labelEvery === 0 || i === points.length - 1) && <text className={styles.axisText} x={xOf(i)} y={height - 8} textAnchor="middle">{shortDay(point.key)}</text>}
              </g>
            );
          })}
          <path className={styles.averageLine} d={line((p) => p.rollingAverage)} />
          <path className={styles.responseLine} d={line((p) => p.responses)} />
        </svg>
      </div>
      <ul className={styles.legend}>
        {present.map((applier, index) => (
          <li key={applier}><span className={styles.swatch} style={{ background: colorOf(applier, index) }} />{labelOf(applier)}</li>
        ))}
        <li><span className={`${styles.swatch} ${styles.swatchLine}`} style={{ background: "var(--low)" }} />Responses</li>
        <li><span className={styles.swatchDash} />7-day average</li>
      </ul>
    </div>
  );
}
