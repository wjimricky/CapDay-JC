import 'dotenv/config';
import express, {type Request, type Response} from 'express';
import fs from 'fs';
import net from 'net';
import path from 'path';
import {fileURLToPath} from 'url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const ALLOWED_EVENTS = new Set([
  'payment_reminder',
  'grouped_delivery_confirmation',
  'test',
]);

interface SmsInputItem {
  to: string;
  body: string;
  client?: string;
  ref?: string;
  meta?: Record<string, unknown>;
}

interface SmsResultItem {
  to: string;
  client: string;
  ref: string;
  ok: boolean;
  status: 'sent' | 'prepared' | 'failed';
  provider: 'twilio' | 'http_gateway' | 'local_bridge';
  trackingId: string;
  error?: string;
}

function normalizePhoneToE164(raw: unknown): string | null {
  let cleaned = String(raw || '')
    .trim()
    .replace(/[\s().-]+/g, '');
  if (!cleaned) return null;
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  } else if (cleaned.startsWith('0') && !cleaned.startsWith('00')) {
    cleaned = '+261' + cleaned.slice(1);
  } else if (!cleaned.startsWith('+')) {
    cleaned = '+' + cleaned;
  }
  if (!/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipVer === 6) {
    if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

function getValidatedGatewayUrl(): string | null {
  const raw = String(process.env.SMS_GATEWAY_URL || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (isBlockedPrivateHost(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function resolveSmsProviderConfig() {
  const twSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twToken = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  const twFrom = String(process.env.TWILIO_FROM_NUMBER || '').trim();
  if (twSid && twToken && twFrom) {
    return {
      configured: true,
      provider: 'twilio' as const,
      sender: twFrom,
      twSid,
      twToken,
      twFrom,
    };
  }
  const gatewayUrl = getValidatedGatewayUrl();
  if (gatewayUrl) {
    return {
      configured: true,
      provider: 'http_gateway' as const,
      sender: String(process.env.SMS_SENDER_ID || 'JC-GS').trim() || 'JC-GS',
      gatewayUrl,
      gatewayToken: String(process.env.SMS_GATEWAY_TOKEN || '').trim(),
    };
  }
  return {
    configured: false,
    provider: 'local_bridge' as const,
    sender: String(process.env.SMS_SENDER_ID || '').trim() || null,
  };
}

async function sendOneViaTwilio(
  cfg: {twSid: string; twToken: string; twFrom: string},
  to: string,
  body: string,
): Promise<{ok: boolean; trackingId: string; error?: string}> {
  const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.twSid)}/Messages.json`;
  const auth = Buffer.from(`${cfg.twSid}:${cfg.twToken}`, 'utf8').toString('base64');
  const params = new URLSearchParams({
    To: to,
    From: cfg.twFrom,
    Body: body,
  });
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const data = (await resp.json().catch(() => ({}))) as {sid?: string; message?: string};
  if (!resp.ok) {
    return {
      ok: false,
      trackingId: '',
      error: data.message || `Erreur fournisseur (${resp.status})`,
    };
  }
  return {
    ok: true,
    trackingId: String(data.sid || `tw_${Date.now()}`),
  };
}

async function sendOneViaGateway(
  cfg: {gatewayUrl: string; gatewayToken: string; sender: string},
  event: string,
  item: {to: string; body: string; client: string; ref: string; meta?: Record<string, unknown>},
): Promise<{ok: boolean; trackingId: string; error?: string}> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (cfg.gatewayToken) {
    headers.Authorization = `Bearer ${cfg.gatewayToken}`;
  }
  const resp = await fetch(cfg.gatewayUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      event,
      sender: cfg.sender,
      to: item.to,
      message: item.body,
      client: item.client,
      ref: item.ref,
      meta: item.meta || {},
      sentAt: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = (await resp.json().catch(() => ({}))) as {id?: string; messageId?: string; error?: string};
  if (!resp.ok) {
    return {
      ok: false,
      trackingId: '',
      error: data.error || `Erreur passerelle SMS (${resp.status})`,
    };
  }
  return {
    ok: true,
    trackingId: String(data.id || data.messageId || `gw_${Date.now()}`),
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use('/api', express.json({limit: '256kb'}));

  app.get('/api/sms/status', (_req: Request, res: Response) => {
    const cfg = resolveSmsProviderConfig();
    res.json({
      ok: true,
      configured: cfg.configured,
      provider: cfg.provider,
      sender: cfg.sender,
    });
  });

  app.post('/api/sms/send', async (req: Request, res: Response) => {
    const payload = req.body as {event?: unknown; messages?: unknown};
    const event = String(payload?.event || '').trim();
    if (!ALLOWED_EVENTS.has(event)) {
      res.status(400).json({ok: false, error: 'Type d’événement SMS invalide.'});
      return;
    }
    if (!Array.isArray(payload?.messages) || payload.messages.length === 0) {
      res.status(400).json({ok: false, error: 'Aucun message SMS à traiter.'});
      return;
    }
    if (payload.messages.length > 50) {
      res.status(400).json({ok: false, error: 'Lot limité à 50 SMS maximum par requête.'});
      return;
    }

    const cfg = resolveSmsProviderConfig();
    const results: SmsResultItem[] = [];

    for (const rawItem of payload.messages as SmsInputItem[]) {
      const client = String(rawItem?.client || '').trim().slice(0, 120);
      const ref = String(rawItem?.ref || '').trim().slice(0, 120);
      const to = normalizePhoneToE164(rawItem?.to);
      const body = String(rawItem?.body || '').trim();

      if (!to) {
        results.push({
          to: String(rawItem?.to || ''),
          client,
          ref,
          ok: false,
          status: 'failed',
          provider: cfg.provider,
          trackingId: '',
          error: 'Numéro de téléphone invalide ou manquant.',
        });
        continue;
      }
      if (!body || body.length > 1000) {
        results.push({
          to,
          client,
          ref,
          ok: false,
          status: 'failed',
          provider: cfg.provider,
          trackingId: '',
          error: 'Message SMS vide ou trop long (max. 1 000 caractères).',
        });
        continue;
      }

      if (cfg.provider === 'twilio') {
        try {
          const out = await sendOneViaTwilio(cfg, to, body);
          results.push({
            to,
            client,
            ref,
            ok: out.ok,
            status: out.ok ? 'sent' : 'failed',
            provider: 'twilio',
            trackingId: out.trackingId,
            error: out.error,
          });
        } catch (err) {
          results.push({
            to,
            client,
            ref,
            ok: false,
            status: 'failed',
            provider: 'twilio',
            trackingId: '',
            error: err instanceof Error ? err.message : 'Échec réseau Twilio.',
          });
        }
      } else if (cfg.provider === 'http_gateway') {
        try {
          const out = await sendOneViaGateway(cfg, event, {
            to,
            body,
            client,
            ref,
            meta: rawItem?.meta && typeof rawItem.meta === 'object' ? rawItem.meta : undefined,
          });
          results.push({
            to,
            client,
            ref,
            ok: out.ok,
            status: out.ok ? 'sent' : 'failed',
            provider: 'http_gateway',
            trackingId: out.trackingId,
            error: out.error,
          });
        } catch (err) {
          results.push({
            to,
            client,
            ref,
            ok: false,
            status: 'failed',
            provider: 'http_gateway',
            trackingId: '',
            error: err instanceof Error ? err.message : 'Échec passerelle SMS.',
          });
        }
      } else {
        results.push({
          to,
          client,
          ref,
          ok: true,
          status: 'prepared',
          provider: 'local_bridge',
          trackingId: `loc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        });
      }
    }

    const sentCount = results.filter((r) => r.status === 'sent').length;
    const preparedCount = results.filter((r) => r.status === 'prepared').length;
    const failedCount = results.filter((r) => r.status === 'failed').length;

    res.json({
      ok: failedCount < results.length,
      configured: cfg.configured,
      provider: cfg.provider,
      sentCount,
      preparedCount,
      failedCount,
      results,
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(rootDir, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build files not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
