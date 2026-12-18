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
          {[120, 74, 54, 82].map((width, index) => (
            <Surface key={width} as="article">
              <div className="ui-kicker"><Skeleton as="span" inline width={width} height={10} /></div>
              <div className="ui-metric-value"><Skeleton as="span" inline width={72} height={26} accent /></div>
              <div className="ui-metric-subtitle"><Skeleton as="span" inline width="80%" height={11} /></div>
              {index === 2 && (
                <div className="cockpit__machine-charts">
                  <Skeleton width="100%" height={56} />
                  <Skeleton width="100%" height={56} />
                </div>
              )}
            </Surface>
          ))}
        </div>
        <div className="cockpit__row">
          <Surface as="article">
            <div className="ui-card-head">
              <Skeleton width={54} height={12} accent />
              <Skeleton width={110} height={12} />
            </div>
            <Skeleton width={170} height={24} />
            <div className="cockpit__graph" />
            <Skeleton width={70} height={24} />
          </Surface>
          <Surface as="aside">
            <div className="ui-card-head"><Skeleton width={100} height={12} accent /></div>
            <SkeletonLines count={5} />
          </Surface>
        </div>
        <div className="cockpit__row">
          <Surface as="article">
            <div className="ui-card-head"><Skeleton width={96} height={12} accent /></div>
            <div className="event-history__filters"><Skeleton width="70%" height={24} /></div>
            <SkeletonLines count={5} />
          </Surface>
          <div className="cockpit__aside">
            <Surface as="aside">
              <div className="ui-card-head"><Skeleton width={140} height={12} accent /></div>
              <SkeletonLines count={5} />
            </Surface>
            <Surface as="article">
              <div className="ui-card-head"><Skeleton width={110} height={12} accent /></div>
              <SkeletonLines count={5} />
            </Surface>
            <article className="panel cost-panel">
              <h2><Skeleton as="span" inline width={156} height={10} accent /></h2>
              <div><SkeletonLines count={4} /></div>
            </article>
          </div>
        </div>
      </section>
    </div>
  );
}
