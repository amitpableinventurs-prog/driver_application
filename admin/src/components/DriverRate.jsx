import { useState } from 'react';
import { Field, Modal, percent, rupees, useAction } from '@shared/ui.jsx';
import { api } from '../client.js';

export function formatCommissionRate(record) {
  if (!record) return null;
  if (record.commissionType === 'flat' && record.commissionFlat != null) {
    return `${rupees(record.commissionFlat)} flat`;
  }
  if (record.commissionPercent != null) {
    return percent(record.commissionPercent);
  }
  return null;
}

/** Modal to set either a percentage or flat commission override on a driver or pricing plan. */
export function RateModal({ title, hint, initialType, initialPercent, initialFlat, onSave, onClose, onDone }) {
  const [rateType, setRateType] = useState(initialType === 'flat' ? 'flat' : 'percent');
  const [value, setValue] = useState(
    initialType === 'flat' ? (initialFlat ?? '') : (initialPercent ?? ''),
  );
  const [run, busy] = useAction();

  const submit = async (event) => {
    event.preventDefault();
    const numeric = Number(value);
    const payload = rateType === 'flat'
      ? { commissionType: 'flat', commissionFlat: Math.round(numeric), commissionPercent: null }
      : { commissionType: 'percent', commissionPercent: numeric, commissionFlat: null };
    const label = rateType === 'flat' ? `${rupees(Math.round(numeric))} flat` : percent(numeric);
    const saved = await run(() => onSave(payload, label), `Commission set to ${label}`);
    if (saved) { onDone(); onClose(); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field label="Charge type">
          <select value={rateType} onChange={(e) => { setRateType(e.target.value); setValue(''); }}>
            <option value="percent">Percentage (% of fare before tax)</option>
            <option value="flat">Flat amount (₹ per trip)</option>
          </select>
        </Field>
        <Field label={rateType === 'flat' ? 'Flat commission (₹)' : 'Commission rate (%)'} hint={hint}>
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
          <button className="btn btn-primary" disabled={busy}>Save rate</button>
        </div>
      </form>
    </Modal>
  );
}

/** Sets a custom commission rate for one driver. It applies to bookings the driver accepts from now on. */
export function DriverRateModal({ driver, defaultPercent, defaultType = 'percent', defaultFlat = 0, onClose, onDone }) {
  const defaultLabel = defaultType === 'flat' ? `${rupees(defaultFlat)} flat` : percent(defaultPercent);
  return (
    <RateModal
      title={`Commission for ${driver.name || driver.phone}`}
      hint={`Replaces dynamic rules, plan rates, and the default (${defaultLabel}) on bookings this driver accepts from now on. Trips already accepted keep their rate.`}
      initialType={driver.commissionType}
      initialPercent={driver.commissionPercent}
      initialFlat={driver.commissionFlat}
      onSave={(payload) => api.patch(`/admin/drivers/${driver._id}/commission`, payload)}
      onClose={onClose}
      onDone={onDone}
    />
  );
}
