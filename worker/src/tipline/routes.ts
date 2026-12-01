// Ethics tip line API, mounted at /api/tipline (spec section 7). Off by default.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { tiplineOn, type TiplineEnv } from './env';
import { capBody, getRecipients, MAX_BODY_BYTES, MAX_FILES_BYTES, submitReport, uploadFile } from './intake';
import { getSalts, getThread, postReply } from './followup';
import { requireActive, requireActiveEthics, requireMember, type MemberApp } from './auth';
import { activate, createInvite, deactivate, enroll, listMembers, login } from './members';
import { blockMember, getCase, getFile, grantCase, listCases, printCase, revokeGrant } from './cases';
import { acknowledge, dispose, logOffline, postMessage, postNote, setStatus, stepAside } from './actions';
import { getStats } from './stats';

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

// Case actions (spec 4.3, 8.5; Task 7). Audit members with a grant may add notes and record their own step-aside;
// every other action is Ethics only. /cases/offline is a static path, matched before /cases/:id routes.
tipline.post('/cases/offline', capBody(MAX_BODY_BYTES), requireActiveEthics, logOffline);
tipline.post('/cases/:id/status', capBody(4 * 1024), requireActiveEthics, setStatus);
tipline.post('/cases/:id/acknowledge', capBody(MAX_BODY_BYTES), requireActiveEthics, acknowledge);
tipline.post('/cases/:id/messages', capBody(MAX_BODY_BYTES), requireActiveEthics, postMessage);
tipline.post('/cases/:id/notes', capBody(MAX_BODY_BYTES), postNote);
tipline.post('/cases/:id/step-aside', capBody(64 * 1024), stepAside);
tipline.post('/cases/:id/dispose', capBody(4 * 1024), requireActiveEthics, dispose);

// Figures (spec 4.3.7): counts only, whole quarters, Ethics only.
tipline.get('/stats', requireMember, requireActiveEthics, getStats);

// Never fall back to Hono's default handler, which logs the error.
tipline.onError((_err, c) => c.json({ error: 'server-error' }, 500));
