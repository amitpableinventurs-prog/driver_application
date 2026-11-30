import { useState } from 'react';
import { Field, Modal, percent, useAction } from '@shared/ui.jsx';
import { api } from '../client.js';

/** Sets a custom commission rate for one driver. It applies to bookings the driver accepts from now on. */
export function DriverRateModal({ driver, defaultPercent, onClose, onDone }) {
  const [value, setValue] = useState(driver.commissionPercent ?? '');
  const [run, busy] = useAction();
  const submit = async (event) => {
    event.preventDefault();
    const saved = await run(
      () => api.patch(`/admin/drivers/${driver._id}/commission`, { commissionPercent: Number(value) }),
      `Commission for ${driver.name || 'the driver'} set to ${percent(value)}`,
    );
    if (saved) { onDone(); onClose(); }
  };
  return (
    <Modal title={`Commission for ${driver.name || driver.phone}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Field
          label="Custom rate (%)"
          hint={`Replaces the plan and default rates (default ${percent(defaultPercent)}) on bookings this driver accepts from now on. Trips already accepted keep their rate.`}
        >
          <input type="number" min="0" max="100" step="0.5" required autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>Back</button>
          <button className="btn btn-primary" disabled={busy}>Save rate</button>
        </div>
      </form>
    </Modal>
  );
}
