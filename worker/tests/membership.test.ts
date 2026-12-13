import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { env as testEnv } from 'cloudflare:test';
import worker from '../src/index';
import { buildOfficePacket, parseApplicant, validSubscription } from '../src/membership/office-packet';

const env = {
  SITE_ORIGIN: 'https://isatucmpc.coop',
  PUBLIC_RL: { limit: async () => ({ success: true }) },
  TO_EMAIL: 'isatucmpc1964@gmail.com',
  RESEND_API_KEY: 'test-key',
  TURNSTILE_SECRET: 'test-secret',
  PMES_DB: testEnv.PMES_DB,
};

const applicant = {
  firstName: 'Juan', middleName: 'Santos', lastName: 'Dela Cruz', extension: '',
  civilStatus: 'Married', spouseName: 'Maria Dela Cruz', contactNumber: '0917 000 0000',
  address: '123 Rizal St., La Paz, Iloilo City', privacyConsent: true,
};

// Full form payload fixture, matching buildApplicantRecord without worker metadata.
const fullRecord = {
  firstName: 'Juan', middleName: 'Santos', lastName: 'Dela Cruz', extension: '',
  email: 'juan@example.com', contactNumber: '09170000000',
  dateOfBirth: '1990-01-01', placeOfBirth: 'Iloilo', gender: 'Male', civilStatus: 'Married',
  presentAddress: '123 Present St., Iloilo', permanentAddress: '456 Permanent St., Iloilo',
  tinNumber: '', gsisSssNumber: '', validIdType: 'PhilID', validIdNumber: '1234',
  membershipType: 'Regular', isatuEmployee: true, campus: 'Leon',
  employmentCategory: 'Employed', statusOfEmployment: 'part-time', profession: 'Teacher',
  associateQualification: '', associateSpecify: '',
  recommender: { name: '', relationship: '', campus: '' },
  spouse: { name: 'Maria Dela Cruz', dateOfBirth: '1991-01-01', contact: '09170000001' },
  parent: { name: '', dateOfBirth: '', contact: '' },
  beneficiaries: [{ fullName: 'Fixture Child', dateOfBirth: '2015-01-01', relationship: 'Child' }],
  emergencyContact: { name: 'Fixture Contact', phone: '09170000002', relationship: 'Sibling' },
  notes: '', shares: 500, years: 3, privacyConsent: true,
};

function submit(extra: Record<string, string>) {
  return worker.fetch(new Request('https://forms.isatucmpc.coop/api/submit', {
    method: 'POST',
    headers: { origin: 'https://isatucmpc.coop', 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Juan Santos Dela Cruz', email: 'juan@example.com', message: 'Membership type: Regular',
      'cf-turnstile-response': 't', 'form-source': 'membership', ...extra,
    }),
  }), env, {} as any);
}

afterEach(() => vi.restoreAllMocks());

async function clearApplications() {
  await testEnv.PMES_DB.batch([
    testEnv.PMES_DB.prepare('DELETE FROM application_payloads'),
    testEnv.PMES_DB.prepare('DELETE FROM membership_applications'),
    testEnv.PMES_DB.prepare('DELETE FROM application_counters'),
  ]);
}

describe('membership subscription rules', () => {
  it('needs at least 500 whole shares and 2 to 3 years (owner ruling 2026-12-13)', () => {
    expect(validSubscription('500', '2')).toBe(true);
    expect(validSubscription('1200', '3')).toBe(true);
    expect(validSubscription('500', '1')).toBe(false);
    expect(validSubscription('500', '4')).toBe(false);
    expect(validSubscription('499', '3')).toBe(false);
    expect(validSubscription('50', '3')).toBe(false);
    expect(validSubscription('500.5', '3')).toBe(false);
    expect(validSubscription('500', '0')).toBe(false);
    expect(validSubscription(undefined, '3')).toBe(false);
  });
});

