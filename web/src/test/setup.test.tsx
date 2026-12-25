import { getConfig, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { expect, it } from 'vitest';

function SlowGreeting() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 1_500);
    return () => clearTimeout(timer);
  }, []);
  return ready ? <p>Ready</p> : null;
}

it('waits for content that takes longer than a second to appear, as it can on a busy machine', async () => {
  render(<SlowGreeting />);
  expect(await screen.findByText('Ready')).toBeInTheDocument();
});

it('gives up before the test times out, so a failure says what was missing', ({ task }) => {
  expect(getConfig().asyncUtilTimeout).toBeLessThan(task.timeout);
});
