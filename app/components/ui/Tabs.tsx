'use client';

import { useEffect, useRef, type KeyboardEvent } from 'react';

interface TabItem {
  label: string;
  active: boolean;
  onClick: () => void;
  count?: number | string;
  id?: string;
  'aria-controls'?: string;
}

interface TabsProps {
  items: TabItem[];
  className?: string;
  variant?: 'fill' | 'scroll';
  ariaLabel?: string;
  semantics?: 'tabs' | 'toggle';
}

export function Tabs({ items, className, variant = 'fill', ariaLabel, semantics = 'tabs' }: TabsProps) {
  const isToggle = semantics === 'toggle';
  const activeIndex = items.findIndex((item) => item.active);
  const stripRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const strip = stripRef.current;
    const active = strip?.children[activeIndex];
    if (variant !== 'scroll' || !strip || !active) return;
    const visible = strip.getBoundingClientRect();
    const bounds = active.getBoundingClientRect();
    if (bounds.left < visible.left) strip.scrollLeft += bounds.left - visible.left;
    else if (bounds.right > visible.right) strip.scrollLeft += bounds.right - visible.right;
  }, [activeIndex, variant]);

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const buttons = event.currentTarget.parentElement?.querySelectorAll('button[role="tab"]');
    const step = event.key === 'ArrowRight' ? 1 : -1;
    const next = buttons?.[(index + step + items.length) % items.length];
    if (next instanceof HTMLButtonElement) {
      next.focus();
      next.click();
    }
  }

  return (
    <div
      ref={stripRef}
      className={['ui-tabs', `ui-tabs--${variant}`, className].filter(Boolean).join(' ')}
      role={isToggle ? 'group' : 'tablist'}
      aria-label={ariaLabel}
    >
      {items.map((item, index) => (
        <button
          type="button"
          key={item.id ?? item.label}
          id={item.id}
          role={isToggle ? undefined : 'tab'}
          aria-selected={isToggle ? undefined : item.active}
          aria-controls={isToggle ? undefined : item['aria-controls']}
          aria-pressed={isToggle ? item.active : undefined}
          tabIndex={isToggle || index === Math.max(activeIndex, 0) ? 0 : -1}
          onClick={item.onClick}
          onKeyDown={isToggle ? undefined : (event) => moveFocus(event, index)}
          className={`ui-tabs__tab${item.active ? ' ui-tabs__tab--active' : ''}`}
        >
          {item.label}
          {item.count !== undefined ? ` (${item.count})` : ''}
        </button>
      ))}
    </div>
  );
}
