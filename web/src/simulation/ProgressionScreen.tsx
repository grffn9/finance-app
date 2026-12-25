import { type FormEvent, type ReactNode, useMemo, useState } from 'react';
import { Icon } from '../components/icons';
import { formatCents } from '../format';
import { FormFields } from './controls';
import { formatPercent } from './fields';
import {
  AssetsSection,
  CreditSection,
  DebtsSection,
  IncomeSection,
  SettingsSection,
  SpendingSection,
  StrategiesSection,
  TaxesSection,
  type Update,
} from './sections';
import type { MissingInput, SimulationForm, SimulationView } from './types';

export interface ProgressionScreenProps {
  view: SimulationView;
  form: SimulationForm;
  update: Update;
  missing?: MissingInput[];
  busy?: boolean;
  /** The saved answers are still loading, so they can't be sent yet. */
  locked?: boolean;
  /** Asked before the step's fields go off screen; false keeps them there (one of them is invalid). */
  mayLeaveStep?: () => boolean;
  onSimulate: (e: FormEvent) => void;
  onSaveDraft: () => void;
  onOpenEditMenu: () => void;
}

interface StepProps {
  view: SimulationView;
  form: SimulationForm;
  update: Update;
  missing: MissingInput[];
}

interface StepDefinition {
  id: string;
  title: string;
  shortTitle: string;
  render: (props: StepProps) => ReactNode;
  detectedNote?: string | null;
}

