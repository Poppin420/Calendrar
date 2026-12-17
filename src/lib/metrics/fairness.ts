/**
 * Group fairness metrics.
 *
 * Every metric compares all pairs of groups, considering only groups with at least MIN_GROUP_SIZE rows in
 * the metric's denominator. Smaller groups are still shown in the tables but
 * never drive a verdict.
 *
 * Verdict rules (see Methodology page), with intervals adjusted for the number
 * of pairs compared:
 *  - "concern": a gap beyond the threshold (ratio < 0.8, or > 10 points) whose
 *    interval excludes 0
 *  - "ok": the whole interval of every pair is within the threshold
 *  - otherwise "inconclusive"
 */

import type { GroupStats, Interval, MetricKey, MetricResult, Proportion, Verdict } from '../types';
import { MIN_GROUP_SIZE } from './groups';
import { katzRatio, newcombeDifference, wilson, zForComparisons } from './stats';

/** The four-fifths (80%) rule of the US Uniform Guidelines (29 CFR §1607.4(D)). */
export const FOUR_FIFTHS = 0.8;
/** Absolute gap above which a difference in rates is flagged. */
export const GAP_THRESHOLD = 0.1;

export type RateKey = 'selectionRate' | 'tpr' | 'fpr' | 'precision' | 'accuracy';

function rateOf(g: GroupStats, key: RateKey): Proportion | undefined {
  return g[key];
}

interface Extremes {
  low: GroupStats;
  high: GroupStats;
  lowRate: Proportion;
  highRate: Proportion;
  reliable: boolean;
}

/**
 * Find the groups with the lowest and highest value of a rate. Groups whose
 * denominator is below MIN_GROUP_SIZE are ignored unless fewer than two
 * groups remain, in which case `reliable` is false.
 */
export function extremes(groups: readonly GroupStats[], key: RateKey): Extremes | null {
  const withValue = groups.filter((g) => rateOf(g, key)?.value != null);
  if (withValue.length < 2) return null;
  const big = withValue.filter((g) => (rateOf(g, key)?.n ?? 0) >= MIN_GROUP_SIZE);
  const pool = big.length >= 2 ? big : withValue;
  let low = pool[0];
  let high = pool[0];
  for (const g of pool) {
    const v = rateOf(g, key)!.value!;
    if (v < rateOf(low, key)!.value!) low = g;
    if (v > rateOf(high, key)!.value!) high = g;
  }
  return {
    low,
    high,
    lowRate: rateOf(low, key)!,
    highRate: rateOf(high, key)!,
    reliable: big.length >= 2,
  };
}

function empty(key: MetricKey, threshold: number): MetricResult {
  return {
    key,
    worstGroup: null,
    bestGroup: null,
    worstValue: null,
    bestValue: null,
    difference: { value: null, lower: null, upper: null },
    threshold,
    verdict: 'na',
  };
}

interface PairTest {
  low: GroupStats;
  high: GroupStats;
  lowRate: Proportion;
  highRate: Proportion;
  difference: Interval;
  ratio: Interval;
}

/**
 * Every pair of eligible groups, with intervals adjusted for the number of
 * pairs (Bonferroni). Picking the highest and lowest group after seeing the data
 * and then using an ordinary 95% interval inflates false alarms badly once
 * there are more than two groups. With two groups nothing changes.
 */
function pairTests(groups: readonly GroupStats[], rate: RateKey): PairTest[] {
  const withValue = groups.filter((g) => rateOf(g, rate)?.value != null);
  const big = withValue.filter((g) => (rateOf(g, rate)?.n ?? 0) >= MIN_GROUP_SIZE);
  const pool = big.length >= 2 ? big : withValue;
  const z = zForComparisons((pool.length * (pool.length - 1)) / 2);
  const adjusted = pool.map((g) => {
    const r = rateOf(g, rate)!;
    return { group: g, rate: wilson(r.k, r.n, z) };
  });
  const tests: PairTest[] = [];
  for (let i = 0; i < adjusted.length; i++) {
    for (let j = i + 1; j < adjusted.length; j++) {
      const [low, high] = [adjusted[i], adjusted[j]].sort((x, y) => x.rate.value! - y.rate.value!);
      tests.push({
        low: low.group,
        high: high.group,
        lowRate: low.rate,
        highRate: high.rate,
        difference: newcombeDifference(high.rate, low.rate),
        ratio: katzRatio(low.rate, high.rate, z),
      });
    }
  }
  return tests;
}

/** Compare at the precision shown to the user (0.1 percentage points). */
const shown = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Compare a rate across groups. `mode = 'ratio'` applies the four-fifths rule to
 * low/high, `'difference'` applies GAP_THRESHOLD to high − low.
 *
 *  - concern: some pair is beyond the threshold and its gap excludes 0
 *  - ok: the whole interval of every pair is within the threshold
 *  - inconclusive: neither can be claimed
 */
