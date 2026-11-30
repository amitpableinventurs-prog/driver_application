import { useState } from 'react';
import { Field, Modal, rupees, useAction, useToast } from '@shared/ui.jsx';
import { api } from '../client.js';

export const METHODS = [['cash', 'Cash'], ['upi', 'UPI'], ['bank_transfer', 'Bank transfer']];
export const methodLabel = (value) => METHODS.find(([key]) => key === value)?.[1] || value;

const REFERENCE_LABEL = { cash: 'Reference (optional)', upi: 'UPI transaction ID', bank_transfer: 'UTR number' };

/** Records dues a driver paid at the office. The amount starts at everything the driver owes. */
export function CollectionModal({ driver, onClose, onDone }) {
  const dues = Math.max(0, -driver.walletBalance);
  const [form, setForm] = useState({ amount: String(dues), method: 'cash', reference: '', note: '' });
  const [run, busy] = useAction();
  const toast = useToast();
  const set = (key) => (event) => setForm({ ...form, [key]: event.target.value });

  const submit = async (event) => {
    event.preventDefault();
    const receipt = await run(() => api.post('/admin/cash/collections', {
      driverId: driver._id,
      amount: Number(form.amount),
      method: form.method,
      reference: form.reference.trim() || undefined,
      note: form.note.trim() || undefined,
    }));
    if (!receipt) return;
    toast(`Receipt ${receipt.receiptNo}: ${rupees(receipt.amount)} received`);
    onDone(receipt);
    onClose();
  };

  return (
    <Modal title={`Record dues from ${driver.name || driver.phone}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="muted">Owes {rupees(dues)}. Saving credits the driver's wallet and sends them the receipt number.</p>
        <Field label="Amount received (₹)">
          <input type="number" min="1" max={dues} step="1" required autoFocus value={form.amount} onChange={set('amount')} />
        </Field>
        <Field label="Paid by">
          <select value={form.method} onChange={set('method')}>
            {METHODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <Field label={REFERENCE_LABEL[form.method]}>
          <input required={form.method !== 'cash'} maxLength={100} value={form.reference} onChange={set('reference')} />
        </Field>
        <Field label="Note (optional)"><input maxLength={300} value={form.note} onChange={set('note')} /></Field>
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>Back</button>
          <button className="btn btn-primary" disabled={busy || dues === 0}>Record and issue receipt</button>
        </div>
      </form>
    </Modal>
  );
}
