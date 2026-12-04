/**
 * Back Office navigation (spec §12.2), grouped by module. Items carry the permission that the matching API
 * endpoint requires, so the menu shows only what the user can open. Items marked `later` are placeholders for
 * modules delivered in later milestones.
 */
export interface NavItem {
  label: string;
  to: string;
  permission?: string;
  later?: boolean;
}

export interface NavGroup {
  label: string;
  /** Key of the icon in shell/icons.tsx. */
  icon: string;
  items: NavItem[];
}

const later = (label: string, to: string): NavItem => ({ label, to, later: true });

export const NAV: NavGroup[] = [
  {
    label: 'Approvals',
    icon: 'approvals',
    items: [
      { label: 'Inbox', to: '/approvals', permission: 'wf.approval.view' },
      { label: 'My requests', to: '/approvals/mine', permission: 'wf.approval.view' },
    ],
  },
  {
    label: 'Control tower',
    icon: 'tower',
    items: [{ label: 'Exceptions', to: '/control-tower/exceptions', permission: 'ctl.exception.view' }],
  },
  {
    label: 'Product (PIM)',
    icon: 'product',
    items: [
      later('Range', '/pim/range'),
      { label: 'Styles', to: '/pim/styles', permission: 'pim.style.view' },
      { label: 'Materials', to: '/pim/materials', permission: 'pim.style.view' },
      { label: 'Price changes', to: '/pim/prices', permission: 'pim.price.view' },
    ],
  },
  {
    label: 'Design',
    icon: 'design',
    items: [
      { label: 'Tech packs', to: '/design/tech-packs', permission: 'dev.techpack.view' },
      { label: 'Samples', to: '/design/samples', permission: 'dev.sample.view' },
    ],
  },
  {
    label: 'Sourcing',
    icon: 'sourcing',
    items: [
      later('Suppliers', '/sourcing/suppliers'),
      later('Contracts', '/sourcing/contracts'),
      { label: 'Purchase orders', to: '/sourcing/purchase-orders', permission: 'src.po.view' },
    ],
  },
  { label: 'Quality', icon: 'quality', items: [later('Inspections', '/quality/inspections')] },
  { label: 'Production', icon: 'production', items: [later('Production orders', '/production/orders')] },
  {
    label: 'Logistics',
    icon: 'logistics',
    items: [
      later('Shipments', '/logistics/shipments'),
      later('Customs', '/logistics/customs'),
      later('Landed cost', '/logistics/landed-cost'),
    ],
  },
  {
    label: 'Inventory',
    icon: 'inventory',
    items: [
      later('Stock', '/inventory/stock'),
      later('Transfers', '/inventory/transfers'),
      later('Counts', '/inventory/counts'),
      later('Adjustments', '/inventory/adjustments'),
      later('Replenishment', '/inventory/replenishment'),
    ],
  },
  { label: 'Warehouse', icon: 'warehouse', items: [later('Warehouse tasks', '/warehouse/tasks')] },
  { label: 'Stores / POS', icon: 'stores', items: [later('Store operations', '/stores/operations')] },
  {
    label: 'Online',
    icon: 'online',
    items: [later('Online orders', '/online/orders'), later('Returns', '/online/returns')],
  },
  {
    label: 'Customers',
    icon: 'customers',
    items: [
      later('Customers', '/customers/list'),
      later('Membership', '/customers/membership'),
      later('Customer service', '/customers/cases'),
    ],
  },
  {
    label: 'Finance',
    icon: 'finance',
    items: [
      { label: 'Fiscal periods', to: '/finance/fiscal-periods', permission: 'org.legal_entity.view' },
      later('Accounts payable', '/finance/ap'),
      later('Payments', '/finance/payments'),
      later('General ledger', '/finance/gl'),
      later('Tax', '/finance/tax'),
    ],
  },
  {
    label: 'People (HR)',
    icon: 'people',
    items: [later('Employees', '/people/employees'), later('Payroll', '/people/payroll')],
  },
  { label: 'Reports', icon: 'reports', items: [later('Reports', '/reports')] },
  {
    label: 'Organisation',
    icon: 'organisation',
    items: [
      { label: 'Legal entities', to: '/org/legal-entities', permission: 'org.legal_entity.view' },
      { label: 'Tax registrations', to: '/org/tax-registrations', permission: 'org.legal_entity.view' },
      { label: 'Locations', to: '/org/locations', permission: 'org.location.view' },
      { label: 'Currencies & FX', to: '/org/currencies', permission: 'org.fx.view' },
      { label: 'Units of measure', to: '/org/uoms', permission: 'org.location.view' },
      { label: 'Reason codes', to: '/org/reason-codes', permission: 'org.location.view' },
      { label: 'Number series', to: '/org/number-series', permission: 'org.number_series.manage' },
    ],
  },
  {
    label: 'Admin',
    icon: 'admin',
    items: [
      { label: 'Users', to: '/admin/users', permission: 'iam.user.view' },
      { label: 'Roles', to: '/admin/roles', permission: 'iam.user.view' },
      { label: 'Devices', to: '/admin/devices', permission: 'iam.device.manage' },
      { label: 'Audit log', to: '/admin/audit-log', permission: 'audit.log.view' },
      { label: 'Integration console', to: '/admin/integration', permission: 'intg.admin' },
    ],
  },
];

/** Navigation filtered to what the user may open; groups with no visible item are dropped. */
export function visibleNav(
  can: (permission: string | undefined) => boolean,
  nav: NavGroup[] = NAV,
): NavGroup[] {
  return nav
    .map((g) => ({ ...g, items: g.items.filter((i) => can(i.permission)) }))
    .filter((g) => g.items.length > 0);
}

/** All placeholder items, for route generation. */
export const LATER_ITEMS: { group: string; item: NavItem }[] = NAV.flatMap((g) =>
  g.items.filter((i) => i.later).map((item) => ({ group: g.label, item })),
);
