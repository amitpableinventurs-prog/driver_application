import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Badge, DataTable, Empty, ErrorBox, Field, Modal, Spinner, TRIP_TYPES,
  percent, rupees, tripType, useAction, useDebounced, useFetch, words,
} from '@shared/ui.jsx';
import { api } from '../client.js';
import { DriverRateModal, RateModal, formatCommissionRate } from '../components/DriverRate.jsx';

const isoDay = (date) => date.toISOString().slice(0, 10);
const CAR_CATEGORIES = ['hatchback', 'sedan', 'suv', 'luxury'];
const TRANSMISSIONS = ['manual', 'automatic'];
const PAYMENT_METHODS = ['cash', 'wallet', 'online'];
const SOURCE_LABELS = { driver: 'Driver override', rule: 'Dynamic rule', plan: 'City plan', default: 'Platform default' };

const money = (key, label) => ({ label, align: 'right', render: (row) => rupees(row[key]) });
const reportColumns = (first) => [
  first,
  { label: 'Trips', align: 'right', key: 'trips' },
  money('fares', 'Fare before tax'),
  money('commission', 'Commission'),
  { label: 'Effective rate', align: 'right', render: (row) => percent(row.effectivePercent) },
  money('driverEarnings', 'Driver earnings'),
];

function ruleChargeLabel(rule) {
  const base = rule.rateType === 'flat' ? `${rupees(rule.value)} flat` : percent(rule.value);
  const caps = [];
  if (rule.rateType === 'percent' && rule.minCommission > 0) caps.push(`min ${rupees(rule.minCommission)}`);
  if (rule.rateType === 'percent' && rule.maxCommission != null) caps.push(`max ${rupees(rule.maxCommission)}`);
  return caps.length ? `${base} (${caps.join(', ')})` : base;
}

function ruleConditions(rule) {
  const parts = [];
  if (rule.city?.name) parts.push(rule.city.name);
  if (rule.bookingType) parts.push(tripType(rule.bookingType));
  if (rule.carCategory) parts.push(words(rule.carCategory));
  if (rule.transmission) parts.push(words(rule.transmission));
  if (rule.paymentMethod) parts.push(words(rule.paymentMethod));
  if (rule.timeWindow && rule.timeWindow !== 'any') parts.push(`${words(rule.timeWindow)} hours`);
  if ((rule.minFare || 0) > 0 && rule.maxFare != null) parts.push(`Fare ${rupees(rule.minFare)}–${rupees(rule.maxFare)}`);
  else if ((rule.minFare || 0) > 0) parts.push(`Fare ≥ ${rupees(rule.minFare)}`);
  else if (rule.maxFare != null) parts.push(`Fare ≤ ${rupees(rule.maxFare)}`);
  return parts.length ? parts : ['Matches all trips'];
}

function DefaultModal({ data, onClose, onDone }) {
  const [rateType, setRateType] = useState(data.defaultType === 'flat' ? 'flat' : 'percent');
  const [value, setValue] = useState(data.defaultType === 'flat' ? data.defaultFlat : data.defaultPercent);
  const [run, busy] = useAction();

  const submit = async (event) => {
    event.preventDefault();
    const numeric = Number(value);
    const body = rateType === 'flat'
      ? { commissionType: 'flat', commissionFlat: Math.round(numeric) }
      : { commissionType: 'percent', commissionPercent: numeric };
    if (await run(() => api.put('/admin/commission/default', body), 'Default commission updated')) {
      onDone();
      onClose();
    }
  };

  return (
    <Modal title="Default platform commission" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="Charge type">
          <select value={rateType} onChange={(e) => { setRateType(e.target.value); setValue(e.target.value === 'flat' ? (data.defaultFlat || 0) : data.defaultPercent); }}>
            <option value="percent">Percentage (% of fare before tax)</option>
            <option value="flat">Flat amount (₹ per trip)</option>
          </select>
        </Field>
        <Field
          label={rateType === 'flat' ? 'Default flat commission (₹)' : 'Default rate (%)'}
          hint="Used whenever no driver override, dynamic rule, or city plan override matches."
        >
          <input
            type="number"
            min="0"
            max={rateType === 'flat' ? '500000' : '100'}
            step={rateType === 'flat' ? '1' : '0.5'}
            required
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>Back</button>
          <button className="btn btn-primary" disabled={busy}>Save default</button>
        </div>
      </form>
    </Modal>
  );
}

