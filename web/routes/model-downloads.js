'use strict';

const express = require('express');
const { isLocalRequest } = require('../lib/access');
const { createModelDownloads } = require('../lib/model-downloads');

module.exports = function modelDownloadsRouter(downloads = createModelDownloads()) {
  const router = express.Router();
  router.use('/api/model-downloads', (req, res, next) => {
    if (!isLocalRequest(req)) return res.status(403).json({ ok: false, code: 'LOCAL_ONLY' });
    next();
  });
  const route = operation => async (req, res) => {
    try { await operation(req, res); }
    catch (error) {
      res.status(error.status || 500).json({ ok: false, code: error.status ? error.code : 'WRITE_FAILED' });
    }
  };
  router.get('/api/model-downloads', route(async (_, res) => res.json({ ok: true, models: await downloads.list() })));
  router.post('/api/model-downloads', express.json(), route(async (req, res) => {
    const body = req.body;
    if (!body || Object.keys(body).length !== 1 || typeof body.modelId !== 'string')
      return res.status(400).json({ ok: false, code: 'INVALID_REQUEST' });
    res.status(202).json({ ok: true, job: await downloads.start(body.modelId) });
  }));
  router.get('/api/model-downloads/:id', route(async (req, res) => res.json({ ok: true, job: await downloads.status(req.params.id) })));
  for (const operation of ['cancel', 'recheck']) {
    router.post('/api/model-downloads/:id/' + operation, route(async (req, res) =>
      res.json({ ok: true, job: await downloads[operation](req.params.id) })));
  }
  return router;
};
