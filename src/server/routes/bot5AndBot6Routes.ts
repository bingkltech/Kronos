import { Request, Response, Router } from 'express';
import {
  closeBot5Position,
  dispatchBot5PaperOrder,
  evaluateBot5Universe,
  getBot5ChartBundle,
  getBot5FullState,
  loadBot5Config,
  resetBot5PaperAccount,
  runBot5Backtest,
  saveBot5Config,
} from '../bot5NeonTrendService.js';
import {
  closeOrCancelBot6Position,
  dispatchBot6MakerOrder,
  evaluateBot6Universe,
  getBot6ChartBundle,
  getBot6FullState,
  loadBot6Config,
  resetBot6PaperAccount,
  runBot6Backtest,
  saveBot6Config,
} from '../bot6NeonMakerService.js';
import { computeTwinLiveFoundationSummary } from '../neonTwinFoundation.js';

export function createBot5AndBot6Router(): Router {
  const router = Router();

  // ==========================================================================
  // SHARED LIVE-TRADE FOUNDATION COMPARISON ENDPOINT
  // ==========================================================================
  router.get('/api/neon-twins/foundation', (_req: Request, res: Response) => {
    try {
      res.json({
        success: true,
        foundation: computeTwinLiveFoundationSummary(),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ==========================================================================
  // BOT 5 (BOT-05 · NEON-5): CONFIRMED-CLOSE TREND RUNNER ENDPOINTS
  // ==========================================================================
  router.get('/api/bot5/state', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.query.symbol || 'BTCUSDT').toUpperCase();
      const state = await getBot5FullState(symbol);
      res.json({ success: true, state });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/api/bot5/scan', async (_req: Request, res: Response) => {
    try {
      const scanner = await evaluateBot5Universe();
      res.json({ success: true, scanner });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/api/bot5/chart/:symbol', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.params.symbol || 'BTCUSDT').toUpperCase();
      const interval = req.query.interval ? String(req.query.interval) : undefined;
      const chart = await getBot5ChartBundle(symbol, interval);
      res.json({ success: true, chart });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot5/config', (req: Request, res: Response) => {
    try {
      const config = saveBot5Config(req.body || {});
      res.json({
        success: true,
        config,
        message: `BOT-05 (${config.bot_name}) configuration saved (${config.enabled ? 'ACTIVE' : 'PAUSED'}).`,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot5/order', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT').toUpperCase();
      const forceStage = Boolean(req.body?.force_stage ?? false);
      const out = await dispatchBot5PaperOrder(symbol, forceStage);
      res.status(out.success ? 200 : 400).json(out);
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot5/close', async (req: Request, res: Response) => {
    try {
      const posId = String(req.body?.position_id || req.body?.symbol || '');
      const out = await closeBot5Position(posId);
      res.status(out.success ? 200 : 404).json(out);
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot5/reset', (req: Request, res: Response) => {
    try {
      const eq = req.body?.equity ?? 200;
      const st = resetBot5PaperAccount(eq);
      res.json({
        success: true,
        message: `BOT-05 NEON-5 paper ledger reset to $${st.equity_usd} USDT.`,
        config: loadBot5Config(),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot5/backtest', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'BTCUSDT').toUpperCase();
      const initialEquity = Number(req.body?.initial_equity ?? 200);
      const backtest = await runBot5Backtest(symbol, initialEquity);
      res.json({ success: true, backtest });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ==========================================================================
  // BOT 6 (BOT-06 · NEON-6): POST-ONLY MAKER ARBITER ENDPOINTS
  // ==========================================================================
  router.get('/api/bot6/state', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.query.symbol || 'LINKUSDT').toUpperCase();
      const state = await getBot6FullState(symbol);
      res.json({ success: true, state });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/api/bot6/scan', async (_req: Request, res: Response) => {
    try {
      const scanner = await evaluateBot6Universe();
      res.json({ success: true, scanner });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/api/bot6/chart/:symbol', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.params.symbol || 'LINKUSDT').toUpperCase();
      const interval = req.query.interval ? String(req.query.interval) : undefined;
      const chart = await getBot6ChartBundle(symbol, interval);
      res.json({ success: true, chart });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot6/config', (req: Request, res: Response) => {
    try {
      const config = saveBot6Config(req.body || {});
      res.json({
        success: true,
        config,
        message: `BOT-06 (${config.bot_name}) configuration saved (${config.enabled ? 'ACTIVE' : 'PAUSED'}).`,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot6/order', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'LINKUSDT').toUpperCase();
      const forceStage = Boolean(req.body?.force_stage ?? false);
      const immediateFill = Boolean(req.body?.immediate_fill ?? false);
      const out = await dispatchBot6MakerOrder(symbol, forceStage, immediateFill);
      res.status(out.success ? 200 : 400).json(out);
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot6/close', async (req: Request, res: Response) => {
    try {
      const posId = String(req.body?.position_id || req.body?.symbol || '');
      const out = await closeOrCancelBot6Position(posId);
      res.status(out.success ? 200 : 404).json(out);
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot6/reset', (req: Request, res: Response) => {
    try {
      const eq = req.body?.equity ?? 200;
      const st = resetBot6PaperAccount(eq);
      res.json({
        success: true,
        message: `BOT-06 NEON-6 Maker ledger reset to $${st.equity_usd} USDT.`,
        config: loadBot6Config(),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post('/api/bot6/backtest', async (req: Request, res: Response) => {
    try {
      const symbol = String(req.body?.symbol || 'LINKUSDT').toUpperCase();
      const initialEquity = Number(req.body?.initial_equity ?? 200);
      const backtest = await runBot6Backtest(symbol, initialEquity);
      res.json({ success: true, backtest });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  return router;
}
