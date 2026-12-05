/**
 * Localized Chinese relative timestamp formatter with Pangu spacing.
 * Mirrors DESIGN_SPEC.md section 3: 刚刚 → N 分钟前 → N 小时前 → 昨天 → 前天 → N 天前 → M 月 D 日 → YYYY/M/D.
 */
export function formatConvTimeZh(isoDate: string, nowDate: Date = new Date()): string {
  const targetDate = new Date(isoDate);
  const diffMs = Math.max(0, nowDate.getTime() - targetDate.getTime());
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return '刚刚';
  if (diffMins < 60) return `${diffMins} 分钟前`;

  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(nowDate) - startOfDay(targetDate)) / 86_400_000);

  if (dayDiff === 0) return `${Math.max(1, Math.floor(diffMins / 60))} 小时前`;
  if (dayDiff === 1) return '昨天';
  if (dayDiff === 2) return '前天';
  if (dayDiff < 7) return `${dayDiff} 天前`;
  if (targetDate.getFullYear() === nowDate.getFullYear()) {
    return `${targetDate.getMonth() + 1} 月 ${targetDate.getDate()} 日`;
  }
  return `${targetDate.getFullYear()}/${targetDate.getMonth() + 1}/${targetDate.getDate()}`;
}

export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}