export function ProgressionScreen({
  view,
  form,
  update,
  missing = [],
  busy = false,
  locked = false,
  mayLeaveStep = () => true,
  onSimulate,
  onSaveDraft,
  onOpenEditMenu,
}: ProgressionScreenProps) {
  const [stepIndex, setStepIndex] = useState(0);

  // Dynamic steps based on connected account info. They are only rebuilt when `view` changes, so anything
  // else a step shows has to reach it through `StepProps`.
  const steps: StepDefinition[] = useMemo(() => {
    const list: StepDefinition[] = [];

    // 1. Income
    const streamCount = view.derived.incomeStreams.length;
    const profileIncomeNote =
      view.profile?.incomeCents !== null && view.profile?.incomeCents !== undefined
        ? `Profile income: ${formatCents(view.profile.incomeCents)}/mo`
        : null;
    const streamNote = streamCount > 0 ? `Connected: ${streamCount} detected paycheck stream${streamCount > 1 ? 's' : ''}` : null;
    const incomeNote = [profileIncomeNote, streamNote].filter(Boolean).join(' · ') || null;
    list.push({
      id: 'income',
      title: 'Income',
      shortTitle: 'Income',
      detectedNote: incomeNote,
      render: (p) => <IncomeSection {...p} />,
    });

    // 2. Taxes
    const profileTaxNote = view.profile?.taxState
      ? `Profile tax location: ${view.profile.taxState}${
          view.profile.effectiveStateTaxBps !== null ? ` (${formatPercent(view.profile.effectiveStateTaxBps)})` : ''
        }`
      : null;
    list.push({
      id: 'taxes',
      title: 'Taxes',
      shortTitle: 'Taxes',
      detectedNote: profileTaxNote,
      render: (p) => <TaxesSection {...p} />,
    });

    // 3. Spending
    const essentialDetected = view.derived.spending?.essentialMonthlyCents;
    const spendingNote =
      essentialDetected !== undefined && essentialDetected !== null
        ? `Detected: ${formatCents(essentialDetected)}/mo essential spending`
        : null;
    list.push({
      id: 'spending',
      title: 'Spending',
      shortTitle: 'Spending',
      detectedNote: spendingNote,
      render: (p) => <SpendingSection {...p} />,
    });

    // 4. Debts (Dynamically included ONLY if connected accounts report debts)
    const debtsCount = view.derived.debts.length;
    if (debtsCount > 0) {
      list.push({
        id: 'debts',
        title: 'Debts',
        shortTitle: 'Debts',
        detectedNote: `Connected: ${debtsCount} debt account${debtsCount > 1 ? 's' : ''}`,
        render: (p) => <DebtsSection {...p} />,
      });
    }

    // 5. Assets & Savings
    const cashDetected = view.derived.assets?.cashCents;
    const assetsNote =
      cashDetected !== undefined && cashDetected !== null ? `Bank: ${formatCents(cashDetected)} cash on hand` : null;
    list.push({
      id: 'assets',
      title: 'Savings and retirement',
      shortTitle: 'Assets',
      detectedNote: assetsNote,
      render: (p) => <AssetsSection {...p} />,
    });

    // 6. Credit
    list.push({
      id: 'credit',
      title: 'Credit',
      shortTitle: 'Credit',
      render: (p) => <CreditSection {...p} />,
    });

    // 7. Settings & Strategies
    list.push({
      id: 'strategies',
      title: 'Market and simulation',
      shortTitle: 'Strategies',
      render: (p) => (
        <>
          <SettingsSection {...p} />
          <StrategiesSection {...p} />
        </>
      ),
    });

    // 8. Review & Simulate
    list.push({
      id: 'review',
      title: 'Review & Simulate',
      shortTitle: 'Review',
      render: ({ missing }) => (
        <section className="section" aria-labelledby="sim-review">
          <div className="section-head">
            <h2 id="sim-review">Review & Simulate</h2>
            <p>You have stepped through the questionnaire. Review the details or simulate below.</p>
          </div>
          <div className="card sim-progression-review">
            {missing.length > 0 ? (
              <>
                <h3>Not ready to simulate yet</h3>
                <p>Go back and complete the answers below, then click Simulate.</p>
                <div className="missing" role="region" aria-label="Still needed">
                  <h4>Still needed before you can simulate</h4>
                  <ul>
                    {missing.map((m) => (
                      <li key={m.path}>{m.label}</li>
                    ))}
                  </ul>
                </div>
              </>
            ) : (
              <>
                <h3>Simulation Ready</h3>
                <p>All steps have been reviewed. Click Simulate to run the debt-strategy model across your household.</p>
              </>
            )}
          </div>
        </section>
      ),
    });

    return list;
  }, [view]);

  // Keep step index within valid bounds if dynamic steps change
  const currentStepIndex = Math.min(stepIndex, steps.length - 1);
  const currentStep = steps[currentStepIndex] ?? steps[0]!;
  const totalSteps = steps.length;
  const isFirstStep = currentStepIndex === 0;
  const isLastStep = currentStepIndex === totalSteps - 1;
  const progressPercent = Math.round(((currentStepIndex + 1) / totalSteps) * 100);

  const goToStep = (index: number) => {
    if (index !== currentStepIndex && mayLeaveStep()) setStepIndex(index);
  };

  const stepProps: StepProps = { view, form, update, missing };

  return (
    <>
      <div className="sim-progression">
        <header className="sim-progression-header">
          <div className="sim-progression-meta">
            <div className="sim-progression-badge">
              <span className="sim-step-count">
                Step {currentStepIndex + 1} of {totalSteps}
              </span>
              <span className="sim-step-title">{currentStep.title}</span>
            </div>
            <button type="button" className="sim-btn-edit-all" onClick={() => mayLeaveStep() && onOpenEditMenu()}>
              Edit all inputs
            </button>
          </div>

          <div
            role="progressbar"
            aria-valuenow={progressPercent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Simulation questionnaire progress"
            className="sim-progress-track"
          >
            <div className="sim-progress-fill" style={{ width: `${progressPercent}%` }} />
          </div>

          <nav aria-label="Question steps" className="sim-step-nav">
            {steps.map((s, idx) => {
              const isCurrent = idx === currentStepIndex;
              const isCompleted = idx < currentStepIndex;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`sim-step-dot ${isCurrent ? 'active' : ''} ${isCompleted ? 'completed' : ''}`}
                  onClick={() => goToStep(idx)}
                  aria-label={`Go to ${s.title}`}
                  aria-current={isCurrent ? 'step' : undefined}
                >
                  <span className="sim-dot-number">{idx + 1}</span>
                  <span className="sim-dot-label">{s.shortTitle}</span>
                </button>
              );
            })}
          </nav>

          {currentStep.detectedNote && (
            <div className="sim-detected-banner" role="status">
              <Icon name="info" size={16} />
              <span>{currentStep.detectedNote}</span>
            </div>
          )}
        </header>

        <main className="sim-progression-body">
          <FormFields>{currentStep.render(stepProps)}</FormFields>
        </main>

        <footer className="sim-progression-footer card">
          <div className="sim-progression-nav-buttons">
            <button type="button" onClick={() => goToStep(currentStepIndex - 1)} disabled={isFirstStep}>
              Back
            </button>
            <button type="button" onClick={onSaveDraft} disabled={busy || locked}>
              Save draft
            </button>
            {!isLastStep ? (
              <button type="button" className="primary" onClick={() => goToStep(currentStepIndex + 1)}>
                Next
              </button>
            ) : (
              <button type="button" className="primary" onClick={onSimulate} disabled={busy || locked}>
                {busy ? 'Working…' : 'Simulate'}
              </button>
            )}
          </div>
        </footer>
      </div>

      {/* The Review step lists these in its own card. */}
      {missing.length > 0 && currentStep.id !== 'review' && (
        <section aria-label="Still needed" className="missing card sim-page-missing">
          <h3>Still needed before you can simulate</h3>
          <ul>
            {missing.map((m) => (
              <li key={m.path}>{m.label}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
