/**
 * ENZI Field primary navigation (spec §12.2): My inspections · Production updates · Trips · Claims · Attendance.
 * Each item needs the permission its API requires; items the user cannot use are hidden (spec §12.1).
 * "Shortage photos" is not built: no API exists for it yet.
 */
export interface NavItem {
  to: string;
  label: string;
  permission: string;
  icon: 'inspections' | 'production' | 'trips' | 'claims' | 'punch';
}

export const NAV: NavItem[] = [
  { to: '/inspections', label: 'Inspections', permission: 'qa.inspection.perform', icon: 'inspections' },
  { to: '/production', label: 'Production', permission: 'prd.progress.update', icon: 'production' },
  { to: '/trips', label: 'Trips', permission: 'hr.self.use', icon: 'trips' },
  { to: '/claims', label: 'Claims', permission: 'hr.self.use', icon: 'claims' },
  { to: '/attendance', label: 'Punch', permission: 'hr.self.use', icon: 'punch' },
];
