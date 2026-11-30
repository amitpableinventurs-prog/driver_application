import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Badge, DataTable, Empty, ErrorBox, Field, Pager, Spinner, dateOnly, dateTime, rupees, useFetch, useList,
} from '@shared/ui.jsx';
import { api } from '../client.js';
import { CollectionModal, METHODS, methodLabel } from '../components/Collection.jsx';

const isoDay = (date) => date.toISOString().slice(0, 10);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Summary({ range, version }) {
  const { data, loading, error, reload } = useFetch(
    () => api.get('/admin/cash/summary', { from: `${range.from}T00:00:00+05:30`, to: `${range.to}T23:59:59+05:30` }),
    [range.from, range.to],
  );
  useRefreshOn(version, reload);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !data) return <Spinner />;
  const { outstanding, cashTrips, received } = data;
  const { byMethod } = received.desk;
  return (
    <div className="tiles">
      <div className={`tile ${outstanding.blocked ? 'tile-alert' : ''}`}>
        <span>Dues outstanding now</span>
        <strong>{rupees(outstanding.dues)}</strong>
        <small>{count(outstanding.drivers, 'driver')} · {outstanding.blocked} below the {rupees(-data.duesLimit)} limit</small>
      </div>
      <div className="tile">
        <span>Cash taken on trips</span>
        <strong>{rupees(cashTrips.cashCollected)}</strong>
        <small>{count(cashTrips.trips, 'cash trip')} · platform share {rupees(cashTrips.platformShare)}</small>
      </div>
      <div className="tile">
        <span>Received at the office</span>
        <strong>{rupees(received.desk.amount)}</strong>
        <small>Cash {rupees(byMethod.cash)} · UPI {rupees(byMethod.upi)} · Bank {rupees(byMethod.bank_transfer)}</small>
      </div>
      <div className="tile">
        <span>Paid online by drivers</span>
        <strong>{rupees(received.online.amount)}</strong>
        <small>{count(received.online.count, 'payment')}</small>
      </div>
    </div>
  );
}

/** Refetches quietly whenever a payment was recorded elsewhere on the page. */
function useRefreshOn(version, reload) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (version) reload({ quiet: true }); }, [version]);
}

function Owing({ me, onRecord, version }) {
  const list = useList((query) => api.get('/admin/cash/drivers', query), { search: '', scope: 'owing' });
  useRefreshOn(version, list.reload);
  const canOpen = me.permissions.includes('drivers');
  const columns = [
    {
      label: 'Driver',
      render: (d) => (
        <>
          {canOpen ? <Link to={`/drivers/${d._id}`}>{d.name || d.phone}</Link> : <strong>{d.name || d.phone}</strong>}
          <div className="muted small">{d.phone}{d.city?.name ? ` · ${d.city.name}` : ''}</div>
        </>
      ),
    },
    { label: 'Owes', align: 'right', render: (d) => <strong>{rupees(d.dues)}</strong> },
    { label: 'Status', render: (d) => (d.blocked ? <Badge value="blocked" label="Below limit, cannot go online" /> : <Badge value="pending" label="Owes" />) },
    { label: 'Cash trips, 30 days', render: (d) => (d.last30Days.trips ? `${count(d.last30Days.trips, 'trip')} · ${rupees(d.last30Days.cashCollected)} cash` : '—') },
    { label: 'Last paid at office', render: (d) => (d.lastCollection ? <>{dateOnly(d.lastCollection.at)}<div className="muted small">{d.lastCollection.receiptNo} · {rupees(d.lastCollection.amount)}</div></> : '—') },
    { label: 'Action', render: (d) => <button className="btn btn-primary" onClick={() => onRecord(d)}>Record payment</button> },
  ];
  return (
    <section className="card card-flush">
      <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>Drivers who owe</h2></div>
      <div className="filters">
        <input type="search" placeholder="Name or phone" aria-label="Search drivers who owe" value={list.filters.search} onChange={(e) => list.setFilter('search', e.target.value)} />
        <select aria-label="Which drivers" value={list.filters.scope} onChange={(e) => list.setFilter('scope', e.target.value)}>
          <option value="owing">Everyone who owes</option>
          <option value="blocked">Only those below the dues limit</option>
        </select>
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} />
        : list.loading && !list.data ? <Spinner />
          : !list.data.items.length ? <Empty title="No driver owes anything" hint="Drivers owe the platform its share after cash trips." />
            : <DataTable columns={columns} rows={list.data.items} />}
      <Pager data={list.data} onPage={list.setPage} />
    </section>
  );
}

function Collections({ version }) {
  const list = useList((query) => api.get('/admin/cash/collections', query), { search: '', method: '' });
  useRefreshOn(version, list.reload);
  const columns = [
    { label: 'Receipt', render: (c) => <span className="mono">{c.receiptNo}</span> },
    { label: 'When', render: (c) => dateTime(c.createdAt) },
    { label: 'Driver', render: (c) => <>{c.driver?.name || 'Driver'}<div className="muted small">{c.driver?.phone}</div></> },
    { label: 'Paid by', render: (c) => <>{methodLabel(c.method)}{c.reference && <div className="muted small">{c.reference}</div>}</> },
    { label: 'Recorded by', render: (c) => <>{c.collectedByName || '—'}{c.note && <div className="muted small">{c.note}</div>}</> },
    { label: 'Wallet after', align: 'right', render: (c) => rupees(c.balanceAfter) },
    { label: 'Amount', align: 'right', render: (c) => <strong>{rupees(c.amount)}</strong> },
  ];
  return (
    <section className="card card-flush">
      <div className="card-head" style={{ padding: '16px 18px 0' }}>
        <h2>Collections</h2>
        {list.data && <span className="muted small">{count(list.data.total, 'receipt')} · {rupees(list.data.totalAmount)}</span>}
      </div>
      <div className="filters">
        <input type="search" placeholder="Receipt, reference or driver" aria-label="Search collections" value={list.filters.search} onChange={(e) => list.setFilter('search', e.target.value)} />
        <select aria-label="Paid by" value={list.filters.method} onChange={(e) => list.setFilter('method', e.target.value)}>
          <option value="">Any method</option>
          {METHODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} />
        : list.loading && !list.data ? <Spinner />
          : !list.data.items.length ? <Empty title="No collections recorded" />
            : <DataTable columns={columns} rows={list.data.items} />}
      <Pager data={list.data} onPage={list.setPage} />
    </section>
  );
}

export default function Cash({ me }) {
  const [range, setRange] = useState({ from: isoDay(new Date(Date.now() - 29 * 86400000)), to: isoDay(new Date()) });
  const [recording, setRecording] = useState(null);
  const [version, setVersion] = useState(0); // bumps after a payment so every panel refetches

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Cash collection</h1>
          <p>Drivers keep the fare on cash trips and owe the platform its share. Record what they pay at the office.</p>
        </div>
        <div className="row">
          <Field label="From"><input type="date" value={range.from} max={range.to} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="To"><input type="date" value={range.to} min={range.from} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        </div>
      </div>
      <div className="stack">
        <Summary range={range} version={version} />
        <Owing me={me} onRecord={setRecording} version={version} />
        <Collections version={version} />
      </div>
      {recording && <CollectionModal driver={recording} onClose={() => setRecording(null)} onDone={() => setVersion((v) => v + 1)} />}
    </>
  );
}
