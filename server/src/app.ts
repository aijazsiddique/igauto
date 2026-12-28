import Fastify, { FastifyInstance, LogController } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import formbody from '@fastify/formbody';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZodError } from 'zod';
import { config } from './config.js';
import { logger } from './logger.js';
import { HttpError } from './util/errors.js';
import { GraphError } from './graph.js';
import { publicRoutes } from './routes/public.js';
import { apiRoutes } from './routes/api.js';
import { mcpRoutes } from './mcp.js';
import { uploadRoutes } from './routes/upload.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function findWebDist(): string | null {
  const candidates = [process.env.WEB_DIST, path.resolve(here, '../web'), path.resolve(process.cwd(), 'dist/web')].filter(Boolean) as string[];
  for (const c of candidates) if (fs.existsSync(path.join(c, 'index.html'))) return c;
  return null;
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as any,
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
  });

  // One log line per request, without query strings (OAuth codes) and without health checks or static assets
  app.addHook('onResponse', (req, reply, done) => {
    const path = req.url.split('?')[0]!;
    if (path !== '/healthz' && !path.startsWith('/assets/')) {
      req.log.info({ method: req.method, path, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request');
    }
    done();
  });

  // Keep raw body for webhook signature verification
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, buf, done) => {
    (req as any).rawBody = buf;
    if (!buf || (buf as Buffer).length === 0) return done(null, {});
    try {
      done(null, JSON.parse((buf as Buffer).toString('utf8')));
    } catch {
      const err: any = new Error('Invalid JSON body');
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  await app.register(cookie);
  await app.register(formbody);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        mediaSrc: ["'self'", 'blob:', 'https:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' }, // Instagram must fetch /media files
    crossOriginEmbedderPolicy: false,
  });
  await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' });
  await app.register(multipart, { limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 } });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message, details: err.details });
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid input', details: err.issues });
    if (err instanceof GraphError) {
      req.log.warn({ err: err.message, code: err.code }, 'graph error');
      return reply.code(502).send({ error: `Instagram API: ${err.message}`, code: err.code, subcode: err.subcode });
    }
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'Internal server error' });
  });

  await app.register(publicRoutes);
  await app.register(apiRoutes, { prefix: '/api/v1' });
  await app.register(mcpRoutes);
  await app.register(uploadRoutes);

  // Uploaded media must be publicly reachable for Instagram to fetch it
  fs.mkdirSync(config.uploadDir, { recursive: true });
  await app.register(fastifyStatic, {
    root: config.uploadDir,
    prefix: '/media/',
    decorateReply: false,
    index: false,
    list: false,
    dotfiles: 'deny', // .tmp holds unfinished uploads
    maxAge: '7d',
  });

  const webDist = findWebDist();
  if (webDist) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', wildcard: false, index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/mcp') && !req.url.startsWith('/media/')) {
        return reply.type('text/html').sendFile('index.html', webDist);
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Not found' }));
  }

  return app;
}
