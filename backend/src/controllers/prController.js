'use strict';

const prService = require('../services/prService');

function handlePrError(err, res, next) {
  if (err && err.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
    });
  }
  return next(err);
}

async function listPrs(req, res, next) {
  try {
    const { status, plant, search, mine, limit } = req.query;
    const prs = await prService.listPrs(
      {
        status,
        plant,
        search,
        mineEmail: mine === 'true' ? req.user.email : undefined,
        limit,
      },
      req.user
    );
    return res.json({ success: true, data: prs });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function getPrById(req, res, next) {
  try {
    const pr = await prService.getPrById(req.params.id, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function createPr(req, res, next) {
  try {
    const pr = await prService.createPr(req.body, req.user);
    return res.status(201).json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function updatePr(req, res, next) {
  try {
    const pr = await prService.updatePr(req.params.id, req.body, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function submitPr(req, res, next) {
  try {
    const pr = await prService.submitPr(req.params.id, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function approvePr(req, res, next) {
  try {
    const pr = await prService.approvePr(req.params.id, req.body, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function rejectPr(req, res, next) {
  try {
    const pr = await prService.rejectPr(req.params.id, req.body, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function returnPr(req, res, next) {
  try {
    const pr = await prService.returnPr(req.params.id, req.body, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function cancelPr(req, res, next) {
  try {
    const pr = await prService.cancelPr(req.params.id, req.user);
    return res.json({ success: true, data: pr });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

async function convertToRfq(req, res, next) {
  try {
    const result = await prService.convertToRfq(req.params.id, req.body, req.user);
    return res.status(result.idempotentReplay ? 200 : 201).json({ success: true, data: result });
  } catch (err) {
    return handlePrError(err, res, next);
  }
}

module.exports = {
  listPrs,
  getPrById,
  createPr,
  updatePr,
  submitPr,
  approvePr,
  rejectPr,
  returnPr,
  cancelPr,
  convertToRfq,
};
