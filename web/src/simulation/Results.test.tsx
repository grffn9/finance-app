import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeRequest } from '../test/fakeServer';
import { renderApp } from '../test/renderApp';
import { pathView, runView, simulationView } from '../test/simulationFixtures';

/** Opens the Simulation tab on a finished run (the fixture's two strategies over two years). */
async function openResults(routes: Record<string, unknown> = {}) {
  const server = await renderApp({ 'GET /api/simulation': simulationView(), 'GET /api/simulation/runs/latest': runView(), ...routes });
  await userEvent.click(screen.getByRole('tab', { name: 'Simulation' }));
  await screen.findByRole('table', { name: /scorecard/i });
  return server;
}

const chart = (name: RegExp) => screen.getByRole('img', { name });
const figureOf = (name: RegExp) => chart(name).closest('figure')!;
/** Opens a chart's "Show the numbers" table. */
async function numbers(name: RegExp) {
  const figure = figureOf(name);
  await userEvent.click(within(figure).getByText(/show the numbers/i));
  return within(figure).getByRole('table');
}
const headers = (table: HTMLElement) => within(table).getAllByRole('columnheader').map((h) => h.textContent);
const bodyRows = (table: HTMLElement) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent));

describe('charts over time', () => {
  it('shades the 10th–90th percentile range of net worth for the strategy picked, the overall winner first', async () => {
    await openResults();
    const svg = () => chart(/net worth over time/i);
    expect([...svg().querySelectorAll('[data-band]')].map((b) => b.getAttribute('data-band'))).toEqual(['avalanche']);
    await userEvent.selectOptions(within(figureOf(/net worth over time/i)).getByLabelText(/shade the range for/i), 'Minimums only');
    expect([...svg().querySelectorAll('[data-band]')].map((b) => b.getAttribute('data-band'))).toEqual(['minimums-only']);
    expect(svg().querySelectorAll('[data-series]')).toHaveLength(2);

    const table = await numbers(/net worth over time/i);
    expect(headers(table)).toEqual(['Month', 'Minimums only', 'Avalanche', 'Minimums only: 10th percentile', 'Minimums only: 90th percentile']);
    expect(bodyRows(table)[0]).toEqual(['Jan 2027', '$20k', '$20k', '$18k', '$22k']);
  });

  it('draws the cash buffer with a danger line at 1 month, and required payments as steps', async () => {
    await openResults();
    const buffer = chart(/cash buffer/i);
    expect(buffer.querySelectorAll('[data-series]')).toHaveLength(2);
    expect(buffer.querySelector('.chart-danger')).not.toBeNull();
    expect(within(buffer).getByText('1 month')).toBeInTheDocument();

    const obligations = chart(/required payments/i);
    const paths = [...obligations.querySelectorAll('[data-series]')];
    expect(paths).toHaveLength(2);
    for (const p of paths) expect(p.getAttribute('d')).toMatch(/^M[\d.]+,[\d.]+(H[\d.]+V[\d.]+)+$/);
  });
});

describe('trade-offs', () => {
  it('plots one point per strategy at its medians, and lists strategies never debt-free by retirement', async () => {
    await openResults();
    const points = (name: RegExp) => [...chart(name).querySelectorAll('[data-point]')].map((p) => p.getAttribute('data-point'));
    expect(points(/interest vs\. missed payments/i)).toEqual(['minimums-only', 'avalanche']);
    const table = await numbers(/interest vs\. missed payments/i);
    expect(headers(table)).toEqual(['Strategy', 'Runs with a missed payment', 'Total interest']);
    expect(bodyRows(table)).toEqual([
      ['Minimums only', '10%', '$28k'],
      ['Avalanche', '10%', '$12k'],
    ]);

    expect(points(/retirement savings vs\. debt-free month/i)).toEqual(['avalanche']);
    expect(within(figureOf(/retirement savings vs\. debt-free month/i)).getByText(/not debt-free by retirement: minimums only/i)).toBeInTheDocument();
    const payoff = await numbers(/retirement savings vs\. debt-free month/i);
    expect(bodyRows(payoff)).toEqual([
      ['Minimums only', 'Not by retirement', '$250k'],
      ['Avalanche', 'Aug 2028', '$250k'],
    ]);
  });
});

