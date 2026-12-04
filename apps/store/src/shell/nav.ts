import type { DeviceMode } from '../device/deviceStore.js';

/**
 * ENZI Store navigation (spec §12.2).
 * - Till / tablet: Sell · Returns · Stock · Session · Counts · Punch.
 * - Handheld: Receive · Put away · Pick · Count · Find stock · Punch.
 * Each item needs the permission its API requires; items the user cannot use are hidden (spec §12.1). Sell, Returns
 * and Session need a register, so they show on the till only.
 * Store ops (§10.4): incoming transfer receipt by scan (INV, AC-31), adjustment requests (approved at HO, AC-24),
 * the store exceptions list (CTL, read only) and the Store Manager's void decision on the till.
 */
export type NavIcon =
  | 'sell'
  | 'returns'
  | 'stock'
  | 'session'
  | 'count'
  | 'punch'
  | 'putaway'
  | 'pick'
  | 'receive'
  | 'transfers'
  | 'adjust'
  | 'exceptions'
  | 'void';

export interface NavItem {
  to: string;
  label: string;
  permission: string;
  icon: NavIcon;
  modes: DeviceMode[];
}

export const NAV: NavItem[] = [
  { to: '/sell', label: 'Sell', permission: 'pos.sale.create', icon: 'sell', modes: ['till'] },
  { to: '/returns', label: 'Returns', permission: 'pos.return.create', icon: 'returns', modes: ['till'] },
  {
    to: '/receive',
    label: 'Receive',
    permission: 'wms.receipt.scan',
    icon: 'receive',
    modes: ['handheld'],
  },
  {
    to: '/putaway',
    label: 'Put away',
    permission: 'wms.putaway.execute',
    icon: 'putaway',
    modes: ['handheld'],
  },
  { to: '/pick', label: 'Pick', permission: 'wms.pick.execute', icon: 'pick', modes: ['handheld'] },
  { to: '/count', label: 'Count', permission: 'inv.count.enter', icon: 'count', modes: ['till', 'handheld'] },
  {
    to: '/stock',
    label: 'Stock',
    permission: 'inv.stock.group_enquiry',
    icon: 'stock',
    modes: ['till', 'handheld'],
  },
  { to: '/voids', label: 'Voids', permission: 'pos.sale.void', icon: 'void', modes: ['till'] },
  {
    to: '/transfers',
    label: 'Transfers',
    permission: 'inv.transfer.receive',
    icon: 'transfers',
    modes: ['till', 'handheld'],
  },
  {
    to: '/adjustments',
    label: 'Adjust',
    permission: 'inv.adjustment.request',
    icon: 'adjust',
    modes: ['till', 'handheld'],
  },
  {
    to: '/exceptions',
    label: 'Exceptions',
    permission: 'ctl.exception.view',
    icon: 'exceptions',
    modes: ['till'],
  },
  { to: '/session', label: 'Session', permission: 'pos.session.view', icon: 'session', modes: ['till'] },
  { to: '/punch', label: 'Punch', permission: 'hr.self.use', icon: 'punch', modes: ['till', 'handheld'] },
];
