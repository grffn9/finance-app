import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { card, derivedHousehold, simulationView } from '../test/simulationFixtures';
import { ProgressionScreen } from './ProgressionScreen';
import { FormCtx, type FormState } from './controls';
import type { SimulationForm } from './types';

function renderProgression({
  debts = [card()],
  incomeStreams = derivedHousehold().incomeStreams,
  spending = derivedHousehold().spending,
  cashCents = 2_000_000,
  onSimulate = vi.fn(),
  onSaveDraft = vi.fn(),
  onOpenEditMenu = vi.fn(),
} = {}) {
  const view = simulationView({
    derived: derivedHousehold({
      debts,
      incomeStreams,
      spending,
      assets: {
        cashCents,
        cashAccounts: [],
        savingsApyBps: 400,
        buckets: { traditional: 0, roth: 0, taxable: 0, hsa: 0 },
        investmentAccounts: [],
      },
    }),
  });
  let formState: SimulationForm = structuredClone(view.form);
  const update = vi.fn((fn: (draft: SimulationForm) => void) => {
    fn(formState);
  });
  const ctx: FormState = {
    errors: {},
    setError: vi.fn(),
    submitted: false,
  };

  const utils = render(
    <FormCtx.Provider value={ctx}>
      <ProgressionScreen
        view={view}
        form={formState}
        update={update}
        onSimulate={onSimulate}
        onSaveDraft={onSaveDraft}
        onOpenEditMenu={onOpenEditMenu}
      />
    </FormCtx.Provider>,
  );

  return { ...utils, view, formState, update, onSimulate, onSaveDraft, onOpenEditMenu };
}

describe('ProgressionScreen', () => {
  it('shows progress bar and starts on the first question (Income)', () => {
    renderProgression();
    const progress = screen.getByRole('progressbar');
    expect(progress).toBeInTheDocument();
    expect(progress).toHaveAttribute('aria-valuenow');
    expect(screen.getByRole('heading', { level: 2, name: /income/i })).toBeInTheDocument();
    expect(screen.getByText(/step 1 of/i)).toBeInTheDocument();
    // "Back" should be disabled on the first step
    expect(screen.getByRole('button', { name: /back/i })).toBeDisabled();
    // "Next" should be available
    expect(screen.getByRole('button', { name: /next/i })).toBeEnabled();
  });

  it('navigates through questions with Next and Back, updating the progress bar', async () => {
    renderProgression();
    const progress = screen.getByRole('progressbar');
    const initialVal = Number(progress.getAttribute('aria-valuenow'));

    // Move to step 2: Taxes
    await userEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(screen.getByRole('heading', { level: 2, name: /taxes/i })).toBeInTheDocument();
    expect(screen.getByText(/step 2 of/i)).toBeInTheDocument();
    expect(Number(progress.getAttribute('aria-valuenow'))).toBeGreaterThan(initialVal);
    expect(screen.getByRole('button', { name: /back/i })).toBeEnabled();

    // Click Back to return to step 1: Income
    await userEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(screen.getByRole('heading', { level: 2, name: /income/i })).toBeInTheDocument();
    expect(screen.getByText(/step 1 of/i)).toBeInTheDocument();
  });

  it('dynamically excludes the Debts step when connected accounts have no debts', async () => {
    // With debts: 8 steps
    const withDebts = renderProgression({ debts: [card()] });
    const matchWithDebts = screen.getByText(/step 1 of (\d+)/i).textContent;
    const totalWithDebts = matchWithDebts?.match(/step 1 of (\d+)/i)?.[1];
    withDebts.unmount();

    // Without debts: 7 steps (debts step dynamically omitted)
    renderProgression({ debts: [] });
    const matchNoDebts = screen.getByText(/step 1 of (\d+)/i).textContent;
    const totalNoDebts = matchNoDebts?.match(/step 1 of (\d+)/i)?.[1];
    expect(Number(totalNoDebts)).toBe(Number(totalWithDebts) - 1);

    // Navigating past spending goes directly to Assets, skipping Debts
    // Step 1: Income -> Step 2: Taxes -> Step 3: Spending -> Step 4: Assets
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Taxes
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Spending
    expect(screen.getByRole('heading', { level: 2, name: /spending/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Assets
    expect(screen.getByRole('heading', { level: 2, name: /assets|savings/i })).toBeInTheDocument();
  });

  it('dynamically includes the Debts step when connected accounts have debts', async () => {
    renderProgression({ debts: [card()] });
    // Step 1: Income -> Step 2: Taxes -> Step 3: Spending -> Step 4: Debts
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Taxes
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Spending
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Debts
    expect(screen.getByRole('heading', { level: 2, name: /debts/i })).toBeInTheDocument();
    expect(screen.getByText(/Venture/)).toBeInTheDocument();
  });

  it('highlights detected bank data dynamically on relevant steps', async () => {
    renderProgression();
    // Income shows detected paycheck
    expect(screen.getByText(/ACME PAYROLL/)).toBeInTheDocument();

    // Spending step
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Taxes
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Spending
    expect(screen.getByText(/detected.*\$3,000/i)).toBeInTheDocument();

    // Assets step (with debts: Income -> Taxes -> Spending -> Debts -> Assets)
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Debts
    await userEvent.click(screen.getByRole('button', { name: /next/i })); // Assets
    expect(screen.getByText(/bank.*\$20,000/i)).toBeInTheDocument();
  });

  it('allows jumping directly to a step using the step list / dots', async () => {
    renderProgression();
    const spendingStepBtn = screen.getByRole('button', { name: /go to spending/i });
    await userEvent.click(spendingStepBtn);
    expect(screen.getByRole('heading', { level: 2, name: /spending/i })).toBeInTheDocument();
  });

  it('calls onOpenEditMenu when clicking "Edit all inputs"', async () => {
    const { onOpenEditMenu } = renderProgression();
    const editBtn = screen.getByRole('button', { name: /edit all/i });
    await userEvent.click(editBtn);
    expect(onOpenEditMenu).toHaveBeenCalled();
  });

  it('offers Save draft on progression steps', async () => {
    const { onSaveDraft } = renderProgression();
    const saveBtn = screen.getByRole('button', { name: /save draft/i });
    await userEvent.click(saveBtn);
    expect(onSaveDraft).toHaveBeenCalled();
  });

  it('reaches the final Review step and offers Simulate button', async () => {
    const { onSimulate } = renderProgression({ debts: [] });
    // Navigate to the final step
    const nextBtn = screen.getByRole('button', { name: /next/i });
    while (screen.queryByRole('button', { name: /next/i })) {
      await userEvent.click(nextBtn);
    }
    expect(screen.getByRole('heading', { level: 2, name: /review & simulate/i })).toBeInTheDocument();
    const simulateBtn = screen.getByRole('button', { name: /^simulate$/i });
    expect(simulateBtn).toBeInTheDocument();
    await userEvent.click(simulateBtn);
    expect(onSimulate).toHaveBeenCalled();
  });
});
