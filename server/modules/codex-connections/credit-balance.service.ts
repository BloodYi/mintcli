import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { egressFetch } from '@/modules/egress/index.js';

type CreditGrant = { granted: number | null; remaining: number; expiresAt: number | null };
type CreditBalance = { balance: number; expiring: CreditGrant[] };

const amount = (value: unknown): number | null => {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
};

/**
 * Used by quota.service to add the amount that Codex itself leaves out: for workspace accounts its rate limit
 * reply only says that there are credits (`balance: null`). chatgpt.com reads the number shown on its usage page
 * from this endpoint. A member without access to the workspace balance gets an error, which is no failure of the
 * quota read, so every problem gives null.
 */
export async function readCreditBalance(env: Record<string, string>): Promise<CreditBalance | null> {
  try {
    // Read after the app-server answered, as that renews an expired token in this file.
    const { tokens } = JSON.parse(await readFile(path.join(env.CODEX_HOME, 'auth.json'), 'utf8')) as {
      tokens?: { access_token?: string; account_id?: string };
    };
    if (!tokens?.access_token || !tokens.account_id) return null;
    const response = await egressFetch('codex', env)(
      `https://chatgpt.com/backend-api/accounts/${encodeURIComponent(tokens.account_id)}/remaining_balance`,
      {
        headers: { Authorization: `Bearer ${tokens.access_token}`, 'ChatGPT-Account-Id': tokens.account_id, originator: 'codex_cli_rs' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) return null;
    const body = await response.json() as { balance?: unknown; expiring_balance_details?: unknown };
    const balance = amount(body.balance);
    if (balance === null) return null;
    const details = Array.isArray(body.expiring_balance_details) ? body.expiring_balance_details as Record<string, unknown>[] : [];
    const expiring = details.flatMap((row) => {
      const remaining = amount(row?.amount_remaining);
      if (remaining === null || remaining <= 0) return [];
      const expiresAt = typeof row.expiry_date === 'string' ? Date.parse(row.expiry_date) / 1000 : NaN;
      return [{ granted: amount(row.amount_granted), remaining, expiresAt: Number.isFinite(expiresAt) ? Math.floor(expiresAt) : null }];
    });
    expiring.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
    return { balance, expiring: expiring.slice(0, 50) };
  } catch {
    return null;
  }
}
