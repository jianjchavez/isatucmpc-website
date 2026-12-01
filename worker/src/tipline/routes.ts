// Ethics tip line API, mounted at /api/tipline (spec section 7). Off by default.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { tiplineOn, type TiplineEnv } from './env';
import { capBody, getRecipients, MAX_BODY_BYTES, MAX_FILES_BYTES, submitReport, uploadFile } from './intake';
import { getSalts, getThread, postReply } from './followup';
import { requireActive, requireActiveEthics, requireMember, type MemberApp } from './auth';
import { activate, createInvite, deactivate, enroll, listMembers, login } from './members';
import { blockMember, getCase, getFile, grantCase, listCases, printCase, revokeGrant } from './cases';

export const tipline = new Hono<MemberApp>();

// The gate comes first: when off or unbound, nothing (not even CORS) reveals the routes exist.
tipline.use('*', async (c, next) => {
  if (!tiplineOn(c.env)) return c.json({ error: 'not-found' }, 404);
  await next();
});

const allowedOrigins = (env: TiplineEnv) => env.SITE_ORIGIN.split(',').map(o => o.trim()).filter(Boolean);

tipline.use(
  '*',
  cors({
    origin: (origin, c) => (allowedOrigins(c.env).includes(origin) ? origin : null),
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['content-type', 'authorization', 'x-upload-token', 'x-iv'],
    maxAge: 86400,
  }),
);

// Every state-changing method must come from the site (GET and preflight are exempt).
tipline.use('*', async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'OPTIONS') return next();
  const origin = c.req.header('origin');
  if (!origin || !allowedOrigins(c.env).includes(origin)) return c.json({ error: 'forbidden' }, 403);
  await next();
});

// Case routes are for active key holders only. Hono runs middleware only for handlers registered
// after it, so this guard comes before every route: Task 6 case routes MUST stay below it.
tipline.use('/cases', requireMember, requireActive);
tipline.use('/cases/*', requireMember, requireActive);

// Liveness probe for the gate; reveals nothing beyond "the tip line is on".
tipline.get('/_ping', c => c.json({ ok: true }));

// Public intake (spec 4.1): ciphertext only.
tipline.get('/recipients', getRecipients);
tipline.post('/reports', capBody(MAX_BODY_BYTES), submitReport);
tipline.put('/reports/:caseId/files/:slot', capBody(MAX_FILES_BYTES), uploadFile);

// Reporter follow-up (spec 4.2): code + phrase-derived token; replies are sealed in the browser.
tipline.post('/follow-up/salts', capBody(4 * 1024), getSalts);
tipline.post('/follow-up', capBody(4 * 1024), getThread);
tipline.post('/follow-up/messages', capBody(MAX_BODY_BYTES), postReply);

// Committee (spec 4.3-4.6): signed bearer token; status is re-read on every request.
tipline.post('/auth/enroll', capBody(16 * 1024), enroll);
tipline.post('/auth/login', capBody(4 * 1024), login);
tipline.post('/invites', capBody(4 * 1024), requireMember, requireActiveEthics, createInvite);
tipline.get('/members', requireMember, requireActive, listMembers);
tipline.post('/members/:id/activate', capBody(MAX_BODY_BYTES), requireMember, requireActiveEthics, activate);
tipline.post('/members/:id/deactivate', capBody(4 * 1024), requireMember, requireActiveEthics, deactivate);

// Case access (spec 4.3, 4.6, 8.3): below the /cases guards; opens, file opens and prints are logged first.
tipline.get('/cases', listCases);
tipline.get('/cases/:id', getCase);
tipline.get('/cases/:id/files/:fileId', getFile);
tipline.post('/cases/:id/print', capBody(4 * 1024), printCase);
tipline.post('/cases/:id/grants', capBody(4 * 1024), requireActiveEthics, grantCase);
tipline.delete('/cases/:id/grants/:memberId', requireActiveEthics, revokeGrant);
tipline.post('/cases/:id/block', capBody(4 * 1024), requireActiveEthics, blockMember);

// Never fall back to Hono's default handler, which logs the error.
tipline.onError((_err, c) => c.json({ error: 'server-error' }, 500));
