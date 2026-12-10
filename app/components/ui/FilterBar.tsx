'use client';

import { Button } from './Button';

interface FilterBarProps<T extends string> {
  options: { value: T; label: string }[];
  active: T;
  onChange: (v: T) => void;
  counts?: Partial<Record<T, number>>;
}

export function FilterBar<T extends string>({ options, active, onChange, counts }: FilterBarProps<T>) {
  return (
    <div className="ui-filter-bar">
      {options.map((opt) => {
        const count = counts?.[opt.value];
        const label = count !== undefined ? `${opt.label} (${count})` : opt.label;
        return (
          <Button
            key={opt.value}
            type="button"
            aria-pressed={active === opt.value}
            variant={active === opt.value ? 'primary' : 'ghost'}
            size="sm"
            onClick={() => onChange(opt.value)}
          >
            {label}
          </Button>
        );
      })}
    </div>
  );
}