describe('parseApplicant', () => {
  it('retains the full record spouse and address for the office packet', () => {
    expect(parseApplicant(JSON.stringify(fullRecord))).toMatchObject({
      spouseName: 'Maria Dela Cruz', address: '123 Present St., Iloilo',
    });
  });
  it('prefers the structured fields over legacy fields', () => {
    expect(parseApplicant(JSON.stringify({ ...fullRecord, spouseName: 'Legacy spouse', address: 'Legacy address' })))
      .toMatchObject({ spouseName: 'Maria Dela Cruz', address: '123 Present St., Iloilo' });
  });
  it('uses the permanent address when the present address is empty', () => {
    expect(parseApplicant(JSON.stringify({ ...fullRecord, presentAddress: '' })))
      .toMatchObject({ address: '456 Permanent St., Iloilo' });
  });
  it('falls back to legacy fields when the structured fields are empty', () => {
    expect(parseApplicant(JSON.stringify({ ...fullRecord, spouse: { name: '' }, presentAddress: '', permanentAddress: '',
      spouseName: 'Legacy spouse', address: 'Legacy address' })))
      .toMatchObject({ spouseName: 'Legacy spouse', address: 'Legacy address' });
  });
  it.each([
    { spouse: { name: 123 } }, { spouse: { name: 'x'.repeat(301) } },
    { presentAddress: 123 }, { presentAddress: 'x'.repeat(301) },
  ])('rejects invalid structured packet fields %#', invalid => {
    expect(parseApplicant(JSON.stringify({ ...fullRecord, ...invalid }))).toBeNull();
  });
  it('reads the form JSON', () => {
    expect(parseApplicant(JSON.stringify(applicant))).toEqual(applicant);
  });
  it('rejects malformed or nameless input', () => {
    expect(parseApplicant('not json')).toBeNull();
    expect(parseApplicant(undefined)).toBeNull();
    expect(parseApplicant(JSON.stringify({ ...applicant, lastName: '' }))).toBeNull();
    expect(parseApplicant(JSON.stringify({ ...applicant, address: 'x'.repeat(301) }))).toBeNull();
  });
});

describe('office packet', () => {
  it('fills the 3 office pages', async () => {
    const bytes = await buildOfficePacket(applicant, 'October 23, 2026', 'APP-2026-0001');
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(3);
  });

  it('rejects a subscription under 50 shares before checking Turnstile', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await submit({ shares: '40', years: '3', applicant: JSON.stringify(applicant) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid-subscription' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('attaches the legacy nine-field office packet to the coop email only', async () => {
    await clearApplications();
    const sent: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('turnstile')) return Response.json({ success: true });
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: 'x' });
    });
    const res = await submit({ name: 'Juan Dela Cruz', shares: '500', years: '3', applicant: JSON.stringify(applicant) });
    expect(res.status).toBe(200);
    const { applicationNo } = await res.json() as { applicationNo: string };
    expect(applicationNo).toBe('APP-2026-0001');
    expect(await testEnv.PMES_DB.prepare('SELECT full_name, mobile, email FROM membership_applications WHERE no = ?')
      .bind(applicationNo).first()).toEqual({
      full_name: 'Juan Dela Cruz', mobile: '09170000000', email: 'juan@example.com',
    });
    const [toCoop, toApplicant] = sent;
    expect(toCoop.subject).toBe('[Membership inquiry] Juan Dela Cruz (APP-2026-0001)');
    expect(toCoop.to).toEqual([env.TO_EMAIL]);
    expect(toCoop.attachments[0].filename).toBe('ISATUCMPC_Office_Packet_DelaCruz_Juan.pdf');
    expect(toCoop.html).toContain('Office packet attached');
    const pdf = await PDFDocument.load(Uint8Array.from(atob(toCoop.attachments[0].content), ch => ch.charCodeAt(0)));
    expect(pdf.getPageCount()).toBe(3);
    expect(toApplicant.attachments).toBeUndefined();
    expect(toApplicant.html).toContain('APP-2026-0001');
    expect(toApplicant.html).toContain('0950 108 8310');
    expect(toApplicant.html).toContain('https://m.me/isatu.cmpc');
    expect(toApplicant.html).toContain('<img src="https://isatucmpc.coop/qr/messenger.png"');
  });

  it('contact submit has no applicationNo', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input instanceof Request ? input.url : input);
      return Response.json(url.includes('turnstile') ? { success: true } : { id: 'x' });
    });
    const res = await submit({ 'form-source': 'contact' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('a failed email send returns 502 with no applicationNo', async () => {
    await clearApplications();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input instanceof Request ? input.url : input);
      return Response.json(url.includes('turnstile') ? { success: true } : { error: 'failure' }, { status: url.includes('turnstile') ? 200 : 500 });
    });
    const res = await submit({ shares: '500', years: '3', applicant: JSON.stringify(fullRecord) });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'send-failed' });
  });

  it.each(['', '12345', 'garbled'])('rejects invalid applicant mobile %j before Turnstile or numbering', async mobile => {
    await clearApplications();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, id: 'x' }));
    const res = await submit({ shares: '500', years: '3', applicant: mobile === 'garbled' ? mobile : JSON.stringify({ ...fullRecord, contactNumber: mobile }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid-mobile' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await testEnv.PMES_DB.prepare('SELECT COUNT(*) AS n FROM membership_applications').first()).toEqual({ n: 0 });
    expect(await testEnv.PMES_DB.prepare('SELECT COUNT(*) AS n FROM application_counters').first()).toEqual({ n: 0 });
  });
});
