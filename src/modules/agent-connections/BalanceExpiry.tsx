import type { OverageBalanceInfo } from '@/shared/types';

const amountText = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 1 });

/** Used by AccountBalanceToggle and OverageBalancesPanel to say when (part of) an account's credits expires. */
export function BalanceExpiry({ balance }: { balance: OverageBalanceInfo }) {
  const byDay = new Map<string, { date: Date; amount: number }>();
  for (const { remaining, expiresAt } of balance.expiring ?? []) {
    if (expiresAt === null) continue;
    const date = new Date(expiresAt * 1000);
    const day = date.toDateString();
    byDay.set(day, { date, amount: (byDay.get(day)?.amount ?? 0) + remaining });
  }
  const days = [...byDay.values()];
  const first = days[0];
  if (!first) return null;
  const dayText = (date: Date) => `${date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日`;
  const isWholeBalance = days.length === 1 && Math.abs(first.amount - (balance.balanceAmount ?? 0)) < 0.05;
  return (
    <time
      dateTime={first.date.toISOString()}
      title={days.map(({ date, amount }) => `${amountText(amount)} 于 ${date.toLocaleString('zh-CN')} 到期`).join('\n')}
    >
      {isWholeBalance ? `${dayText(first.date)}到期` : `其中 ${amountText(first.amount)} 于 ${dayText(first.date)}到期`}
    </time>
  );
}