export function compareRate(
  key: MetricKey,
  groups: readonly GroupStats[],
  rate: RateKey,
  mode: 'ratio' | 'difference',
): MetricResult {
  const threshold = mode === 'ratio' ? FOUR_FIFTHS : GAP_THRESHOLD;
  const ex = extremes(groups, rate);
  if (!ex) return empty(key, threshold);

  const tests = pairTests(groups, rate);
  const gap = (t: PairTest) => t.difference.value ?? 0;
  const beyond = (t: PairTest) =>
    mode === 'ratio'
      ? t.ratio.value !== null && t.ratio.value < threshold
      : shown(gap(t)) > threshold + 1e-12;
  const within = (t: PairTest) =>
    mode === 'ratio'
      ? t.ratio.lower !== null && t.ratio.lower >= threshold
      : t.difference.upper !== null && shown(t.difference.upper) <= threshold + 1e-12;
  const flagged = tests
    .filter((t) => beyond(t) && t.difference.lower !== null && t.difference.lower > 0)
    .sort((a, b) => gap(b) - gap(a));

  // Report the clearest offending pair, otherwise the two extreme groups.
  const pair =
    (ex.reliable ? flagged[0] : undefined) ??
    tests.find((t) => t.low === ex.low && t.high === ex.high) ??
    tests.find((t) => t.low === ex.high && t.high === ex.low) ??
    // All rates equal: the "extremes" are one group, so any pair will do.
    tests[0];

  const result: MetricResult = {
    key,
    worstGroup: pair.low.group,
    bestGroup: pair.high.group,
    worstValue: pair.lowRate.value,
    bestValue: pair.highRate.value,
    difference: pair.difference,
    threshold,
    verdict: 'na',
  };

  if (mode === 'ratio') {
    result.ratio = pair.ratio;
    // Nobody in any group gets the favorable outcome: nothing to compare.
    if (result.ratio.value === null) return result;
  }
  result.verdict = !ex.reliable
    ? 'insufficient'
    : flagged.length > 0
      ? 'concern'
      : tests.every(within)
        ? 'ok'
        : 'inconclusive';
  return result;
}

/**
 * Disparate impact: ratio of the lowest to the highest selection rate.
 * Flagged when below 0.8 (the "four-fifths rule").
 */
export function disparateImpact(groups: readonly GroupStats[]): MetricResult {
  return compareRate('disparateImpact', groups, 'selectionRate', 'ratio');
}

/**
 * Demographic (statistical) parity difference: highest minus lowest selection
 * rate. 0 means every group receives the favorable outcome equally often.
 * The ratio is the same quantity as disparate impact and is reported too.
 */
export function demographicParity(groups: readonly GroupStats[]): MetricResult {
  const r = compareRate('demographicParity', groups, 'selectionRate', 'difference');
  if (r.worstGroup !== null) {
    const pair = pairTests(groups, 'selectionRate').find(
      (t) => t.low.group === r.worstGroup && t.high.group === r.bestGroup,
    )!;
    r.ratio = pair.ratio;
  }
  return r;
}

/**
 * Equal opportunity (Hardt et al., 2016): gap in true positive rate, i.e.
 * among people who actually deserved the favorable outcome, how often each
 * group received it.
 */
export function equalOpportunity(groups: readonly GroupStats[]): MetricResult {
  return compareRate('equalOpportunity', groups, 'tpr', 'difference');
}

const SEVERITY: Record<Verdict, number> = {
  ok: 0,
  inconclusive: 1,
  concern: 2,
  insufficient: 3,
  na: 4,
};

/**
 * Equalized odds (Hardt et al., 2016): both TPR and FPR should be equal across
 * groups. Reported as the larger of the two gaps; the verdict is the more
 * severe of the two component verdicts.
 */
export function equalizedOdds(groups: readonly GroupStats[]): MetricResult {
  const tpr = compareRate('equalizedOdds', groups, 'tpr', 'difference');
  const fpr = compareRate('equalizedOdds', groups, 'fpr', 'difference');
  const tGap = tpr.difference.value ?? -1;
  const fGap = fpr.difference.value ?? -1;
  const main =
    fGap > tGap ? { ...fpr, component: 'fpr' as const } : { ...tpr, component: 'tpr' as const };
  // A component that can be computed decides over one that cannot.
  const verdicts = [tpr.verdict, fpr.verdict].filter((v) => v !== 'na');
  if (verdicts.length === 0) return { ...main, verdict: 'na' };
  const decisive = verdicts.filter((v) => v !== 'insufficient');
  main.verdict =
    decisive.length === 0
      ? 'insufficient'
      : decisive.reduce((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a));
  return main;
}

/**
 * Predictive parity (Chouldechova, 2017): gap in precision, i.e. among people
 * who received the favorable decision, how often it was actually deserved.
 */
export function predictiveParity(groups: readonly GroupStats[]): MetricResult {
  return compareRate('predictiveParity', groups, 'precision', 'difference');
}

/** Accuracy parity: gap in the share of correct decisions per group. */
export function accuracyParity(groups: readonly GroupStats[]): MetricResult {
  return compareRate('accuracyParity', groups, 'accuracy', 'difference');
}

/** All metrics that apply to the data (error-based ones need ground truth). */
export function allMetrics(groups: readonly GroupStats[], hasGroundTruth: boolean): MetricResult[] {
  const metrics = [disparateImpact(groups), demographicParity(groups)];
  if (hasGroundTruth) {
    metrics.push(
      equalOpportunity(groups),
      equalizedOdds(groups),
      predictiveParity(groups),
      accuracyParity(groups),
    );
  }
  return metrics;
}
