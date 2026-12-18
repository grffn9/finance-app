import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.household.finance',
  appName: 'Household Finance',
  // The Vite build of web/ (npm run web:build writes dist/web at the repo root).
  webDir: '../dist/web',
};

export default config;
