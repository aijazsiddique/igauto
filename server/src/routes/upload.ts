import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { HttpError } from '../util/errors.js';
import { linkStatus, present, receiveLinkUpload, waitForMedia } from '../services/postMedia.js';

const TOKEN = /^[A-Za-z0-9_-]{30,64}$/;

/**
 * One-time upload links made by the create_upload_link MCP tool (or POST /api/v1/media/upload-link):
 * PUT or POST the raw file as the body (curl -T video.mp4 URL). The token in the URL is the only key.
 */
export async function uploadRoutes(app: FastifyInstance) {
  // Take any body as a raw stream (no JSON or multipart parsing, no 2 MB body limit; the service enforces its own limit)
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

  const token = (req: FastifyRequest) => {
    const t = String((req.params as any).token ?? '');
    if (!TOKEN.test(t)) throw new HttpError(404, 'Upload link not found');
    return t;
  };

  const receive = async (req: FastifyRequest) => {
    const body = ((req.body as Readable | undefined) ?? req.raw) as Readable;
    const len = Number(req.headers['content-length']);
    const row = await receiveLinkUpload(token(req), body, req.headers['content-type'], Number.isFinite(len) && len > 0 ? len : undefined);
    // Give the check / conversion a moment so the answer usually says "ready"
    return present(await waitForMedia(row.id, 20));
  };
  const limit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.put('/upload/:token', limit, receive);
  app.post('/upload/:token', limit, receive);
  app.get('/upload/:token', limit, async (req) => linkStatus(token(req)));
}
