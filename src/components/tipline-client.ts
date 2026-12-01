// Browser helpers shared by the tip line report and follow-up forms: file preparation
// (type check by magic bytes, EXIF removal), sealed uploads and the save-as-text download.
// Loaded only by TiplineReportForm / TiplineFollowUp, which render only when TIPLINE_LIVE is on.
import { TIPLINE_API } from '~/data/tipline';
import { sealBytes } from '~/lib/tipline-crypto';
import { fileTypeOk, type FileKind } from '~/components/tipline-report-logic';

export interface Prepared { kind: FileKind; bytes: Uint8Array }

/** Re-encodes an image through a canvas as JPEG 0.9: the new file carries no EXIF or location data. */
async function reencode(file: File): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; // PNG transparency becomes white, not black
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob) throw new Error('reencode');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Checks each file by its bytes (not its name) and strips image metadata. Throws a reporter-facing message. */
export async function prepareFiles(files: File[]): Promise<Prepared[]> {
  const out: Prepared[] = [];
  for (const f of files) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    const kind = fileTypeOk(bytes);
    if (!kind) throw new Error(`"${f.name}" is not a JPG, PNG or PDF file.`);
    if (kind === 'pdf') out.push({ kind, bytes });
    else {
      try {
        out.push({ kind: 'jpg', bytes: await reencode(f) });
      } catch {
        throw new Error(`"${f.name}" could not be read as an image.`);
      }
    }
  }
  return out;
}

export async function sealFiles(ck: string, files: Prepared[]) {
  return Promise.all(files.map(f => sealBytes(ck, f.bytes)));
}

/** PUTs each sealed file to its slot. Returns how many failed. */
export async function uploadFiles(
  caseId: string, uploads: { slot: number; token: string }[], sealed: { iv: string; ct: Uint8Array<ArrayBuffer> }[],
): Promise<number> {
  let failed = 0;
  for (const u of uploads) {
    const s = sealed[u.slot - 1];
    if (!s) continue;
    try {
      const res = await fetch(`${TIPLINE_API}/reports/${encodeURIComponent(caseId)}/files/${u.slot}`, {
        method: 'PUT',
        headers: { 'x-upload-token': u.token, 'x-iv': s.iv, 'content-type': 'application/octet-stream' },
        body: s.ct,
      });
      if (!res.ok) failed++;
    } catch {
      failed++;
    }
  }
  return failed;
}

export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function randomSalt(): string {
  const u = crypto.getRandomValues(new Uint8Array(16)); // intake requires exactly 16 bytes
  return btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${TIPLINE_API}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

export function turnstileToken(scope: Element): string {
  return scope.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value ?? '';
}

export function resetTurnstile(scope: Element): void {
  const el = scope.querySelector('.cf-turnstile');
  if (el) (window as unknown as { turnstile?: { reset(el: Element): void } }).turnstile?.reset(el);
}