function RuleModal({ rule, cities, onClose, onDone }) {
  const [form, setForm] = useState({
    name: rule?.name || '',
    priority: rule?.priority ?? 100,
    isActive: rule?.isActive ?? true,
    city: rule?.city?._id || rule?.city || '',
    bookingType: rule?.bookingType || '',
    carCategory: rule?.carCategory || '',
    transmission: rule?.transmission || '',
    paymentMethod: rule?.paymentMethod || '',
    timeWindow: rule?.timeWindow || 'any',
    minFare: rule?.minFare ?? 0,
    maxFare: rule?.maxFare ?? '',
    rateType: rule?.rateType || 'percent',
    value: rule?.value ?? '',
    minCommission: rule?.minCommission ?? 0,
    maxCommission: rule?.maxCommission ?? '',
    note: rule?.note || '',
  });
  const [run, busy] = useAction();
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });

  const submit = async (event) => {
    event.preventDefault();
    const payload = {
      name: form.name.trim(),
      priority: Number(form.priority || 0),
      isActive: Boolean(form.isActive),
      city: form.city || null,
      bookingType: form.bookingType || null,
      carCategory: form.carCategory || null,
      transmission: form.transmission || null,
      paymentMethod: form.paymentMethod || null,
      timeWindow: form.timeWindow || 'any',
      minFare: Number(form.minFare || 0),
      maxFare: form.maxFare === '' ? null : Number(form.maxFare),
      rateType: form.rateType,
      value: Number(form.value),
      minCommission: form.rateType === 'percent' ? Number(form.minCommission || 0) : 0,
      maxCommission: form.rateType === 'percent' && form.maxCommission !== '' ? Number(form.maxCommission) : null,
      note: form.note.trim() || undefined,
    };
    const save = rule
      ? () => api.patch(`/admin/commission/rules/${rule._id}`, payload)
      : () => api.post('/admin/commission/rules', payload);
    if (await run(save, rule ? 'Rule updated' : 'Rule created')) {
      onDone();
      onClose();
    }
  };

  return (
    <Modal title={rule ? `Edit rule: ${rule.name}` : 'New dynamic commission rule'} onClose={onClose} wide>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Rule name" hint="e.g. SUV Night Surge, High Fare Slab">
            <input required minLength={2} maxLength={80} value={form.name} onChange={set('name')} autoFocus />
          </Field>
          <Field label="Priority" hint="Higher number wins if multiple rules match">
            <input type="number" min="-1000" max="1000" step="1" required value={form.priority} onChange={set('priority')} />
          </Field>
          <Field label="Commission type">
            <select value={form.rateType} onChange={set('rateType')}>
              <option value="percent">Percentage (% of fare before tax)</option>
              <option value="flat">Flat amount (₹ per trip)</option>
            </select>
          </Field>
          <Field label={form.rateType === 'flat' ? 'Flat commission (₹)' : 'Commission rate (%)'}>
            <input
              type="number"
              min="0"
              max={form.rateType === 'flat' ? '500000' : '100'}
              step={form.rateType === 'flat' ? '1' : '0.5'}
              required
              value={form.value}
              onChange={set('value')}
            />
          </Field>
          {form.rateType === 'percent' && (
            <>
              <Field label="Minimum commission (₹)" hint="0 means no floor">
                <input type="number" min="0" step="1" value={form.minCommission} onChange={set('minCommission')} />
              </Field>
              <Field label="Maximum commission cap (₹)" hint="Leave blank for no cap">
                <input type="number" min="0" step="1" placeholder="No cap" value={form.maxCommission} onChange={set('maxCommission')} />
              </Field>
            </>
          )}
        </div>

        <hr className="divider" />
        <h3>Conditions (leave blank for Any)</h3>
        <div className="form-grid">
          <Field label="City">
            <select value={form.city} onChange={set('city')}>
              <option value="">All cities</option>
              {cities.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Booking type">
            <select value={form.bookingType} onChange={set('bookingType')}>
              <option value="">All booking types</option>
              {Object.entries(TRIP_TYPES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
          <Field label="Car category">
            <select value={form.carCategory} onChange={set('carCategory')}>
              <option value="">All car categories</option>
              {CAR_CATEGORIES.map((c) => <option key={c} value={c}>{words(c)}</option>)}
            </select>
          </Field>
          <Field label="Transmission">
            <select value={form.transmission} onChange={set('transmission')}>
              <option value="">Any transmission</option>
              {TRANSMISSIONS.map((t) => <option key={t} value={t}>{words(t)}</option>)}
            </select>
          </Field>
          <Field label="Payment method">
            <select value={form.paymentMethod} onChange={set('paymentMethod')}>
              <option value="">All payment methods</option>
              {PAYMENT_METHODS.map((p) => <option key={p} value={p}>{words(p)}</option>)}
            </select>
          </Field>
          <Field label="Time window">
            <select value={form.timeWindow} onChange={set('timeWindow')}>
              <option value="any">Anytime (day & night)</option>
              <option value="day">Daytime only</option>
              <option value="night">Night hours only</option>
            </select>
          </Field>
          <Field label="Minimum fare before tax (₹)">
            <input type="number" min="0" step="1" value={form.minFare} onChange={set('minFare')} />
          </Field>
          <Field label="Maximum fare before tax (₹)" hint="Leave blank for no upper limit">
            <input type="number" min="0" step="1" placeholder="No limit" value={form.maxFare} onChange={set('maxFare')} />
          </Field>
          <div className="span-2">
            <Field label="Note (optional)">
              <input maxLength={200} placeholder="Internal reason for this rule" value={form.note} onChange={set('note')} />
            </Field>
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} />
          Rule is active
        </label>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{rule ? 'Save changes' : 'Create rule'}</button>
        </div>
      </form>
    </Modal>
  );
}

function DriverPickerModal({ onPick, onClose }) {
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search, 250);
  const { data, loading, error, reload } = useFetch(
    () => api.get('/admin/commission/drivers', { search: debounced, limit: 20 }),
    [debounced],
  );

  return (
    <Modal title="Choose a driver" onClose={onClose} wide>
      <div className="stack">
        <Field label="Search by name or phone">
          <input type="search" placeholder="Type driver name or 10-digit phone" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} />
        </Field>
        {error ? <ErrorBox error={error} onRetry={reload} /> : loading && !data ? <Spinner /> : !data.items.length ? <Empty title="No drivers matched" /> : (
          <DataTable
            rows={data.items}
            columns={[
              { label: 'Driver', render: (d) => <><strong>{d.name || 'Unnamed'}</strong><div className="muted small">{d.phone}</div></> },
              { label: 'City', render: (d) => d.city?.name || '—' },
              { label: 'Current rate', render: (d) => formatCommissionRate(d) || <span className="muted">Standard</span> },
              { label: 'Action', render: (d) => <button className="btn btn-primary" onClick={() => onPick(d)}>Set rate</button> },
            ]}
          />
        )}
      </div>
    </Modal>
  );
}

