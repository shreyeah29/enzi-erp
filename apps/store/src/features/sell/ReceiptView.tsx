import { Button, Group, Stack, Title } from '@mantine/core';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import type { Receipt } from '../../api/types.js';
import { useIdempotentAction } from '../../api/useIdempotentAction.js';
import { useAuth } from '../../auth/AuthProvider.js';
import { notifySuccess } from '../../components/notify.js';
import { ActionError, fmtDate, fmtTime, isZero, rupees } from '../../components/ui.js';
import { TENDER_LABEL } from './TenderPanel.js';

/** The printed GST receipt (spec §10.9, OD-30): 80 mm layout; only this block prints. */
export function ReceiptPaper({ r }: { r: Receipt }) {
  return (
    <div className="receipt" aria-label="Receipt">
      <div>
        <b>{r.seller.legalName}</b>
      </div>
      <div>
        {r.seller.store} ({r.seller.storeCode}){r.seller.city ? `, ${r.seller.city}` : ''}
      </div>
      {r.seller.gstin && <div>GSTIN {r.seller.gstin}</div>}
      <div>
        <b>
          {r.title}
          {r.duplicate ? ' · DUPLICATE' : ''}
          {r.cancelled ? ' · CANCELLED' : ''}
        </b>
      </div>
      {r.invoiceNo && <div>Invoice {r.invoiceNo}</div>}
      {r.creditNoteNo && <div>Credit note {r.creditNoteNo}</div>}
      {r.originalInvoiceNo && <div>Against invoice {r.originalInvoiceNo}</div>}
      <div>
        Receipt {r.saleNo} · {fmtDate(r.date)} {fmtTime(r.date)}
      </div>
      {r.placeOfSupply && <div>Place of supply {r.placeOfSupply}</div>}
      <hr />
      <table>
        <tbody>
          {r.lines.map((l, i) => (
            <tr key={i}>
              <td>
                {l.description || l.skuCode}
                <br />
                HSN {l.hsnCode ?? '—'} · {l.qty} × {rupees(l.unitPrice)} · GST {l.taxRatePct}%
                {l.inspectionOutcome ? ` · ${l.inspectionOutcome}` : ''}
              </td>
              <td className="num">{rupees(l.lineNet)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <hr />
      <table>
        <tbody>
          <tr>
            <td>Taxable</td>
            <td className="num">{rupees(r.totals.taxable)}</td>
          </tr>
          <tr>
            <td>CGST</td>
            <td className="num">{rupees(r.totals.cgst)}</td>
          </tr>
          <tr>
            <td>SGST</td>
            <td className="num">{rupees(r.totals.sgst)}</td>
          </tr>
          {!isZero(r.totals.rounding) && (
            <tr>
              <td>Rounding</td>
              <td className="num">{rupees(r.totals.rounding)}</td>
            </tr>
          )}
          <tr>
            <td>
              <b>Total</b>
            </td>
            <td className="num">
              <b>{rupees(r.totals.payable)}</b>
            </td>
          </tr>
          {!isZero(r.totals.refundToStoreCredit) && (
            <tr>
              <td>Refund to store credit</td>
              <td className="num">{rupees(r.totals.refundToStoreCredit)}</td>
            </tr>
          )}
          {r.tenders.map((t, i) => (
            <tr key={`t${i}`}>
              <td>
                {TENDER_LABEL[t.tenderType]}
                {t.cardLast4 ? ` ****${t.cardLast4}` : ''}
                {t.reference ? ` ${t.reference}` : ''}
                {t.points ? ` (${t.points} pts)` : ''}
                {t.tenderType === 'cash' && t.tendered ? ` · tendered ${rupees(t.tendered)}` : ''}
                {t.tenderType === 'cash' && !isZero(t.change) ? ` · change ${rupees(t.change)}` : ''}
              </td>
              <td className="num">{rupees(t.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {r.member && (
        <>
          <hr />
          <div>
            Member {r.member.memberNo} ({r.member.tier})
          </div>
          <div>Points earned (pending): {r.member.pointsEarnedPending}</div>
          <div>Points balance: {r.member.pointsBalance}</div>
        </>
      )}
    </div>
  );
}

/**
 * After completion (spec §12.4): the receipt preview, the channel choice (print / WhatsApp / e-mail), reprint
 * (marked DUPLICATE and audited) and NEW SALE.
 */
export function ReceiptView({
  saleId,
  receipt,
  hasCustomer,
  onNew,
  newLabel = 'New sale',
}: {
  saleId: string;
  receipt: Receipt;
  hasCustomer: boolean;
  onNew: () => void;
  newLabel?: string;
}) {
  const api = useApi();
  const { can } = useAuth();
  const [shown, setShown] = useState(receipt);
  const reprint = useIdempotentAction(() => api.pos.reprint(saleId));
  const send = useIdempotentAction((_k: string, channel: 'whatsapp' | 'email') =>
    api.pos.sendReceipt(saleId, channel),
  );
  const sendTo = (channel: 'whatsapp' | 'email') =>
    void send
      .run(channel)
      .then(() => notifySuccess(`Receipt sent by ${channel === 'email' ? 'e-mail' : 'WhatsApp'}.`, 'Sent'))
      .catch(() => undefined);

  return (
    <Stack>
      <Title order={1} fz="h3">
        {receipt.title} {receipt.invoiceNo ?? receipt.creditNoteNo ?? ''} completed
      </Title>
      <ReceiptPaper r={shown} />
      <Group>
        <Button onClick={() => window.print()}>Print</Button>
        {hasCustomer && can('pos.receipt.reprint') && (
          <>
            <Button variant="light" loading={send.busy} onClick={() => sendTo('whatsapp')}>
              Send on WhatsApp
            </Button>
            <Button variant="light" loading={send.busy} onClick={() => sendTo('email')}>
              Send by e-mail
            </Button>
          </>
        )}
        {can('pos.receipt.reprint') && (
          <Button
            variant="default"
            loading={reprint.busy}
            onClick={() =>
              void reprint
                .run()
                .then((r) => {
                  setShown(r);
                  setTimeout(() => window.print(), 0);
                })
                .catch(() => undefined)
            }
          >
            Reprint (duplicate)
          </Button>
        )}
        <Button color="green" size="lg" onClick={onNew}>
          {newLabel}
        </Button>
      </Group>
      <ActionError error={send.error ?? reprint.error} />
    </Stack>
  );
}
