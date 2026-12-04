/**
 * Comentários nas tarefas e nos outcomes: texto (links http/https viram clicáveis no frontend) e anexos
 * (imagens, PDF, Word, Excel, PowerPoint, CSV, TXT e vídeos — os mesmos tipos das solicitações).
 *  - Equipe (admin e usuário) lê e comenta; o autor edita e exclui o próprio comentário;
 *    o administrador exclui qualquer um.
 *  - Anexos: até MAX_FILES por comentário, somando no máximo MAX_TOTAL_BYTES; gravados em
 *    UPLOADS_DIR/tasks/<id da tarefa>/ ou UPLOADS_DIR/outcomes/<id do outcome>/ (removidos junto com
 *    o item ao esvaziar a lixeira).
 *  - O mesmo código atende os dois tipos de item; muda só a configuração (tabelas, pasta, rota).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import type { DB } from '../db/connection.js';
import type { AuthUser } from '../lib/auth.js';
import { badRequest, HttpError, notFound } from '../lib/http.js';
import { nowIso } from '../lib/time.js';
import { ALLOWED_TYPES, INLINE } from '../lib/files.js';
import { logAction, type ActivityEntity } from './activity.js';

export const MAX_FILES = 5;
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

export type UploadedFile = { originalname: string; size: number; buffer: Buffer };
/** Valida os arquivos de um envio. `existing` = quantos o comentário já tem. */
export type FilesValidator = (files: UploadedFile[], existing: number) => void;
type CommentRow = { id: number; author_id: number; body: string; created_at: string; updated_at: string };
type FileRow = { id: number; comment_id: number; filename: string; stored_name: string; mime_type: string; size: number };

/** Configuração por tipo de item comentável. */
export type CommentKind = 'task' | 'outcome';
const KINDS = {
  task: { comments: 'task_comments', files: 'task_comment_files', fk: 'task_id', table: 'tasks', dir: 'tasks', route: 'tasks', label: 'Tarefa', activity: 'tarefa' },
  outcome: { comments: 'outcome_comments', files: 'outcome_comment_files', fk: 'outcome_id', table: 'outcomes', dir: 'outcomes', route: 'outcomes', label: 'Outcome', activity: 'outcome' },
} as const satisfies Record<string, { activity: ActivityEntity } & Record<string, string>>;

/** Trecho do comentário gravado no log de atividades. */
const excerpt = (body: string) => (body.length > 500 ? `${body.slice(0, 500)}…` : body);

const bodySchema = z.object({ body: z.string().trim().max(10_000).default('') });

/** Pasta dos anexos de um item (tarefa ou outcome). */
export function uploadsDirOf(kind: CommentKind, id: number) {
  return path.join(config.uploadsDir, KINDS[kind].dir, String(id));
}
export const taskUploadsDir = (taskId: number) => uploadsDirOf('task', taskId);

/** Remove do disco os anexos de itens excluídos definitivamente. */
export function removeUploads(kind: CommentKind, ids: number[]) {
  for (const id of ids) fs.rmSync(uploadsDirOf(kind, id), { recursive: true, force: true });
}
export const removeTaskUploads = (taskIds: number[]) => removeUploads('task', taskIds);

export function cleanFilename(name: string) {
  const base = path.basename(name).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').trim();
  return (base || 'arquivo').slice(0, 150);
}

/** Regras da interface web: até MAX_FILES arquivos e MAX_TOTAL_BYTES no total, por envio. */
const validateFiles: FilesValidator = (files, existing) => {
  if (existing + files.length > MAX_FILES) throw badRequest(`Máximo de ${MAX_FILES} arquivos por comentário.`);
  const total = files.reduce((s, f) => s + f.size, 0);
  if (total > MAX_TOTAL_BYTES) {
    throw badRequest(`Os anexos somam ${(total / 1024 / 1024).toFixed(1)} MB; o limite é 10 MB por comentário.`);
  }
  for (const f of files) {
    if (!ALLOWED_TYPES[path.extname(f.originalname).toLowerCase()]) {
      throw badRequest(`Formato não permitido: "${cleanFilename(f.originalname)}". Use imagem, PDF, Word, Excel, PowerPoint, CSV, TXT ou vídeo.`);
    }
  }
};

