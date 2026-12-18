'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '@/lib/apiFetch';
import { useVisiblePolling } from '@/lib/hooks/useVisiblePolling';
import { Sparkline, Surface, meterLevel, type MeterLevel, type Tone } from './ui';

interface MachineBucket {
  ts: number;
  cpu_avg: number | null;
  cpu_max: number | null;
  ram_avg: number | null;
  ram_max: number | null;
}

interface MetricsPayload {
  latest: {
    cpu: number | null;
    ram_used_mb: number | null;
    ram_total_mb: number | null;
    age_s: number;
    /** Unix seconds of the sample, on the server's clock. */
    ts?: number;
    disks?: { percent: number }[];
  } | null;
  history?: MachineBucket[];
  bucket_s?: number;
  interval_s: number;
}

interface MachineNow {
  cpu: number | null;
  ram: number | null;
  disk: number | null;
  /** `empty`: no sample yet; `stale`: the newest is older than 3 intervals; `error`: the last refresh failed (figures are the previous ones). */
  state: 'ok' | 'empty' | 'stale' | 'error';
  /** The last hour in buckets, oldest first, for the CPU and RAM sparklines. */
  history: MachineBucket[];
  /** Seconds per history bucket: two buckets further apart than 1.5 of these are a gap. */
  bucket: number;
}

/**
 * The bucket values in order, with a null where samples are missing (the API leaves empty buckets
 * out), so the sparkline shows a collection outage as a gap instead of a line across it.
 */
function withGaps(history: MachineBucket[], bucket: number, pick: (p: MachineBucket) => number | null): (number | null)[] {
  const out: (number | null)[] = [];
  history.forEach((p, index) => {
    if (index > 0 && p.ts - history[index - 1].ts > bucket * 1.5) out.push(null);
    out.push(pick(p));
  });
  return out;
}

const LEVEL_TONE: Record<MeterLevel, Tone> = { ok: 'neutral', warning: 'warning', critical: 'danger' };

/** The host machine right now (CPU, RAM, fullest disk) from /api/metrics; details on /system. */
function useMachineNow(): MachineNow | null {
  const [now, setNow] = useState<MachineNow | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const load = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    return apiFetch('/api/metrics?range=1h', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: MetricsPayload) => {
        if (controller.signal.aborted) return;
        const history = { history: d.history ?? [], bucket: d.bucket_s ?? 30 };
        const l = d.latest;
        if (!l) { setNow({ cpu: null, ram: null, disk: null, state: 'empty', ...history }); return; }
        const disks = l.disks ?? [];
        setNow({
          cpu: l.cpu === null ? null : Math.round(l.cpu),
          ram: l.ram_total_mb ? Math.round(((l.ram_used_mb ?? 0) / l.ram_total_mb) * 100) : null,
          disk: disks.length ? Math.max(...disks.map((x) => x.percent)) : null,
          state: l.age_s > d.interval_s * 3 ? 'stale' : 'ok',
          ...history,
        });
      })
      .catch((e) => {
        if (controller.signal.aborted || e?.name === 'AbortError') return;
        setNow((prev) => prev ? { ...prev, state: 'error' } : {
          cpu: null, ram: null, disk: null, state: 'error', history: [], bucket: 30,
        });
      });
  };
  useVisiblePolling(load, 30_000);
  useEffect(() => () => abortRef.current?.abort(), []);
  return now;
}
export default function MachineCard() {
  const machine = useMachineNow();
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v}%`);
  // Each figure with its level, on the thresholds the System page uses (CPU/RAM 85/95, disk 80/90).
  const machineItems: { name: string; value: number | null; level: MeterLevel }[] = machine
    ? [
        { name: 'CPU', value: machine.cpu, level: machine.cpu === null ? 'ok' : meterLevel(machine.cpu, 85, 95) },
        { name: 'RAM', value: machine.ram, level: machine.ram === null ? 'ok' : meterLevel(machine.ram, 85, 95) },
        { name: 'Disk', value: machine.disk, level: machine.disk === null ? 'ok' : meterLevel(machine.disk, 80, 90) },
      ]
    : [];
  const machineIssues = machineItems.filter((i) => i.level !== 'ok');
  const machineTone: Tone = machine && machine.state !== 'ok'
    ? 'warning'
    : LEVEL_TONE[machineIssues.some((i) => i.level === 'critical') ? 'critical' : machineIssues.length ? 'warning' : 'ok'];
  return (
    <Surface as="article" tone={machineTone}>
      <div className="ui-kicker">Machine</div>
      {/* One line per figure; CPU and RAM carry a sparkline of the last hour (the full charts are on /system). */}
      <div className="cockpit__machine-values">
        {machineItems.length ? machineItems.map((i) => {
          const series = machine && (i.name === 'CPU' || i.name === 'RAM')
            ? withGaps(machine.history, machine.bucket, (p) => (i.name === 'CPU' ? p.cpu_avg : p.ram_avg))
            : undefined;
          return (
            <div key={i.name} className="cockpit__machine-line">
              <span className={`cockpit__machine-item cockpit__machine-item--${i.level}`}>{i.name} {pct(i.value)}</span>
              {series && <Sparkline values={series} level={i.level} stale={machine?.state !== 'ok'} label={`${i.name} over the last hour`} />}
            </div>
          );
        }) : '—'}
      </div>
      <div className="ui-muted ui-metric-subtitle">
        {machine?.state === 'error'
          ? 'Metrics unavailable. '
          : machine?.state === 'empty'
            ? 'No samples yet. '
            : machine?.state === 'stale'
              ? 'Not collecting. '
              : machineIssues.length
                ? `${machineIssues.map((i) => `${i.name} ${i.level === 'critical' ? 'critical' : 'high'}`).join(', ')}. `
                : ''}
        <Link href="/system" className="ui-link">Open System →</Link>
      </div>
    </Surface>
  );
}
