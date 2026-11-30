import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Badge, DataTable, Empty, ErrorBox, Field, Spinner, percent, rupees, tripType, useAction, useFetch,
} from '@shared/ui.jsx';
import { api } from '../client.js';
import { DriverRateModal } from '../components/DriverRate.jsx';

const isoDay = (date) => date.toISOString().slice(0, 10);

const money = (key, label) => ({ label, align: 'right', render: (row) => rupees(row[key]) });
const reportColumns = (first) => [
  first,
  { label: 'Trips', align: 'right', key: 'trips' },
  money('fares', 'Fare before tax'),
  money('commission', 'Commission'),
  { label: 'Effective rate', align: 'right', render: (row) => percent(row.effectivePercent) },
  money('driverEarnings', 'Driver earnings'),
];

function Rules({ me }) {
  const { data, loading, error, reload } = useFetch(() => api.get('/admin/commission'), []);
  const [editing, setEditing] = useState(null);
  const [run, busy] = useAction();
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !data) return <Spinner />;

  const can = (permission) => me.permissions.includes(permission);
  const clear = async (driver) => {
    if (await run(() => api.patch(`/admin/drivers/${driver._id}/commission`, { commissionPercent: null }), `${driver.name} is back on the standard rate`)) reload({ quiet: true });
  };

  return (
    <div className="detail-grid">
      <section className="card card-flush">
        <div className="card-head" style={{ padding: '16px 18px 0' }}>
          <h2>Drivers with their own rate</h2>
          <span className="muted small">Set from the driver's page</span>
        </div>
        {data.drivers.length === 0 ? <Empty title="Every driver pays the standard rate" /> : (
          <DataTable
            rows={data.drivers}
            columns={[
              { label: 'Driver', render: (d) => <>{can('drivers') ? <Link to={`/drivers/${d._id}`}>{d.name}</Link> : <strong>{d.name}</strong>}<div className="muted small">{d.phone}</div></> },
              { label: 'City', render: (d) => d.city?.name || '—' },
              { label: 'Rate', align: 'right', render: (d) => <strong>{percent(d.commissionPercent)}</strong> },
              {
                label: 'Action',
                render: (d) => (
                  <div className="row">
                    <button className="btn" onClick={() => setEditing(d)}>Change</button>
                    <button className="btn" disabled={busy} onClick={() => clear(d)}>Use standard</button>
                  </div>
                ),
              },
            ]}
          />
        )}
      </section>
      <div className="stack">
        <section className="card">
          <h2 style={{ marginBottom: 6 }}>Default rate</h2>
          <p style={{ fontSize: 28, fontWeight: 700 }}>{percent(data.defaultPercent)}</p>
          <p className="muted small">
            Of the fare before tax, on every plan without its own rate.
            {can('settings') && <> <Link to="/settings">Change in Settings</Link></>}
          </p>
        </section>
        <section className="card">
          <h2 style={{ marginBottom: 6 }}>Plans with their own rate</h2>
          {data.plans.length === 0 ? <p className="muted">Every plan uses the default.</p> : (
            <dl className="facts">
              {data.plans.map((plan) => (
                <div key={plan._id}>
                  <dt>{plan.city?.name} · {tripType(plan.bookingType)}{!plan.isActive && ' (off)'}</dt>
                  <dd>{percent(plan.commissionPercent)}</dd>
                </div>
              ))}
            </dl>
          )}
          {can('pricing') && <p className="muted small" style={{ marginTop: 10 }}><Link to="/pricing">Edit in Pricing</Link></p>}
        </section>
      </div>
      {editing && <DriverRateModal driver={editing} defaultPercent={data.defaultPercent} onClose={() => setEditing(null)} onDone={() => reload({ quiet: true })} />}
    </div>
  );
}

function Report() {
  const [range, setRange] = useState({ from: isoDay(new Date(Date.now() - 29 * 86400000)), to: isoDay(new Date()) });
  const { data, loading, error, reload } = useFetch(
    () => api.get('/admin/reports/commission', { from: `${range.from}T00:00:00+05:30`, to: `${range.to}T23:59:59+05:30` }),
    [range.from, range.to],
  );
  return (
    <>
      <div className="row-between" style={{ marginTop: 8 }}>
        <div><h2>Commission earned</h2><p className="muted small">Completed trips, by the date the trip ended</p></div>
        <div className="row">
          <Field label="From"><input type="date" value={range.from} max={range.to} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="To"><input type="date" value={range.to} min={range.from} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        </div>
      </div>
      {error ? <ErrorBox error={error} onRetry={reload} /> : loading && !data ? <Spinner /> : (
        <div className="stack">
          <div className="tiles">
            <div className="tile"><span>Commission</span><strong>{rupees(data.totals.commission)}</strong><small>{data.totals.trips} completed trips</small></div>
            <div className="tile"><span>Fare before tax</span><strong>{rupees(data.totals.fares)}</strong></div>
            <div className="tile"><span>Effective rate</span><strong>{percent(data.totals.effectivePercent)}</strong><small>Commission ÷ fare before tax</small></div>
            <div className="tile"><span>Paid to drivers</span><strong>{rupees(data.totals.driverEarnings)}</strong><small>Includes tolls and parking</small></div>
          </div>
          {data.totals.trips === 0 ? <section className="card"><Empty title="No completed trips in this range" /></section> : (
            <>
              <section className="card card-flush">
                <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>By booking type</h2></div>
                <DataTable rowKey="type" rows={data.byType} columns={reportColumns({ label: 'Type', render: (row) => tripType(row.type) })} />
              </section>
              <section className="card card-flush">
                <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>By city</h2></div>
                <DataTable rowKey="cityId" rows={data.byCity} columns={reportColumns({ label: 'City', render: (row) => row.city })} />
              </section>
              <section className="card card-flush">
                <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>By rate charged</h2></div>
                <DataTable
                  rowKey="percent"
                  rows={data.byRate.map((row) => ({ ...row, percent: row.percent ?? 'none' }))}
                  columns={reportColumns({ label: 'Rate', render: (row) => (row.percent === 'none' ? <span className="muted">Not recorded (older trips)</span> : percent(row.percent)) })}
                />
              </section>
              <section className="card card-flush">
                <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>Top drivers by commission</h2></div>
                <DataTable
                  rowKey="driverId"
                  rows={data.byDriver}
                  columns={reportColumns({
                    label: 'Driver',
                    render: (row) => (
                      <>
                        {row.name || 'Driver'}
                        {(row.commissionPercent ?? null) !== null && <> <Badge value="active" label={`Own rate ${percent(row.commissionPercent)}`} /></>}
                        <div className="muted small">{row.phone}</div>
                      </>
                    ),
                  })}
                />
              </section>
            </>
          )}
        </div>
      )}
    </>
  );
}

export default function Commission({ me }) {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Commission</h1>
          <p>A driver's own rate wins, then the city plan's rate, then the default. The rate is fixed when the driver accepts the booking.</p>
        </div>
      </div>
      <div className="stack">
        <Rules me={me} />
        <Report />
      </div>
    </>
  );
}
