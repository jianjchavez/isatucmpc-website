// Print view (spec 8.3): fills the letterhead print sheet in EthicsViewer.astro and opens the print dialog.
// The diagonal watermark is position: fixed in print CSS, so the browser repeats it on every page.
// The sheet is emptied again after printing so no decrypted copy stays in the page.
import { $ } from '~/components/tipline-viewer-dom';

export function printSheet(title: string, body: Node[], watermark: string | null): void {
  const sheet = $('ev-print');
  $('ev-print-title').textContent = title;
  $('ev-print-body').replaceChildren(...body);
  const wm = $('ev-print-wm');
  wm.textContent = watermark ?? '';
  wm.hidden = !watermark;
  sheet.dataset.ready = '1';
  addEventListener('afterprint', clearSheet, { once: true });
  window.print();
}

export function clearSheet(): void {
  $('ev-print-body').replaceChildren();
  $('ev-print-title').textContent = '';
  $('ev-print-wm').textContent = '';
  delete $('ev-print').dataset.ready;
}