describe('sensitivity', () => {
  const section = () => within(screen.getByRole('region', { name: /sensitivity/i }));
  const row = (table: HTMLElement, name: RegExp) => within(within(table).getByRole('rowheader', { name }).closest('tr')!).getAllByRole('cell');

  it('shows each variant’s medians and how far each moved from the base over the same runs', async () => {
    await openResults();
    expect(section().getByText(/reruns the same 200 runs/)).toBeInTheDocument();
    await userEvent.selectOptions(section().getByLabelText(/^variant$/i), 'Returns at 5% (2 points lower)');
    const table = section().getByRole('table', { name: /returns at 5%/i });
    expect(headers(table)).toEqual(['', 'Minimums only', 'Avalanche']);
    const [, avalanche] = row(table, /retirement savings/i);
    expect(avalanche).toHaveTextContent('$220k');
    expect(avalanche).toHaveTextContent('−$30k');
    expect(row(table, /total interest/i)[1]).toHaveTextContent(/\$12k.*no change/);
    expect(row(table, /overall/i)[1]).toHaveTextContent('80');
  });

  it('measures bonus dependency: each metric with no bonus next to the target bonus', async () => {
    await openResults();
    const table = section().getByRole('table', { name: /bonus dependency/i });
    const [minimums, avalanche] = row(table, /total interest/i);
    expect(minimums).toHaveTextContent('0×: $30k');
    expect(minimums).toHaveTextContent('1×: $28k');
    expect(avalanche).toHaveTextContent('0×: $14k');
    expect(row(table, /debt-free/i)[1]).toHaveTextContent(/0×: Oct 2028.*1×: Aug 2028/);
  });

  it('draws total debt over time for each bonus outcome, one small chart each', async () => {
    await openResults();
    for (const name of [/total debt: no bonus \(0×\)/i, /total debt: bonus at target \(1×\)/i, /total debt: bonus at 1\.56×/i]) {
      expect(chart(name).querySelectorAll('[data-series]')).toHaveLength(2);
    }
  });
});

describe('month by month', () => {
  afterEach(() => vi.restoreAllMocks());
  const section = () => within(screen.getByRole('region', { name: /month by month/i }));

  it('replays one strategy along the expected path or a chosen run, in today’s dollars, and downloads it as CSV', async () => {
    const asked: string[] = [];
    await openResults({
      'GET /api/simulation/runs/run_1/paths/avalanche': (req: FakeRequest) => {
        asked.push(req.url);
        return req.url.includes('run=7') ? pathView({ run: 7 }) : pathView();
      },
    });
    await userEvent.selectOptions(section().getByLabelText(/^strategy$/i), 'Avalanche');
    await userEvent.click(section().getByRole('button', { name: /^show$/i }));
    const table = await section().findByRole('table', { name: /avalanche, expected path, in today’s dollars/i });
    expect(asked.at(-1)).toMatch(/\/paths\/avalanche$/);
    expect(headers(table).slice(0, 4)).toEqual(['Month', 'Total debt', 'Venture', 'Direct Loan']);
    const rows = bodyRows(table);
    expect(rows.map((r) => r[0])).toEqual(['Jan 2027', 'Feb 2027', 'Mar 2027']);
    // $12,000 owed in February, deflated by 1.25.
    expect(rows[1]![1]).toBe('$9,600');
    expect(rows[1]!.at(-1)).toMatch(/missed payment: venture/i);

    await userEvent.click(section().getByLabelText(/monte carlo run/i));
    await userEvent.clear(section().getByLabelText(/run number/i));
    await userEvent.type(section().getByLabelText(/run number/i), '7');
    await userEvent.click(section().getByRole('button', { name: /^show$/i }));
    expect(await section().findByRole('table', { name: /avalanche, run 7 of 1,000/i })).toBeInTheDocument();
    expect(asked.at(-1)).toMatch(/\/paths\/avalanche\?run=7$/);

    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => (created.push(b as Blob), 'blob:path'));
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    await userEvent.click(section().getByRole('button', { name: /download csv/i }));
    expect(clicked[0]!.download).toBe('avalanche-run-7.csv');
    const text = await created[0]!.text();
    expect(text.startsWith('Month,Total debt,Venture,Direct Loan,')).toBe(true);
    expect(text).toContain('2027-02,9600,1600,8000,');
  });
});

describe('older runs', () => {
  it('shows a run saved before sensitivity runs, leaving that section and its charts out', async () => {
    const view = runView();
    delete view.results!.sensitivity;
    await openResults({ 'GET /api/simulation/runs/latest': view });
    expect(chart(/net worth over time/i)).toBeInTheDocument();
    expect(chart(/interest vs\. missed payments/i)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /sensitivity/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /total debt: no bonus/i })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: /month by month/i })).toBeInTheDocument();
  });
});
