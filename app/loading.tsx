import Rev4aLoader from './components/Rev4aLoader';

export default function Loading() {
  return (
    <div className="section-loader" aria-busy="true">
      <Rev4aLoader label="LOADING SECTION" />
    </div>
  );
}
