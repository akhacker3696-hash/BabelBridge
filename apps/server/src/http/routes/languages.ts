import { LANGUAGES } from '@babelbridge/shared';
import { Router } from 'express';

export function languageRoutes(): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    // Public, static, and safe to cache: the table ships with the build (G1).
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).json({ languages: LANGUAGES });
  });

  return router;
}
