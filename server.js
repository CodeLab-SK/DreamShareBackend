const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const { MongoClient, GridFSBucket, ObjectId } = require('mongodb');

const FILE_TTL = 24 * 60 * 60 * 1000;
const CODE_TTL = 10 * 60 * 1000;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const cleanName = (name) => String(name || 'download').replace(/[\\/\0]/g, '_').slice(0, 240);
let clientPromise;

async function database() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not configured');
  if (!clientPromise) {
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    clientPromise = client.connect().catch((error) => { clientPromise = null; throw error; });
  }
  const client = await clientPromise;
  const db = client.db(process.env.MONGODB_DB || 'dreamshare');
  return { db, files: new GridFSBucket(db, { bucketName: 'uploads' }), shares: db.collection('shares') };
}

function createApp() {
  const app = express();
  app.use(cors({ origin: process.env.FRONTEND_ORIGIN || '*', exposedHeaders: ['Content-Disposition'] }));
  app.use(express.json({ limit: '1mb' }));
  if (process.env.NODE_ENV !== 'production') app.use(express.static(path.join(__dirname, '..', 'frontend')));
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 30 } });

  app.get('/api/health', async (_req, res) => {
    try { await database(); res.json({ ok: true, storage: 'mongodb' }); }
    catch { res.status(503).json({ ok: false, storage: 'unavailable' }); }
  });

  async function saveFile(file, type) {
    const { files, shares } = await database();
    const id = new ObjectId();
    const originalname = cleanName(file.originalname);
    await new Promise((resolve, reject) => {
      const stream = files.openUploadStreamWithId(id, originalname, { metadata: { contentType: file.mimetype, type } });
      stream.on('error', reject); stream.on('finish', resolve); stream.end(file.buffer);
    });
    const now = Date.now();
    const share = { _id: id, filename: id.toHexString(), originalname, size: file.size, contentType: file.mimetype, timestamp: now, expiresAt: new Date(now + (type === 'code' ? CODE_TTL : FILE_TTL)), type };
    if (type === 'code') {
      let code;
      do { code = crypto.randomBytes(3).toString('hex').toUpperCase(); } while (await shares.findOne({ code }));
      share.code = code;
    }
    await shares.insertOne(share);
    return share;
  }
  async function prune(shares, files) {
    const expired = await shares.find({ expiresAt: { $lte: new Date() } }).toArray();
    await Promise.all(expired.map(async (item) => { await shares.deleteOne({ _id: item._id }); await files.delete(item._id).catch(() => {}); }));
  }
  async function download(res, share) {
    const { files } = await database();
    res.setHeader('Content-Type', share.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${cleanName(share.originalname).replace(/"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(share.originalname)}`);
    const stream = files.openDownloadStream(share._id);
    stream.on('error', () => { if (!res.headersSent) res.status(404).json({ error: 'File not found' }); else res.destroy(); });
    stream.pipe(res);
  }

  app.get('/api/ip/data', async (_req, res, next) => {
    try { const { shares, files } = await database(); await prune(shares, files); const all = await shares.find({ type: 'local' }).sort({ timestamp: -1 }).limit(100).toArray(); res.json({ texts: all.filter(x => x.text).map(x => ({ id: x._id, text: x.text, timestamp: x.timestamp })), files: all.filter(x => !x.text).map(({ _id, ...x }) => ({ ...x, id: String(_id) })) }); }
    catch (e) { next(e); }
  });
  app.post('/api/ip/text', async (req, res, next) => {
    try { const text = String(req.body?.text || '').trim(); if (!text) return res.status(400).json({ error: 'Text is required' }); const { shares } = await database(); const item = { type: 'local', text, timestamp: Date.now(), expiresAt: new Date(Date.now() + FILE_TTL) }; const result = await shares.insertOne(item); res.json({ success: true, text: { id: result.insertedId, text, timestamp: item.timestamp } }); }
    catch (e) { next(e); }
  });
  app.delete('/api/ip/text/:id', async (req, res, next) => { try { const { shares } = await database(); if (ObjectId.isValid(req.params.id)) await shares.deleteOne({ _id: new ObjectId(req.params.id), type: 'local', text: { $exists: true } }); res.json({ success: true }); } catch (e) { next(e); } });
  app.delete('/api/ip/text', async (_req, res, next) => { try { const { shares } = await database(); await shares.deleteMany({ type: 'local', text: { $exists: true } }); res.json({ success: true }); } catch (e) { next(e); } });
  app.delete('/api/ip/file/:filename', async (req, res, next) => { try { if (!ObjectId.isValid(req.params.filename)) return res.json({ success: true }); const { shares, files } = await database(); const id = new ObjectId(req.params.filename); await shares.deleteOne({ _id: id, type: 'local' }); await files.delete(id).catch(() => {}); res.json({ success: true }); } catch (e) { next(e); } });
  app.post('/api/ip/upload', upload.array('files', 30), async (req, res, next) => {
    try { const incoming = req.files?.length ? req.files : (req.file ? [req.file] : []); if (!incoming.length) return res.status(400).json({ error: 'At least one file is required' }); if (incoming.reduce((sum, file) => sum + file.size, 0) > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'The combined upload must be 4 MB or smaller on Vercel.' }); const files = await Promise.all(incoming.map(f => saveFile(f, 'local'))); res.json({ success: true, files, file: files[0] }); }
    catch (e) { next(e); }
  });
  app.get('/api/ip/download/:filename', async (req, res, next) => { try { if (!ObjectId.isValid(req.params.filename)) return res.status(404).json({ error: 'File not found' }); const { shares } = await database(); const item = await shares.findOne({ _id: new ObjectId(req.params.filename), type: 'local', expiresAt: { $gt: new Date() } }); if (!item) return res.status(404).json({ error: 'File not found or expired' }); await download(res, item); } catch (e) { next(e); } });
  app.post('/api/code/upload', upload.array('files', 30), async (req, res, next) => {
    try { const incoming = req.files?.length ? req.files : (req.file ? [req.file] : []); if (!incoming.length) return res.status(400).json({ error: 'At least one file is required' }); if (incoming.reduce((sum, file) => sum + file.size, 0) > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'The combined upload must be 4 MB or smaller on Vercel.' }); const { shares, files: bucket } = await database(); await prune(shares, bucket); const files = await Promise.all(incoming.map(f => saveFile(f, 'code'))); res.json({ success: true, files: files.map(f => ({ code: f.code, originalname: f.originalname, size: f.size })), code: files[0].code }); }
    catch (e) { next(e); }
  });
  app.get('/api/code/:code', async (req, res, next) => { try { const { shares } = await database(); const item = await shares.findOne({ code: req.params.code.trim().toUpperCase(), type: 'code', expiresAt: { $gt: new Date() } }, { projection: { originalname: 1, size: 1 } }); if (!item) return res.status(404).json({ error: 'Invalid code or file expired' }); res.json({ filename: item.originalname, size: item.size }); } catch (e) { next(e); } });
  app.delete('/api/code/:code', async (req, res, next) => { try { const { shares, files } = await database(); const item = await shares.findOne({ code: req.params.code.trim().toUpperCase(), type: 'code' }); if (!item) return res.status(404).json({ error: 'This share code was not found. It may have expired already.' }); await files.delete(item._id).catch((error) => { console.warn('Global file cleanup failed:', error.message); }); await shares.deleteOne({ _id: item._id }); res.json({ success: true }); } catch (e) { next(e); } });
  app.get('/api/code/download/:code', async (req, res, next) => { try { const { shares, files } = await database(); await prune(shares, files); const item = await shares.findOne({ code: req.params.code.trim().toUpperCase(), type: 'code', expiresAt: { $gt: new Date() } }); if (!item) return res.status(404).json({ error: 'Invalid code or file expired' }); await download(res, item); } catch (e) { next(e); } });
  app.use((error, _req, res, _next) => { console.error(error); if (res.headersSent) return; const status = error instanceof multer.MulterError ? 400 : 500; res.status(status).json({ error: status === 400 ? error.message : 'Request failed. Check backend configuration and try again.' }); });
  return app;
}

module.exports = { createApp };
if (require.main === module) {
  const port = process.env.PORT || 4000;
  createApp().listen(port, '0.0.0.0', () => console.log(`DreamShare website and API listening on http://localhost:${port}`));
}
