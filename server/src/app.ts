import fs from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import { config } from './config.js';
import type { DB } from './db/connection.js';
import { requireAuth, requireTeam, sessionMiddleware } from './lib/auth.js';
import { errorHandler, HttpError } from './lib/http.js';
import { securityHeaders } from './lib/security.js';
import { todayLocal } from './lib/time.js';
import { authRouter } from './modules/auth.js';
import { dashboardRouter } from './modules/dashboard/router.js';
import { epicsRouter } from './modules/epics.js';
import { outcomesRouter } from './modules/outcomes.js';
import { requestsRouter } from './modules/requests/router.js';
import { sectorsRouter } from './modules/sectors.js';
import { statusesRouter } from './modules/statuses.js';
import { tagsRouter } from './modules/tags.js';
import { tasksRouter } from './modules/tasks/router.js';
import { trashRouter } from './modules/trash.js';
import { integrationsRouter } from './modules/integrations.js';
import { mcpHandler, mcpMethodNotAllowed } from './modules/mcp.js';
import { activityRouter, runAsActor } from './modules/activity.js';
import { usersRouter } from './modules/users.js';

export function createApp(db: DB) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(securityHeaders);
  // /mcp recebe anexos em base64 (até 20 MB por arquivo): limite próprio, definido na rota.
  const json = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.path === '/mcp' ? next() : json(req, res, next)));
  app.use(cookieParser());
  app.use(sessionMiddleware(db));

  const api = express.Router();
  api.get('/health', (_req, res) => res.json({ ok: true }));
  api.use('/auth', authRouter(db));
  api.use(requireAuth);
  // Log de atividades: o que for gravado nesta requisição fica em nome do usuário logado, origem "web".
  api.use((req, _res, next) => runAsActor({ userId: req.user!.id, origin: 'web' }, next));
  api.get('/config', (_req, res) => res.json({ timezone: config.timezone, today: todayLocal() }));
  // Disponível a todos os perfis (inclusive Solicitante)
  api.use('/sectors', sectorsRouter(db));
  api.use('/requests', requestsRouter(db));
  // Somente equipe (administradores e usuários)
  api.use('/users', requireTeam, usersRouter(db));
  api.use('/statuses', requireTeam, statusesRouter(db));
  api.use('/epics', requireTeam, epicsRouter(db));
  api.use('/outcomes', requireTeam, outcomesRouter(db));
  api.use('/tasks', requireTeam, tasksRouter(db));
  api.use('/tags', requireTeam, tagsRouter(db));
  api.use('/trash', requireTeam, trashRouter(db));
  api.use('/dashboard', requireTeam, dashboardRouter(db));
  api.use('/activity', requireTeam, activityRouter(db));
  api.use('/integrations', requireTeam, integrationsRouter(db)); // tokens: só administradores
  api.use((_req, _res, next) => next(new HttpError(404, 'Rota não encontrada.')));
  app.use('/api', api);

  // Conector MCP (Claude): autenticado por token de integração, não por cookie.
  app.post('/mcp', express.json({ limit: '30mb' }), mcpHandler(db));
  app.all('/mcp', mcpMethodNotAllowed);

  // Em produção o próprio servidor entrega o frontend compilado (um único processo para deploy).
  if (fs.existsSync(config.clientDist)) {
    app.use(express.static(config.clientDist));
    app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(config.clientDist, 'index.html')));
  }

  app.use(errorHandler);
  return app;
}
