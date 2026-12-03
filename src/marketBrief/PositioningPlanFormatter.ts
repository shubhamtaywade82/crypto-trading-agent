import { bold, join, type Content, type FormattedMessage } from '@nemesis-oss/tg-format';
import type { PositioningPlan } from './PositioningPlanTypes.js';

const px = (n: number): string => (n >= 1 ? n.toFixed(2) : n.toFixed(6));
const usd = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number): string => `${n.toFixed(2)}%`;

// Formats UTC time as HH:MM UTC for plan header
function formatUtcStamp(timestamp: number): string {
  const d = new Date(timestamp);
  const hours = String(d.getUTCHours()).padStart(2, '0');
  const minutes = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes} UTC`;
}

// Builds typed FormattedMessage with native Telegram entities using @nemesis-oss/tg-format
export function formatPositioningPlanMessage(plan: PositioningPlan): FormattedMessage {
  const { symbol, generatedAt, action, bias, dataQuality, mark, execution, risk, managementRules, noTradeReasons, notes } = plan;

  const actionText = action === 'STAND_ASIDE' ? 'STAND ASIDE' : action === 'BUY_LONG' ? 'BUY LONG' : 'SELL SHORT';
  const lines: Content[] = [
    bold(`## ${symbol} \u00B7 USD\u24C8-M \u00B7 PLAN`),
    bold(actionText),
    '',
    `Generated at ${formatUtcStamp(generatedAt)} \u00B7 Bias: ${bias} \u00B7 Data: ${dataQuality.status}`,
  ];
  if (mark !== null) lines.push(`Mark: ${px(mark)}`);

  if (execution) {
    lines.push(
      '',
      bold('Execution'),
      `Setup: ${execution.kind} (${execution.state}) \u00B7 ${execution.direction}`,
      `Entry zone: ${px(execution.entryLow)} \u2013 ${px(execution.entryHigh)}`,
      `Stop: ${px(execution.stopLoss)}`,
      execution.takeProfit2 !== undefined
        ? `Targets: TP1 ${px(execution.takeProfit1)} \u00B7 TP2 ${px(execution.takeProfit2)}`
        : `Targets: TP1 ${px(execution.takeProfit1)} (no TP2 derived)`,
      `R:R to TP1: ${execution.grossRewardRisk.toFixed(2)} gross \u00B7 ${execution.costAdjustedRewardRisk.toFixed(2)} after costs`,
      `Cost: ${execution.costInR.toFixed(2)}R round trip \u00B7 Breakeven win rate: ${pct(execution.breakevenWinRate)}`,
      `Trigger: ${execution.trigger}`,
    );
    if (execution.thesisExpiresAt !== null) {
      lines.push(`Thesis expires: ${formatUtcStamp(execution.thesisExpiresAt)} \u00B7 Entry state: ${execution.entryState}`);
    }

    lines.push('', bold('Risk'));
    if (risk && risk.sized) {
      const leveraged = risk.leverage > 0 ? ` @ ${risk.leverage}x` : '';
      lines.push(
        `Risk budget: ${usd(risk.riskBudget)} (${pct(risk.riskBudgetPct)} of ${usd(risk.equity)})`,
        `Size: ${risk.quantity} \u00B7 Notional: ${usd(risk.notional)} \u00B7 Margin: ${usd(risk.marginRequired)}${leveraged}`,
        `Loss at stop: ${usd(risk.riskAmount)} (${pct(risk.riskAmountPct)} of equity)`,
      );
    } else if (risk) {
      lines.push(`Sizing rejected: ${risk.rejection ?? 'unknown reason'}`);
    } else {
      lines.push('Not sized: no equity/limits inputs were provided.');
    }
  } else {
    lines.push('', bold('Execution'), 'No admissible setup on this cycle.');
  }

  lines.push('', bold('Management'));
  managementRules.forEach((rule, i) => lines.push(`${i + 1}. ${rule}`));

  if (noTradeReasons.length > 0) {
    lines.push('', bold('Why stand aside'));
    noTradeReasons.forEach((reason) => lines.push(`- ${reason}`));
  }

  if (notes.length > 0) {
    lines.push('', bold('Notes'));
    notes.forEach((note) => lines.push(`- ${note}`));
  }

  return join(lines, '\n');
}

// Produces structured, copy-paste ready HTML cards for Telegram broadcast
export function formatPositioningPlanCard(plan: PositioningPlan): string {
  return formatPositioningPlanMessage(plan).toHTML();
}