/** Grava os arquivos no disco e na tabela de anexos do comentário (chame dentro de uma transação). */
function storeFiles(db: DB, kind: CommentKind, itemId: number, commentId: number, files: UploadedFile[], now: string, written: string[]) {
  if (!files.length) return;
  const dir = uploadsDirOf(kind, itemId);
  fs.mkdirSync(dir, { recursive: true });
  const insert = db.prepare(
    `INSERT INTO ${KINDS[kind].files} (comment_id, filename, stored_name, mime_type, size, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const f of files) {
    const ext = path.extname(f.originalname).toLowerCase();
    const stored = `${crypto.randomUUID()}${ext}`;
    fs.writeFileSync(path.join(dir, stored), f.buffer);
    written.push(path.join(dir, stored));
    insert.run(commentId, cleanFilename(f.originalname), stored, ALLOWED_TYPES[ext], f.size, now);
  }
}

const fileNames = (files: UploadedFile[]) => files.map((f) => cleanFilename(f.originalname)).join(', ');

function assertItem(db: DB, kind: CommentKind, id: number) {
  const k = KINDS[kind];
  const t = db.prepare(`SELECT id FROM ${k.table} WHERE id = ? AND deleted_at IS NULL`).get(id);
  if (!t) throw notFound(k.label);
}

function loadComment(db: DB, kind: CommentKind, itemId: number, commentId: number): CommentRow {
  const k = KINDS[kind];
  const c = db.prepare(`SELECT * FROM ${k.comments} WHERE id = ? AND ${k.fk} = ?`).get(commentId, itemId) as CommentRow | undefined;
  if (!c) throw notFound('Comentário');
  return c;
}

export function listComments(db: DB, kind: CommentKind, taskId: number, user: AuthUser) {
  const k = KINDS[kind];
  assertItem(db, kind, taskId);
  const comments = db
    .prepare(
      `SELECT c.*, u.name AS author_name FROM ${k.comments} c JOIN users u ON u.id = c.author_id
        WHERE c.${k.fk} = ? ORDER BY c.created_at, c.id`,
    )
    .all(taskId) as (CommentRow & { author_name: string })[];
  const files = db
    .prepare(
      `SELECT i.* FROM ${k.files} i JOIN ${k.comments} c ON c.id = i.comment_id
        WHERE c.${k.fk} = ? ORDER BY i.id`,
    )
    .all(taskId) as FileRow[];
  return comments.map((c) => ({
    ...c,
    edited: c.updated_at !== c.created_at,
    can_edit: c.author_id === user.id,
    can_delete: c.author_id === user.id || user.role === 'admin',
    attachments: files
      .filter((f) => f.comment_id === c.id)
      .map((f) => ({
        id: f.id,
        filename: f.filename,
        mime_type: f.mime_type,
        size: f.size,
        url: `/api/${k.route}/${taskId}/comments/${c.id}/files/${f.id}`,
      })),
  }));
}

/**
 * Cria um comentário (texto e/ou anexos) e registra "comentado" no log de atividades
 * ("anexo_adicionado" quando é só arquivo, sem texto).
 * `validate` permite regras de anexo diferentes das da web (ex.: o conector MCP).
 */
export function createComment(
  db: DB,
  kind: CommentKind,
  taskId: number,
  input: unknown,
  files: UploadedFile[],
  user: AuthUser,
  validate: FilesValidator = validateFiles,
) {
  const k = KINDS[kind];
  assertItem(db, kind, taskId);
  const { body } = bodySchema.parse(input);
  if (!body && files.length === 0) throw badRequest('Escreva um comentário ou anexe um arquivo.');
  validate(files, 0);
  const written: string[] = [];
  let commentId = 0;
  try {
    db.transaction(() => {
      const now = nowIso();
      commentId = Number(
        db
          .prepare(`INSERT INTO ${k.comments} (${k.fk}, author_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
          .run(taskId, user.id, body, now, now).lastInsertRowid,
      );
      storeFiles(db, kind, taskId, commentId, files, now, written);
      // Só arquivo, sem texto: é um anexo direto no item.
      logAction(
        db,
        k.activity,
        taskId,
        body ? 'comentado' : 'anexo_adicionado',
        {
          ...(body ? { comentario: { de: null, para: excerpt(body) } } : {}),
          ...(files.length ? { anexos: { de: null, para: fileNames(files) } } : {}),
        },
        user.id,
      );
    })();
  } catch (err) {
    for (const w of written) fs.rmSync(w, { force: true });
    throw err;
  }
  return listComments(db, kind, taskId, user).find((c) => c.id === commentId);
}

/** Item (tarefa ou outcome) ao qual um comentário pertence. */
export function commentItemId(db: DB, kind: CommentKind, commentId: number) {
  const k = KINDS[kind];
  const c = db.prepare(`SELECT ${k.fk} AS item_id FROM ${k.comments} WHERE id = ?`).get(commentId) as { item_id: number } | undefined;
  if (!c) throw notFound('Comentário');
  return c.item_id;
}

/**
 * Anexa arquivos a um comentário já existente (somente o autor dele) e registra "anexo_adicionado"
 * no log de atividades.
 */
export function addFilesToComment(
  db: DB,
  kind: CommentKind,
  taskId: number,
  commentId: number,
  files: UploadedFile[],
  user: AuthUser,
  validate: FilesValidator = validateFiles,
) {
  const k = KINDS[kind];
  assertItem(db, kind, taskId);
  const c = loadComment(db, kind, taskId, commentId);
  if (c.author_id !== user.id) throw new HttpError(403, 'Somente quem escreveu o comentário pode anexar arquivos a ele.');
  if (!files.length) throw badRequest('Envie ao menos um arquivo.');
  const existing = (db.prepare(`SELECT COUNT(*) AS n FROM ${k.files} WHERE comment_id = ?`).get(commentId) as { n: number }).n;
  validate(files, existing);
  const written: string[] = [];
  try {
    db.transaction(() => {
      storeFiles(db, kind, taskId, commentId, files, nowIso(), written);
      logAction(db, k.activity, taskId, 'anexo_adicionado', { anexos: { de: null, para: fileNames(files) } }, user.id);
    })();
  } catch (err) {
    for (const w of written) fs.rmSync(w, { force: true });
    throw err;
  }
  return listComments(db, kind, taskId, user).find((x) => x.id === commentId);
}

