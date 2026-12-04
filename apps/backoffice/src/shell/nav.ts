/**
 * Back Office navigation (spec §12.2), grouped by module. Items carry the permission that the matching API
 * endpoint requires, so the menu shows only what the user can open. Items marked `later` are placeholders for
 * modules delivered in later milestones.
 */
export interface NavItem {
  label: string;
  to: string;
  permission?: string;
  /** Shown when the user holds any of these (for pages whose API accepts alternative permissions). */
  anyOf?: string[];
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
      { label: 'Suppliers', to: '/sourcing/suppliers', permission: 'src.supplier.view' },
      { label: 'Contracts', to: '/sourcing/contracts', permission: 'src.supplier.view' },
      { label: 'Purchase orders', to: '/sourcing/purchase-orders', permission: 'src.po.view' },
    ],
  },
  {
    label: 'Quality',
    icon: 'quality',
    items: [
      { label: 'Inspections', to: '/quality/inspections', permission: 'qa.inspection.view' },
      { label: 'Sampling plans', to: '/quality/sampling-plans', permission: 'qa.setup.view' },
    ],
  },
  {
    label: 'Production',
    icon: 'production',
    items: [
      { label: 'Status board', to: '/production/board', permission: 'prd.view' },
      { label: 'Delays', to: '/production/delays', permission: 'prd.view' },
    ],
  },
  {
    label: 'Logistics',
    icon: 'logistics',
    items: [
      { label: 'Shipments', to: '/logistics/shipments', permission: 'lgx.shipment.view' },
      { label: 'Landed cost', to: '/logistics/landed-cost', permission: 'lgx.shipment.view' },
      { label: 'Discrepancies', to: '/logistics/discrepancies', permission: 'lgx.shipment.view' },
    ],
  },
  {
    label: 'Inventory',
    icon: 'inventory',
    items: [
      { label: 'Stock', to: '/inventory/stock', permission: 'inv.stock.view' },
      { label: 'Movements', to: '/inventory/movements', permission: 'inv.stock.view' },
      { label: 'Transfers', to: '/inventory/transfers', permission: 'inv.transfer.view' },
      { label: 'Counts', to: '/inventory/counts', permission: 'inv.count.view' },
      { label: 'Adjustments', to: '/inventory/adjustments', permission: 'inv.adjustment.view' },
      { label: 'Replenishment', to: '/inventory/replenishment', permission: 'rpl.view' },
      { label: 'Stock norms', to: '/inventory/stock-norms', permission: 'rpl.view' },
      { label: 'Allocation plans', to: '/inventory/allocation-plans', permission: 'rpl.view' },
    ],
  },
  {
    label: 'Warehouse',
    icon: 'warehouse',
    items: [
      { label: 'Receipts', to: '/warehouse/receipts', permission: 'wms.receipt.view' },
      { label: 'Putaway', to: '/warehouse/putaway', permission: 'wms.putaway.execute' },
      { label: 'Pick lists', to: '/warehouse/picks', permission: 'wms.pick.view' },
      { label: 'Packages', to: '/warehouse/packages', permission: 'wms.pick.view' },
      { label: 'Manifests', to: '/warehouse/manifests', permission: 'wms.pick.view' },
    ],
  },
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
      { label: 'Customers', to: '/customers/list', permission: 'crm.customer.view' },
      { label: 'Membership', to: '/customers/membership', permission: 'crm.member.view' },
      { label: 'Points adjustments', to: '/customers/adjustments', permission: 'crm.member.view' },
      {
        label: 'Deletion requests',
        to: '/customers/deletion-requests',
        permission: 'crm.privacy.deletion.manage',
      },
      { label: 'Customer service', to: '/customers/cases', permission: 'cs.case.view' },
    ],
  },
  {
    label: 'Finance',
    icon: 'finance',
    items: [
      { label: 'Fiscal periods', to: '/finance/fiscal-periods', permission: 'org.legal_entity.view' },
      { label: 'Chart of accounts', to: '/finance/accounts', permission: 'fin.gl.view' },
      { label: 'Journals', to: '/finance/journals', permission: 'fin.gl.view' },
      { label: 'Supplier invoices', to: '/finance/supplier-invoices', permission: 'fin.ap.view' },
      { label: 'Payment runs', to: '/finance/payment-runs', permission: 'fin.ap.view' },
      { label: 'Intercompany', to: '/finance/intercompany', permission: 'fin.ic.view' },
      { label: 'Trial balance', to: '/finance/trial-balance', permission: 'fin.report.view' },
      { label: 'AP ageing', to: '/finance/ap-ageing', permission: 'fin.report.view' },
      { label: 'Period close', to: '/finance/period-close', permission: 'fin.gl.view' },
      later('Tax', '/finance/tax'),
    ],
  },
  {
    label: 'People (HR)',
    icon: 'people',
    items: [
      { label: 'Employees', to: '/people/employees', permission: 'hr.employee.view' },
      { label: 'Trips', to: '/people/trips', permission: 'hr.trip.view' },
      { label: 'Expense claims', to: '/people/claims', permission: 'hr.expense.view' },
      { label: 'Attendance', to: '/people/attendance', permission: 'hr.attendance.view' },
      { label: 'Payroll', to: '/people/payroll', anyOf: ['hr.payroll.manage', 'hr.compensation.view'] },
    ],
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
    .map((g) => ({
      ...g,
      items: g.items.filter((i) => can(i.permission) && (!i.anyOf || i.anyOf.some((p) => can(p)))),
    }))
    .filter((g) => g.items.length > 0);
}

/** All placeholder items, for route generation. */
export const LATER_ITEMS: { group: string; item: NavItem }[] = NAV.flatMap((g) =>
  g.items.filter((i) => i.later).map((item) => ({ group: g.label, item })),
);
