// Back Office building blocks reused by every module screen.
export { ComingSoon, NoAccess } from './ComingSoon.js';
export { ConfirmProvider, useConfirm, type ConfirmOptions } from './ConfirmDialog.js';
export { DataGrid, type Column, type DataGridProps } from './DataGrid.js';
export { compact, FormDrawer, zodErrors, type FieldDef, type FormValues } from './FormDrawer.js';
export {
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  humanize,
  isoToday,
  shortId,
} from './format.js';
export { ListPage, PageHeader } from './ListPage.js';
export { describeError, notifyError, notifySuccess } from './notify.js';
export { StatusBadge } from './StatusBadge.js';
export { BackButton, ErrorAlert, InfoGrid, MaskedValue, QueryState, Section, useAction } from './detail.js';
