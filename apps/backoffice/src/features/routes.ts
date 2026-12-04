import type { ModuleRoute } from '../shell/module-route.js';
import { routes as crm } from './crm/routes.js';
import { routes as cs } from './cs/routes.js';
import { routes as fin } from './fin/routes.js';
import { routes as hr } from './hr/routes.js';
import { routes as inv } from './inv/routes.js';
import { routes as lgx } from './lgx/routes.js';
import { routes as prd } from './prd/routes.js';
import { routes as qa } from './qa/routes.js';
import { routes as rpl } from './rpl/routes.js';
import { routes as src } from './src/routes.js';
import { routes as wms } from './wms/routes.js';

/** Pages contributed by the business modules, in addition to the platform pages in router.tsx. */
export const MODULE_ROUTES: ModuleRoute[] = [
  ...src,
  ...inv,
  ...wms,
  ...lgx,
  ...fin,
  ...prd,
  ...qa,
  ...hr,
  ...crm,
  ...cs,
  ...rpl,
];
