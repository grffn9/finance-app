import { useCallback, useMemo, useState } from 'react';
import { createApi } from './api';
import { Dashboard } from './components/Dashboard';
import { KeyGate } from './components/KeyGate';
import { KEYS, local } from './storage';

export function App() {
  const [apiKey, setApiKey] = useState(() => local.get(KEYS.apiKey));
  const [gateMessage, setGateMessage] = useState<string | null>(null);
  const api = useMemo(() => (apiKey ? createApi(apiKey) : null), [apiKey]);

  const signIn = useCallback((key: string) => {
    local.set(KEYS.apiKey, key);
    setGateMessage(null);
    setApiKey(key);
  }, []);

  const onUnauthorized = useCallback(() => {
    local.remove(KEYS.apiKey);
    setGateMessage('That API key was not accepted. Check APP_API_KEY in your .env file.');
    setApiKey(null);
  }, []);

  if (!api) return <KeyGate message={gateMessage} onSubmit={signIn} />;
  return <Dashboard api={api} onUnauthorized={onUnauthorized} />;
}
