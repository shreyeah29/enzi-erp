import type { ReactNode } from 'react';

/** A Back Office page contributed by a module folder (features/<mod>/routes.tsx). */
export interface ModuleRoute {
  path: string;
  component: () => ReactNode;
  /** Permission the page's main API endpoint requires; the route is guarded with it. */
  permission?: string;
}
