// Keeps claims that wait for an approver's signature in a private Vercel Blob store.
// The random id in the link is the only key: whoever has the link can read and sign that claim.
// Files travel in parts because a Vercel Function accepts at most 4.5 MB per request.
//   claims/<id>/<kind>-<attempt>-<n>   file parts, kind o = original, s = signed
//   claims/<id>/<kind>.json            written last and never overwritten, so a claim is signed at most once
import { get, put } from '@vercel/blob';

const DAYS = 60, MAX_PART = 4 * 1024 * 1024, MAX_PARTS = 8;
const ID = /^[A-Za-z0-9_-]{22}$/, TRY = /^[a-z0-9]{8}$/, KIND = /^[os]$/;
const HEAD = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body, status = 200) => Response.json(body, { status, headers: HEAD });
const fail = (error, status = 400) => json({ error }, status);
const opts = type => ({ access: 'private', contentType: type, ttlDays: DAYS, addRandomSuffix: false });

async function meta(id, kind) {
  const r = await get(`claims/${id}/${kind}.json`, { access: 'private', useCache: false });
  return r && r.statusCode === 200 ? new Response(r.stream).json() : null;
}
const guarded = fn => async request => {
  try { return await fn(request, new URL(request.url).searchParams); }
  catch (e) { console.error(e); return fail('Penyimpanan online lagi bermasalah atau belum aktif', 500); }
};

export const GET = guarded(async (request, q) => {
  const id = q.get('id') || '', kind = q.get('kind');
  if (!ID.test(id)) return fail('Link nggak valid');
  if (!kind) {
    const [o, s] = await Promise.all([meta(id, 'o'), meta(id, 's')]);
    return o ? json({ name: o.name, original: o, signed: s }) : fail('Klaim nggak ketemu atau link-nya udah hangus', 404);
  }
  const n = Number(q.get('n')), attempt = q.get('try') || '';
  if (!KIND.test(kind) || !TRY.test(attempt) || !Number.isInteger(n) || n < 0 || n >= MAX_PARTS) return fail('Permintaan nggak valid');
  const r = await get(`claims/${id}/${kind}-${attempt}-${n}`, { access: 'private' });
  if (!r || r.statusCode !== 200) return fail('File nggak ketemu', 404);
  return new Response(r.stream, { headers: { ...HEAD, 'Content-Type': 'application/octet-stream' } });
});

export const POST = guarded(async (request, q) => {
  const id = q.get('id') || '', kind = q.get('kind') || '', attempt = q.get('try') || '';
  if (!ID.test(id) || !KIND.test(kind) || !TRY.test(attempt)) return fail('Permintaan nggak valid');
  const origin = request.headers.get('origin');
  if (origin && new URL(origin).host !== (request.headers.get('x-forwarded-host') || request.headers.get('host'))) return fail('Ditolak', 403);
  if (kind === 's' && !(await meta(id, 'o'))) return fail('Klaim nggak ketemu atau link-nya udah hangus', 404);
  if (await meta(id, kind)) return fail(kind === 's' ? 'Klaim ini udah ditandatangani' : 'Klaim ini udah ada', 409);

  if (q.get('done')) {
    const b = await request.json(), parts = Number(b.parts);
    if (!Number.isInteger(parts) || parts < 1 || parts > MAX_PARTS) return fail('Permintaan nggak valid');
    const name = String(b.name || 'Reimbursement.pdf').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 120);
    const info = { name, parts, try: attempt, at: new Date().toISOString() };
    try { await put(`claims/${id}/${kind}.json`, JSON.stringify(info), opts('application/json')); }
    catch (e) { if (await meta(id, kind)) return fail('Klaim ini udah ditandatangani', 409); throw e; }
    return json(info);
  }
  const n = Number(q.get('n'));
  if (!Number.isInteger(n) || n < 0 || n >= MAX_PARTS) return fail('File terlalu besar', 413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (!body.length || body.length > MAX_PART) return fail('File terlalu besar', 413);
  if (n === 0 && new TextDecoder('latin1').decode(body.subarray(0, 1024)).indexOf('%PDF-') < 0) return fail('File harus PDF');
  await put(`claims/${id}/${kind}-${attempt}-${n}`, Buffer.from(body), opts('application/octet-stream'));
  return json({ ok: true });
})