function RulesAndRates({ me }) {
  const { data, loading, error, reload } = useFetch(() => api.get('/admin/commission'), []);
  const [modal, setModal] = useState(null);
  const [run, busy] = useAction();

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !data) return <Spinner />;

  const can = (permission) => me.permissions.includes(permission);
  const defaultLabel = data.defaultType === 'flat' ? `${rupees(data.defaultFlat)} flat` : percent(data.defaultPercent);

  const toggleRule = async (rule) => {
    const res = await run(
      () => api.patch(`/admin/commission/rules/${rule._id}`, { isActive: !rule.isActive }),
      rule.isActive ? `${rule.name} paused` : `${rule.name} activated`,
    );
    if (res) reload({ quiet: true });
  };

  const deleteRule = async (rule) => {
    if (!window.confirm(`Delete rule "${rule.name}"?`)) return;
    if (await run(() => api.delete(`/admin/commission/rules/${rule._id}`), 'Rule deleted')) reload({ quiet: true });
  };

  const clearPlan = async (plan) => {
    if (await run(() => api.patch(`/admin/commission/plans/${plan._id}`, { commissionType: null, commissionPercent: null, commissionFlat: null }), 'Plan is back on standard commission')) {
      reload({ quiet: true });
    }
  };

  const clearDriver = async (driver) => {
    if (await run(() => api.patch(`/admin/drivers/${driver._id}/commission`, { commissionType: null, commissionPercent: null, commissionFlat: null }), `${driver.name || driver.phone} is back on the standard rate`)) {
      reload({ quiet: true });
    }
  };

  return (
    <div className="stack">
      <div className="tiles">
        <div className="tile">
          <div className="row-between">
            <span>Platform default</span>
            <button className="btn" onClick={() => setModal({ kind: 'default' })}>Change</button>
          </div>
          <strong>{defaultLabel}</strong>
          <small>{data.defaultType === 'flat' ? 'Fixed per trip when no rule or override applies' : 'Of fare before tax, when no rule or override applies'}</small>
        </div>
        <div className="tile">
          <span>Active dynamic rules</span>
          <strong>{data.rules.filter((r) => r.isActive).length}</strong>
          <small>{data.rules.length} total configured</small>
        </div>
        <div className="tile">
          <span>Plan overrides</span>
          <strong>{data.plans.length}</strong>
          <small>Out of {data.allPlans.length} pricing plans</small>
        </div>
        <div className="tile">
          <span>Driver overrides</span>
          <strong>{data.drivers.length}</strong>
          <small>Custom per-driver rates</small>
        </div>
      </div>

      <section className="card card-flush">
        <div className="card-head" style={{ padding: '16px 18px 0' }}>
          <div>
            <h2>Dynamic commission rules</h2>
            <p className="muted small">Apply automatically by city, booking type, car category, transmission, payment method, fare slab, or night hours.</p>
          </div>
          <button className="btn btn-primary" onClick={() => setModal({ kind: 'rule', rule: null })}>Add rule</button>
        </div>
        {data.rules.length === 0 ? (
          <Empty title="No dynamic rules yet" hint="Add a rule to vary commission by car category, fare range, city, payment method, or night hours." />
        ) : (
          <DataTable
            rows={data.rules}
            columns={[
              {
                label: 'Rule',
                render: (r) => (
                  <>
                    <strong>{r.name}</strong>
                    {r.note && <div className="muted small">{r.note}</div>}
                  </>
                ),
              },
              {
                label: 'Conditions',
                render: (r) => (
                  <div className="row" style={{ gap: 6 }}>
                    {ruleConditions(r).map((text) => <span key={text} className="badge">{text}</span>)}
                  </div>
                ),
              },
              { label: 'Commission', align: 'right', render: (r) => <strong>{ruleChargeLabel(r)}</strong> },
              { label: 'Priority', align: 'right', key: 'priority' },
              { label: 'Status', render: (r) => <Badge value={r.isActive ? 'active' : 'disabled'} label={r.isActive ? 'Active' : 'Paused'} /> },
              {
                label: 'Action',
                render: (r) => (
                  <div className="row">
                    <button className="btn" onClick={() => setModal({ kind: 'rule', rule: r })}>Edit</button>
                    <button className="btn" disabled={busy} onClick={() => toggleRule(r)}>{r.isActive ? 'Pause' : 'Enable'}</button>
                    <button className="btn btn-danger" disabled={busy} onClick={() => deleteRule(r)}>Delete</button>
                  </div>
                ),
              },
            ]}
          />
        )}
      </section>

      <div className="detail-grid">
        <section className="card card-flush">
          <div className="card-head" style={{ padding: '16px 18px 0' }}>
            <div>
              <h2>Drivers with their own rate</h2>
              <span className="muted small">Highest priority — overrides rules, plans, and default</span>
            </div>
            <button className="btn btn-primary" onClick={() => setModal({ kind: 'pickDriver' })}>Set driver rate</button>
          </div>
          {data.drivers.length === 0 ? <Empty title="Every driver uses rules, plan, or default rate" /> : (
            <DataTable
              rows={data.drivers}
              columns={[
                { label: 'Driver', render: (d) => <>{can('drivers') ? <Link to={`/drivers/${d._id}`}>{d.name || d.phone}</Link> : <strong>{d.name || d.phone}</strong>}<div className="muted small">{d.phone}</div></> },
                { label: 'City', render: (d) => d.city?.name || '—' },
                { label: 'Rate', align: 'right', render: (d) => <strong>{formatCommissionRate(d)}</strong> },
                {
                  label: 'Action',
                  render: (d) => (
                    <div className="row">
                      <button className="btn" onClick={() => setModal({ kind: 'driverRate', driver: d })}>Change</button>
                      <button className="btn" disabled={busy} onClick={() => clearDriver(d)}>Use standard</button>
                    </div>
                  ),
                },
              ]}
            />
          )}
        </section>

        <section className="card card-flush">
          <div className="card-head" style={{ padding: '16px 18px 0' }}>
            <div>
              <h2>City & plan rates</h2>
              <span className="muted small">Used when no driver rate or dynamic rule matches</span>
            </div>
          </div>
          {data.allPlans.length === 0 ? <Empty title="No pricing plans configured" /> : (
            <DataTable
              rows={data.allPlans}
              columns={[
                {
                  label: 'Plan',
                  render: (p) => (
                    <>
                      <strong>{p.city?.name || 'City'}</strong> · {tripType(p.bookingType)}
                      {!p.isActive && <span className="muted small"> (off)</span>}
                    </>
                  ),
                },
                {
                  label: 'Rate',
                  align: 'right',
                  render: (p) => formatCommissionRate(p) ? <strong>{formatCommissionRate(p)}</strong> : <span className="muted">Default</span>,
                },
                {
                  label: 'Action',
                  render: (p) => (
                    <div className="row">
                      <button className="btn" onClick={() => setModal({ kind: 'planRate', plan: p })}>{formatCommissionRate(p) ? 'Change' : 'Set'}</button>
                      {formatCommissionRate(p) && <button className="btn" disabled={busy} onClick={() => clearPlan(p)}>Reset</button>}
                    </div>
                  ),
                },
              ]}
            />
          )}
        </section>
      </div>

      {modal?.kind === 'default' && <DefaultModal data={data} onClose={() => setModal(null)} onDone={() => reload({ quiet: true })} />}
      {modal?.kind === 'rule' && <RuleModal rule={modal.rule} cities={data.cities} onClose={() => setModal(null)} onDone={() => reload({ quiet: true })} />}
      {modal?.kind === 'pickDriver' && (
        <DriverPickerModal
          onClose={() => setModal(null)}
          onPick={(driver) => setModal({ kind: 'driverRate', driver })}
        />
      )}
      {modal?.kind === 'driverRate' && (
        <DriverRateModal
          driver={modal.driver}
          defaultPercent={data.defaultPercent}
          defaultType={data.defaultType}
          defaultFlat={data.defaultFlat}
          onClose={() => setModal(null)}
          onDone={() => reload({ quiet: true })}
        />
      )}
      {modal?.kind === 'planRate' && (
        <RateModal
          title={`${modal.plan.city?.name || 'City'} · ${tripType(modal.plan.bookingType)}`}
          hint={`Overrides the platform default (${defaultLabel}) for this city and booking type whenever no driver override or dynamic rule matches.`}
          initialType={modal.plan.commissionType}
          initialPercent={modal.plan.commissionPercent}
          initialFlat={modal.plan.commissionFlat}
          onSave={(payload) => api.patch(`/admin/commission/plans/${modal.plan._id}`, payload)}
          onClose={() => setModal(null)}
          onDone={() => reload({ quiet: true })}
        />
      )}
    </div>
  );
}

