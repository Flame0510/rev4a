import { Suspense } from 'react';
import DashboardLayout from './components/DashboardLayout';
import { Skeleton, SkeletonLines } from './components/Skeleton';
import { Surface } from './components/ui/Surface';
import type { Metadata } from 'next';

// The root layout's title template does not apply to a page in its own segment: spell it out.
export const metadata: Metadata = { title: { absolute: 'Dashboard · Rev4a' } };

export const dynamic = 'force-dynamic';

export default function HomePage() {
  return (
    <Suspense fallback={<DashboardSkeleton />}>
      <DashboardLayout initialCosts={{ today: 0, allTime: 0, byModel: [] }} />
    </Suspense>
  );
}

function DashboardSkeleton() {
  return (
    <div className="dashboard-page" aria-busy="true">
      <div className="dashboard-page__header">
        <div className="header">
          <Skeleton width={120} height={20} accent />
          <div className="meta">
            {[112, 58, 72].map(width => <Skeleton key={width} width={width} height={20} />)}
            <div className="screenshot-btn-desktop"><Skeleton width={32} height={24} /></div>
          </div>
        </div>
        <div className="dashboard-page__screenshot">
          <Skeleton width={36} height={28} />
        </div>
      </div>
      <section className="cockpit" aria-hidden="true">
        <div className="cockpit__metrics">
          {[120, 74, 54, 82].map(width => (
            <Surface key={width} as="article">
              <div className="ui-kicker"><Skeleton as="span" inline width={width} height={10} /></div>
              <div className="ui-metric-value"><Skeleton as="span" inline width={72} height={26} accent /></div>
              <div className="ui-metric-subtitle"><Skeleton as="span" inline width="80%" height={11} /></div>
            </Surface>
          ))}
        </div>
        <div className="cockpit__main">
          <div className="cockpit__checks">
            {[85, 100, 54].map(width => (
              <Surface key={width} as="article">
                <div className="ui-card-head">
                  <Skeleton width={width} height={12} accent />
                  <Skeleton width={36} height={12} />
                </div>
                <SkeletonLines count={3} />
              </Surface>
            ))}
          </div>
          <Surface as="aside">
            <div className="ui-card-head"><Skeleton width={140} height={12} accent /></div>
            <SkeletonLines count={5} />
          </Surface>
        </div>
        <div className="cockpit__feed-section">
          <article className="panel feed-panel">
            <h2><Skeleton as="span" inline width={84} height={10} accent /></h2>
            <div><SkeletonLines count={5} /></div>
          </article>
          <article className="panel cost-panel">
            <h2><Skeleton as="span" inline width={156} height={10} accent /></h2>
            <div><SkeletonLines count={4} /></div>
          </article>
        </div>
      </section>
    </div>
  );
}
