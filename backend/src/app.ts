import express, { type Express } from 'express';
import cors, { type CorsOptions } from 'cors';
import helmet from 'helmet';
import { apiRouter } from './routes/index.js';
import { errorHandler } from './middleware/errorHandler.js';
import { mountStatic } from './static.js';
import { requestIdMiddleware } from './services/requestContext.js';
import { config } from './env.js';

const EXPOSED_HEADERS = ['X-Request-Id', 'Idempotent-Replayed'];

/// Production allows only listed origins (plus same-origin, which needs no CORS at all).
/// Development reflects any origin so LAN and tunnel testing keep working. Auth is a bearer
/// header, never a cookie, so this is defence in depth rather than the only barrier.
function corsOptions(): CorsOptions {
  return corsOptionsFor(config.isProduction, config.corsOrigins);
}

export function corsOptionsFor(isProduction: boolean, origins: string[]): CorsOptions {
  if (!isProduction) return { origin: true, exposedHeaders: EXPOSED_HEADERS };
  const allowed = new Set(origins);
  return {
    origin: (origin, callback) => callback(null, origin === undefined || allowed.has(origin)),
    exposedHeaders: EXPOSED_HEADERS,
  };
}

/// Exported without .listen() so tests can mount it with supertest and no real port is
/// opened. index.ts is the only place that listens.
export function buildApp(): Express {
  const app = express();

  // Behind Render/any reverse proxy, without this every request looks like it came from the
  // proxy's IP - which would make the PIN rate limiters throttle all users as one bucket.
  app.set('trust proxy', 1);

  app.use(requestIdMiddleware());

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // A wildcard only in development, where the page may be served from a LAN address or
          // tunnel apart from its API.
          connectSrc: config.isProduction ? ["'self'", ...config.cspConnectSrc] : ['*'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          scriptSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      // Nothing about a URL - including an event-stream ticket - leaves in a Referer header.
      referrerPolicy: { policy: 'no-referrer' },
      // Lets the PDF/CSV blob downloads open in a new tab on mobile Safari.
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    }),
  );

  app.use(cors(corsOptions()));
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', apiRouter);

  mountStatic(app);

  app.use(errorHandler());
  return app;
}