function Simulator() {
  const { data: config, loading, error, reload } = useFetch(() => api.get('/admin/commission'), []);
  const { data: driversData } = useFetch(() => api.get('/admin/commission/drivers', { limit: 20 }), []);
  const [form, setForm] = useState({
    cityId: '',
    bookingType: 'hourly',
    carCategory: 'sedan',
    transmission: 'manual',
    paymentMethod: 'cash',
    subtotal: 800,
    extraCharges: 0,
    isNight: false,
    driverId: '',
  });
  const [result, setResult] = useState(null);
  const [run, busy] = useAction();

  useEffect(() => {
    if (config?.cities?.length && !form.cityId) {
      setForm((prev) => ({ ...prev, cityId: config.cities[0]._id }));
    }
  }, [config, form.cityId]);

  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (loading && !config) return <Spinner />;

  const simulate = async (event) => {
    event?.preventDefault();
    const payload = {
      ...form,
      cityId: form.cityId || undefined,
      driverId: form.driverId || undefined,
      subtotal: Number(form.subtotal || 0),
      extraCharges: Number(form.extraCharges || 0),
    };
    const res = await run(() => api.post('/admin/commission/preview', payload));
    if (res) setResult(res);
  };

  return (
    <div className="detail-grid">
      <form className="card stack" onSubmit={simulate}>
        <h2>Test trip parameters</h2>
        <div className="form-grid">
          <Field label="City">
            <select value={form.cityId} onChange={(e) => setForm({ ...form, cityId: e.target.value })}>
              <option value="">Any / none selected</option>
              {config.cities.map((c) => <option key={c._id} value={c._id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Booking type">
            <select value={form.bookingType} onChange={(e) => setForm({ ...form, bookingType: e.target.value })}>
              {Object.entries(TRIP_TYPES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </Field>
          <Field label="Car category">
            <select value={form.carCategory} onChange={(e) => setForm({ ...form, carCategory: e.target.value })}>
              {CAR_CATEGORIES.map((c) => <option key={c} value={c}>{words(c)}</option>)}
            </select>
          </Field>
          <Field label="Transmission">
            <select value={form.transmission} onChange={(e) => setForm({ ...form, transmission: e.target.value })}>
              {TRANSMISSIONS.map((t) => <option key={t} value={t}>{words(t)}</option>)}
            </select>
          </Field>
          <Field label="Payment method">
            <select value={form.paymentMethod} onChange={(e) => setForm({ ...form, paymentMethod: e.target.value })}>
              {PAYMENT_METHODS.map((p) => <option key={p} value={p}>{words(p)}</option>)}
            </select>
          </Field>
          <Field label="Driver (optional)">
            <select value={form.driverId} onChange={(e) => setForm({ ...form, driverId: e.target.value })}>
              <option value="">No specific driver</option>
              {(driversData?.items || []).map((d) => (
                <option key={d._id} value={d._id}>
                  {d.name || d.phone}{formatCommissionRate(d) ? ` (${formatCommissionRate(d)})` : ''}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Fare before tax (₹)">
            <input type="number" min="1" step="1" required value={form.subtotal} onChange={(e) => setForm({ ...form, subtotal: e.target.value })} />
          </Field>
          <Field label="Tolls & parking (₹)" hint="Pass-through to driver">
            <input type="number" min="0" step="1" value={form.extraCharges} onChange={(e) => setForm({ ...form, extraCharges: e.target.value })} />
          </Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={form.isNight} onChange={(e) => setForm({ ...form, isNight: e.target.checked })} />
          Trip falls in night hours
        </label>
        <div className="row-end">
          <button className="btn btn-primary" disabled={busy}>Calculate commission</button>
        </div>
      </form>

      <section className="card stack">
        <h2>Result</h2>
        {!result ? (
          <p className="muted">Enter trip details and click <strong>Calculate commission</strong> to see which rule matches and how earnings split.</p>
        ) : (
          <>
            <div>
              <Badge value="active" label={SOURCE_LABELS[result.spec.source] || result.spec.source} />
              {result.spec.ruleName && <span style={{ marginLeft: 8 }}><strong>{result.spec.ruleName}</strong></span>}
            </div>
            <dl className="fare">
              <div>
                <dt>Applied rate</dt>
                <dd>{result.spec.rateType === 'flat' ? `${rupees(result.spec.value)} flat` : percent(result.spec.value)}</dd>
              </div>
              <div><dt>Fare before tax</dt><dd>{rupees(result.subtotal)}</dd></div>
              <div><dt>Commission</dt><dd><strong>{rupees(result.commission)}</strong> ({percent(result.effectivePercent)})</dd></div>
              <div><dt>Driver earning (incl. extras)</dt><dd><strong>{rupees(result.driverEarning)}</strong></dd></div>
            </dl>
          </>
        )}
      </section>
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
    <div className="stack">
      <div className="row-between">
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
              {data.bySource?.length > 0 && (
                <section className="card card-flush">
                  <div className="card-head" style={{ padding: '16px 18px 0' }}><h2>By rule tier</h2></div>
                  <DataTable rowKey="source" rows={data.bySource} columns={reportColumns({ label: 'Source', render: (row) => SOURCE_LABELS[row.source] || words(row.source) })} />
                </section>
              )}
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
                  rowKey="rateKey"
                  rows={data.byRate.map((row, i) => ({ ...row, rateKey: `${row.rateType}:${row.percent ?? row.flat ?? i}` }))}
                  columns={reportColumns({
                    label: 'Rate',
                    render: (row) => {
                      if (row.rateType === 'flat' && row.flat != null) return `${rupees(row.flat)} flat`;
                      if (row.percent == null) return <span className="muted">Not recorded (older trips)</span>;
                      return percent(row.percent);
                    },
                  })}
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
                        {formatCommissionRate(row) && <> <Badge value="active" label={`Own rate ${formatCommissionRate(row)}`} /></>}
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
    </div>
  );
}

export default function Commission({ me }) {
  const [tab, setTab] = useState('rules');
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Commission</h1>
          <p>Driver rate wins first, then matching dynamic rules (by priority), then city plan rate, then platform default. Locked when a driver accepts.</p>
        </div>
        <div className="row">
          <button className={`btn ${tab === 'rules' ? 'btn-primary' : ''}`} onClick={() => setTab('rules')}>Rules &amp; rates</button>
          <button className={`btn ${tab === 'sim' ? 'btn-primary' : ''}`} onClick={() => setTab('sim')}>Simulator</button>
          <button className={`btn ${tab === 'report' ? 'btn-primary' : ''}`} onClick={() => setTab('report')}>Report</button>
        </div>
      </div>
      {tab === 'rules' && <RulesAndRates me={me} />}
      {tab === 'sim' && <Simulator />}
      {tab === 'report' && <Report />}
    </>
  );
}
