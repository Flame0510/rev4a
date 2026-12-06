'use client';

import { useId } from 'react';
import { parseCpuLimitCores } from '@/lib/agent-cpu-limit';
import { Input } from './Input';

export function readCpuLimitInput(value: string, hostCores: number | null): { cores: number | null; error: string } {
  try {
    return { cores: parseCpuLimitCores(value, hostCores), error: '' };
  } catch (e) {
    return { cores: null, error: (e as Error).message };
  }
}

export function formatCpuLimit(cores: number | null, hostCores: number | null): string {
  if (cores === null) return 'No limit';
  const rounded = Number(cores.toFixed(3));
  const value = rounded > 0 && rounded !== cores ? `≈${rounded}` : cores;
  return `${value} ${cores === 1 ? 'core' : 'cores'}${hostCores === null ? '' : ` of ${hostCores} cores`}`;
}

interface CpuLimitPickerProps {
  value: string;
  onChange: (value: string) => void;
  hostCores: number | null;
  label?: string;
  disabled?: boolean;
}

export function CpuLimitPicker({ value, onChange, hostCores, label = 'CPU limit', disabled }: CpuLimitPickerProps) {
  const descriptionId = useId();
  const { cores, error } = readCpuLimitInput(value, hostCores);
  return (
    <div>
      <Input
        label={label}
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        placeholder="No limit"
        error={error}
        aria-invalid={!!error}
        aria-describedby={descriptionId}
      />
      <div id={descriptionId} className="ui-text-small ui-muted">
        {!error && cores !== null && <span>{formatCpuLimit(cores, hostCores)}. </span>}
        {hostCores === null ? 'Enter cores with up to two decimal places.' : `Enter 0.1 to ${hostCores} cores with up to two decimal places.`}
        {' '}Leave blank for no limit.
      </div>
    </div>
  );
}