export function updateComment(db: DB, kind: CommentKind, taskId: number, commentId: number, input: unknown, user: AuthUser) {
  const k = KINDS[kind];
  const c = loadComment(db, kind, taskId, commentId);
  if (c.author_id !== user.id) throw new HttpError(403, 'Somente quem escreveu pode editar o comentário.');
  const { body } = bodySchema.parse(input);
  const hasFiles = db.prepare(`SELECT 1 FROM ${k.files} WHERE comment_id = ? LIMIT 1`).get(commentId);
  if (!body && !hasFiles) throw badRequest('O comentário não pode ficar vazio.');
  db.prepare(`UPDATE ${k.comments} SET body = ?, updated_at = ? WHERE id = ?`).run(body, nowIso(), commentId);
  return listComments(db, kind, taskId, user).find((x) => x.id === commentId);
}

export function deleteComment(db: DB, kind: CommentKind, taskId: number, commentId: number, user: AuthUser) {
  const k = KINDS[kind];
  const c = loadComment(db, kind, taskId, commentId);
  if (c.author_id !== user.id && user.role !== 'admin') {
    throw new HttpError(403, 'Somente quem escreveu ou um administrador pode excluir o comentário.');
  }
  const files = db.prepare(`SELECT stored_name FROM ${k.files} WHERE comment_id = ?`).all(commentId) as {
    stored_name: string;
  }[];
  db.prepare(`DELETE FROM ${k.comments} WHERE id = ?`).run(commentId);
  for (const f of files) fs.rmSync(path.join(uploadsDirOf(kind, taskId), f.stored_name), { force: true });
}

function commentFile(db: DB, kind: CommentKind, taskId: number, commentId: number, fileId: number) {
  assertItem(db, kind, taskId);
  loadComment(db, kind, taskId, commentId);
  const i = db
    .prepare(`SELECT * FROM ${KINDS[kind].files} WHERE id = ? AND comment_id = ?`)
    .get(fileId, commentId) as FileRow | undefined;
  if (!i) throw notFound('Anexo');
  const full = path.join(uploadsDirOf(kind, taskId), i.stored_name);
  if (!fs.existsSync(full)) throw notFound('Arquivo do anexo');
  return { path: full, mime: i.mime_type, filename: i.filename, inline: INLINE.test(i.mime_type) };
}

// ---------------- Rotas (/api/tasks/:id/comments e /api/outcomes/:id/comments) ----------------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_FILES, fileSize: MAX_TOTAL_BYTES, fields: 5, fieldSize: 20_000 },
}).array('files', MAX_FILES);

function receiveFiles(req: Request, res: Response, next: NextFunction) {
  upload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'Os anexos somam mais de 10 MB; o limite é 10 MB por comentário.'
          : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
            ? `Máximo de ${MAX_FILES} arquivos por comentário.`
            : 'Envio de arquivos inválido.';
      return next(badRequest(msg));
    }
    next(err);
  });
}

/** O multer entrega os nomes em latin1; converte para UTF-8 (acentos em nomes de arquivo). */
function filesOf(req: Request): UploadedFile[] {
  return ((req.files as Express.Multer.File[] | undefined) ?? []).map((f) => ({
    originalname: Buffer.from(f.originalname, 'latin1').toString('utf8'),
    size: f.size,
    buffer: f.buffer,
  }));
}

const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw badRequest('ID inválido.');
  return n;
};

/** Id do item vem da rota-mãe (/tasks/:id/comments ou /outcomes/:id/comments). */
const taskIdOf = (req: Request) => num((req.params as Record<string, string>).id);

export function commentsRouter(db: DB, kind: CommentKind = 'task') {
  const r = Router({ mergeParams: true });
  r.get('/', (req, res) => res.json(listComments(db, kind, taskIdOf(req), req.user!)));
  r.post('/', receiveFiles, (req, res) => {
    res.status(201).json(createComment(db, kind, taskIdOf(req), req.body ?? {}, filesOf(req), req.user!));
  });
  r.put('/:cid', (req, res) => res.json(updateComment(db, kind, taskIdOf(req), num(req.params.cid), req.body, req.user!)));
  r.delete('/:cid', (req, res) => {
    deleteComment(db, kind, taskIdOf(req), num(req.params.cid), req.user!);
    res.status(204).end();
  });
  r.get('/:cid/files/:fid', (req, res, next) => {
    const file = commentFile(db, kind, taskIdOf(req), num(req.params.cid), num(req.params.fid));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    // Imagens, PDF e vídeos abrem no navegador; Word, Excel etc. são baixados.
    res.setHeader(
      'Content-Disposition',
      `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    res.type(file.mime);
    res.sendFile(file.path, (err) => err && next(err));
  });
  return r;
}
