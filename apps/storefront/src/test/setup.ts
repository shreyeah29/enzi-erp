import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

window.scrollTo = () => undefined;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

// CI runners are slower than dev machines: give async queries (findBy*, waitFor) more time.
import { configure } from '@testing-library/react';
configure({ asyncUtilTimeout: 5000 });
